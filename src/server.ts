import { randomBytes } from 'node:crypto';
import { serve as listen } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from './config.js';
import { openDb } from './db/index.js';
import { connect } from './pg/index.js';
import { loadMapping } from './mapping.js';
import { setupSchema } from './schema.js';
import { createHubSpot } from './hubspot/client.js';
import { createMockState, mockHubSpot, type MockUi } from './hubspot/mock.js';
import { createEngine } from './sync/engine.js';
import { createSyncer } from './sync/loop.js';
import { createApp } from './app.js';
import { pruneSessions } from './auth/sessions.js';
import { hashPassword } from './auth/passwords.js';
import { seedHubSpot } from './demo.js';

export async function serve(config: Config): Promise<void> {
  const db = openDb(join(config.dataDir, 'admin.db'));
  let demoPassword: string | null = null;
  if (config.simulated && (db.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n === 0) {
    demoPassword = randomBytes(9).toString('base64url');
    db.prepare("INSERT INTO users (email, name, password_hash, role) VALUES ('demo@example.com', 'Demo Owner', ?, 'owner')").run(await hashPassword(demoPassword));
  }
  const sql = await connect({ databaseUrl: config.databaseUrl, caFile: config.databaseCaFile, pgliteDir: config.databaseUrl ? null : join(config.dataDir, 'pg') });
  const mapping = loadMapping(config.mappingFile);
  await setupSchema(sql, mapping);

  // The demo runs against the built-in simulated HubSpot, in this process (no network, no account).
  let simulator: MockUi | null = null;
  let hubspotFetch: typeof fetch | undefined;
  if (config.simulated) {
    const mock = mockHubSpot(createMockState(), { token: config.hubspot!.token });
    simulator = mock.ui;
    const seeded = seedHubSpot(mock.ui);
    console.log(`Simulated HubSpot: ${seeded.companies} companies and ${seeded.contacts} contacts.`);
    hubspotFetch = ((url: string, init: RequestInit) => mock.app.request(url, init)) as unknown as typeof fetch;
  }
  const hs = config.hubspot ? createHubSpot({ baseUrl: config.hubspot.baseUrl, token: config.hubspot.token, fetch: hubspotFetch }) : null;
  const engine = hs ? createEngine({ sql, hs, mapping, policy: config.policy, propagateDeletes: config.propagateDeletes }) : null;
  const syncer = createSyncer(sql, engine, config);

  const sweep = setInterval(() => pruneSessions(db), 6 * 3600_000);
  sweep.unref();

  const webDir = fileURLToPath(new URL('../web/dist/', import.meta.url));
  const indexHtml = existsSync(join(webDir, 'index.html')) ? readFileSync(join(webDir, 'index.html'), 'utf8') : null;
  const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'";

  // First run: a one-time code for creating the owner from another computer (printed below, never stored).
  const setupCode = (db.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n === 0 ? Array.from(randomBytes(12), (b) => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[b % 30]).join('') : null;
  const app = createApp({ db, config, sql, mapping, syncer, simulator, setupCode }, (app) => {
    if (!indexHtml) {
      app.get('/', (c) => c.text('Alliesense is running. Build the web page with "npm run build".'));
      return;
    }
    app.use('/assets/*', serveStatic({ root: relative(process.cwd(), webDir) }));
    app.use('/favicon.svg', serveStatic({ root: relative(process.cwd(), webDir) }));
    app.get('*', (c, next) => {
      if (c.req.path.startsWith('/api/')) return next();
      c.header('content-security-policy', CSP);
      return c.html(indexHtml);
    });
  });

  const server = listen({ fetch: app.fetch, port: config.port, hostname: process.env.HOST ?? '127.0.0.1' }, (info) => {
    console.log(`Alliesense listening on http://localhost:${info.port}`);
    if (demoPassword) console.log(`Demo: sign in as demo@example.com with password: ${demoPassword}`);
    if (setupCode) console.log(`First run: open the page to create the owner account. From another computer you will need this setup code: ${setupCode}`);
    console.log(`Postgres: ${config.databaseUrl ? 'DATABASE_URL' : `embedded (${join(config.dataDir, 'pg')})`}. HubSpot: ${config.simulated ? 'simulated' : config.hubspot ? config.hubspot.baseUrl : 'not set up (add HUBSPOT_TOKEN to sync)'}.`);
  });
  syncer.start();

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    server.close();
    await syncer.stop();
    await sql.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}
