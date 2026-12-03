import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Config } from './config.js';
import type { Db } from './db/index.js';
import type { Sql } from './pg/index.js';
import type { Mapping } from './mapping.js';
import type { SessionUser } from './auth/sessions.js';
import type { Syncer } from './sync/loop.js';
import type { MockUi } from './hubspot/mock.js';
import { HttpError } from './http.js';
import { allowedHosts, sameOrigin } from './auth/middleware.js';
import { authRoutes } from './auth/routes.js';
import { apiRoutes } from './routes/api.js';

export type AppDeps = {
  /** Users and sessions for this page (a small SQLite file). */
  db: Db;
  config: Config;
  /** The synced Postgres: data tables and all sync state. */
  sql: Sql;
  mapping: Mapping;
  syncer: Syncer;
  /** Only in the demo: lets the page act as "a salesperson editing HubSpot". */
  simulator?: MockUi | null;
  /** First run only: the code printed to the log, required to create the owner from another computer. */
  setupCode?: string | null;
};
export type AppEnv = { Variables: { deps: AppDeps; user: SessionUser } };

export function createApp(deps: AppDeps, extra?: (app: Hono<AppEnv>) => void): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('deps', deps);
    await next();
    c.header('x-content-type-options', 'nosniff');
    c.header('referrer-policy', 'same-origin');
    c.header('x-frame-options', 'SAMEORIGIN');
  });
  app.use('*', allowedHosts(deps.config.allowedHosts));
  app.use('/api/*', bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: 'That request is too large.' }, 413) }));
  app.use('/api/*', sameOrigin);
  app.use('/api/*', async (c, next) => {
    await next();
    if (!c.res.headers.has('cache-control')) c.header('cache-control', 'no-store');
  });

  app.get('/api/health', (c) => c.json({ ok: true }));
  app.route('/api', authRoutes);
  app.route('/api', apiRoutes);
  extra?.(app);

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message, ...err.extra }, err.status);
    console.error('Unhandled error', c.req.method, c.req.path, err);
    return c.json({ error: 'Something went wrong on the server' }, 500);
  });
  app.notFound((c) => (c.req.path.startsWith('/api/') ? c.json({ error: 'Not found' }, 404) : c.text('Not found', 404)));
  return app;
}
