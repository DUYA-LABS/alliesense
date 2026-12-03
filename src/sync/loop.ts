import { randomUUID } from 'node:crypto';
import type { Sql } from '../pg/index.js';
import type { Engine } from './engine.js';

export type RunKind = 'pull' | 'push' | 'sweep';

/**
 * Runs the engine on a schedule: push every few seconds, pull every minute, sweep every hour.
 * Runs never overlap, and only one Alliesense process syncs a database at a time (a lease row renewed while
 * running), so a second copy started by mistake waits instead of doubling every write.
 */
export function createSyncer(sql: Sql, engine: Engine | null, every: { pushSeconds: number; pollSeconds: number; sweepMinutes: number }) {
  const me = randomUUID();
  let busy: Promise<unknown> | null = null;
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

  async function run(kind: RunKind) {
    if (!engine || stopped) return null;
    if (busy) await busy.catch(() => {});
    const task = (async () => {
      if (!(await lease())) return null;
      try {
        const stats = await engine.run(kind);
        lastError = null;
        return stats;
      } catch (e) {
        lastError = `${kind}: ${e instanceof Error ? e.message : String(e)}`;
        console.error(`Sync ${kind} failed:`, lastError);
        return null;
      }
    })();
    busy = task;
    try {
      return await task;
    } finally {
      if (busy === task) busy = null;
    }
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
      await busy?.catch(() => {});
      if (holdsLease) await sql.query('DELETE FROM alliesense.lease WHERE holder = $1', [me]).catch(() => {});
    },
  };
}

export type Syncer = ReturnType<typeof createSyncer>;
