import { PGlite } from '@electric-sql/pglite';
import { connect, fromPglite, type Sql } from '../src/pg/index.js';
import { loadMapping } from '../src/mapping.js';
import { setupSchema } from '../src/schema.js';
import { createHubSpot } from '../src/hubspot/client.js';
import { createMockState, mockHubSpot } from '../src/hubspot/mock.js';
import { createEngine } from '../src/sync/engine.js';
import type { Policy } from '../src/sync/merge.js';

/** A real (embedded) Postgres, the simulated HubSpot, and an engine, sharing one controllable clock. */
export async function world(opts: { policy?: Policy; propagateDeletes?: boolean; searchCap?: number; rate?: number } = {}) {
  // Starts at the real time: Postgres stamps its own changes with the real clock, HubSpot with this one.
  let t = Date.now() - 60_000;
  const clock = { now: () => t, advance: (ms: number) => (t += ms) };
  const state = createMockState();
  const mock = mockHubSpot(state, { token: 'test-token', now: clock.now, searchCap: opts.searchCap, ratePerTenSeconds: opts.rate ?? 100_000 });
  const sleeps: number[] = [];
  const hs = createHubSpot({
    baseUrl: 'http://hubspot.test',
    token: 'test-token',
    fetch: ((url: string, init: RequestInit) => mock.app.request(url, init)) as unknown as typeof fetch,
    sleep: async (ms) => void sleeps.push(ms),
    maxPerTenSeconds: 100_000,
    maxSearchesPerSecond: 100_000,
  });
  // With TEST_DATABASE_URL (CI), every test runs against a real Postgres server, starting from empty schemas.
  const sql = process.env.TEST_DATABASE_URL ? await realPostgres(process.env.TEST_DATABASE_URL) : fromPglite(new PGlite());
  const mapping = loadMapping();
  await setupSchema(sql, mapping);
  const engine = createEngine({ sql, hs, mapping, policy: opts.policy ?? 'newest-wins', propagateDeletes: opts.propagateDeletes ?? false, now: clock.now, searchWindow: opts.searchCap });
  const q = <T = Record<string, unknown>>(text: string, params?: unknown[]) => sql.query<T>(text, params);
  return { clock, state, mock, hs, sql, engine, q, sleeps, ui: mock.ui };
}

import { openDb } from '../src/db/index.js';
import { loadConfig, type Config } from '../src/config.js';
import { createApp, type AppDeps } from '../src/app.js';
import { createSyncer } from '../src/sync/loop.js';

export function testConfig(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ DATA_DIR: 'unused' }), ...over };
}

/** The web app with an empty embedded Postgres (no schema) and no sync: enough for sign-in tests. */
export function testApp(over: Partial<AppDeps> = {}) {
  const db = over.db ?? openDb(':memory:');
  const sql = over.sql ?? fromPglite(new PGlite());
  const deps: AppDeps = { db, config: testConfig(), sql, mapping: loadMapping(), syncer: createSyncer(sql, null, { pushSeconds: 3, pollSeconds: 60, sweepMinutes: 60 }), ...over } as AppDeps;
  const app = createApp(deps);
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const init: RequestInit = { method, headers: { ...headers } };
    if (cookie) (init.headers as Record<string, string>).cookie = cookie;
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      (init.headers as Record<string, string>)['content-type'] = 'application/json';
    }
    const res = await app.request(path, init);
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0]!;
    return res;
  };
  return { app, db, deps, call, setCookie: (c: string) => (cookie = c), getCookie: () => cookie };
}

export async function withOwner(t: ReturnType<typeof testApp>) {
  const res = await t.call('POST', '/api/setup', { email: 'owner@example.com', name: 'Owner', password: 'correct horse battery' });
  if (res.status !== 201) throw new Error(`setup failed ${res.status}`);
  return t;
}

/** The web app on top of a full world (schema, simulated HubSpot, engine), signed in as the owner. */
export async function appWorld(opts: Parameters<typeof world>[0] = {}) {
  const w = await world(opts);
  const syncer = createSyncer(w.sql, w.engine, { pushSeconds: 3, pollSeconds: 60, sweepMinutes: 60 });
  const t = await withOwner(testApp({ sql: w.sql, syncer, simulator: w.ui, config: testConfig({ simulated: true, hubspot: { token: 'x', baseUrl: 'http://hubspot.test' } }) }));
  return { ...w, ...t, syncer };
}


let shared: Sql | null = null;
async function realPostgres(url: string): Promise<Sql> {
  shared ??= await connect({ databaseUrl: url });
  await shared.query('DROP SCHEMA IF EXISTS crm CASCADE');
  await shared.query('DROP SCHEMA IF EXISTS alliesense CASCADE');
  // Tests close nothing: the one pool lives for the whole run.
  return { ...shared, close: async () => {} };
}
