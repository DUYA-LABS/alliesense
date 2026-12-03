import { PGlite } from '@electric-sql/pglite';
import { fromPglite } from '../src/pg/index.js';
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
  });
  const sql = fromPglite(new PGlite());
  const mapping = loadMapping();
  await setupSchema(sql, mapping);
  const engine = createEngine({ sql, hs, mapping, policy: opts.policy ?? 'newest-wins', propagateDeletes: opts.propagateDeletes ?? false, now: clock.now, searchWindow: opts.searchCap });
  const q = <T = Record<string, unknown>>(text: string, params?: unknown[]) => sql.query<T>(text, params);
  return { clock, state, mock, hs, sql, engine, q, sleeps, ui: mock.ui };
}
