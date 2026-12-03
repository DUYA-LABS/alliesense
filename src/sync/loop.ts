import { randomUUID } from 'node:crypto';
import type { Sql } from '../pg/index.js';
import type { Engine, Stats } from './engine.js';

export type RunKind = 'pull' | 'push' | 'sweep';

/**
 * Runs the engine on a schedule: push every few seconds, pull every minute, sweep every hour.
 * - Runs are strictly one at a time (a queue), and a run of a kind already waiting is not queued twice.
 * - Only one Alliesense process syncs a database: a lease row, renewed every 30 s while a run is going.
 *   If renewal fails (another process took over after a long stall), the run is stopped at its next step.
 */
export function createSyncer(sql: Sql, engine: Engine | null, every: { pushSeconds: number; pollSeconds: number; sweepMinutes: number }) {
  const me = randomUUID();
  let tail: Promise<unknown> = Promise.resolve();
  const waiting = new Map<RunKind, Promise<Stats | null>>();
  let stopped = false;
  const timers: NodeJS.Timeout[] = [];
  let lastError: string | null = null;
  let holdsLease = false;

  async function lease(): Promise<boolean> {
    const r = await sql.query<{ holder: string }>(
      `INSERT INTO alliesense.lease (id, holder, until) VALUES (1, $1, clock_timestamp() + interval '2 minutes')
       ON CONFLICT (id) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until
         WHERE alliesense.lease.holder = EXCLUDED.holder OR alliesense.lease.until < clock_timestamp()
       RETURNING holder`,
      [me],
    );
    holdsLease = r.length === 1;
    return holdsLease;
  }

  async function execute(kind: RunKind): Promise<Stats | null> {
    if (!engine || stopped) return null;
    if (!(await lease())) return null;
    let lost = false;
    const renew = setInterval(() => {
      lease().then((ok) => (lost ||= !ok)).catch(() => (lost = true));
    }, 30_000);
    try {
      const stats = await engine.run(kind, () => lost);
      lastError = null;
      return stats;
    } catch (e) {
      lastError = `${kind}: ${e instanceof Error ? e.message : String(e)}`;
      console.error(`Sync ${kind} failed:`, lastError);
      return null;
    } finally {
      clearInterval(renew);
    }
  }

  function run(kind: RunKind): Promise<Stats | null> {
    const queued = waiting.get(kind);
    if (queued) return queued; // the same kind is already waiting: it will cover this request too
    const p = tail.then(() => {
      waiting.delete(kind);
      return execute(kind);
    });
    waiting.set(kind, p);
    tail = p.catch(() => {});
    return p;
  }

  return {
    get configured() {
      return Boolean(engine);
    },
    get lastError() {
      return lastError;
    },
    get holdsLease() {
      return holdsLease;
    },
    run,
    /** Reconciles one HubSpot record now, in turn with the other runs. */
    reconcileHubspot(object: string, hubspotId: string) {
      if (!engine) return Promise.resolve(null);
      const p = tail.then(() => engine.reconcileHubspot(object, hubspotId));
      tail = p.catch(() => {});
      return p;
    },
    start() {
      if (!engine) return;
      void run('pull').then(() => run('push'));
      timers.push(setInterval(() => void run('push'), every.pushSeconds * 1000));
      timers.push(setInterval(() => void run('pull'), every.pollSeconds * 1000));
      timers.push(setInterval(() => void run('sweep'), every.sweepMinutes * 60_000));
      for (const t of timers) t.unref();
    },
    async stop() {
      stopped = true;
      for (const t of timers) clearInterval(t);
      await tail;
      if (holdsLease) await sql.query('DELETE FROM alliesense.lease WHERE holder = $1', [me]).catch(() => {});
    },
  };
}

export type Syncer = ReturnType<typeof createSyncer>;
