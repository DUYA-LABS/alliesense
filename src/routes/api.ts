import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.js';
import { requireUser } from '../auth/middleware.js';
import { audit } from '../audit.js';
import { HttpError, body, idParam } from '../http.js';
import { COMPANY_FIELD, type ObjectDef } from '../mapping.js';

export const apiRoutes = new Hono<AppEnv>();

const objectOf = (c: Context<AppEnv>, name: string | undefined): ObjectDef => {
  const o = c.var.deps.mapping.find((m) => m.name === name);
  if (!o) throw new HttpError(404, 'Unknown object');
  return o;
};
const num = (v: unknown) => Number(v ?? 0);

apiRoutes.get('/status', requireUser(), async (c) => {
  const { sql, config, mapping, syncer } = c.var.deps;
  const counts = [];
  for (const o of mapping) {
    const [r] = await sql.query<{ total: string; linked: string; archived: string }>(
      `SELECT count(*) AS total, count(hubspot_id) AS linked, count(hubspot_archived_at) AS archived FROM crm.${o.name}`,
    );
    counts.push({ object: o.name, total: num(r?.total), linked: num(r?.linked), archivedInHubspot: num(r?.archived) });
  }
  const one = async (q: string) => num((await sql.query<{ n: string }>(q))[0]?.n);
  const lastRuns = await sql.query(
    `SELECT DISTINCT ON (kind) kind, started_at, finished_at, to_postgres, to_hubspot, created, conflicts, error FROM alliesense.runs WHERE finished_at IS NOT NULL ORDER BY kind, id DESC`,
  );
  return c.json({
    hubspot: config.hubspot ? (config.simulated ? 'simulated' : 'connected') : 'not configured',
    database: config.databaseUrl ? 'postgres' : 'embedded',
    policy: config.policy,
    propagateDeletes: config.propagateDeletes,
    every: { pushSeconds: config.pushSeconds, pollSeconds: config.pollSeconds, sweepMinutes: config.sweepMinutes },
    syncing: syncer.configured,
    holdsLease: syncer.holdsLease,
    lastError: syncer.lastError,
    counts,
    pending: await one('SELECT count(DISTINCT (object, row_id)) AS n FROM alliesense.outbox'),
    openFailures: await one("SELECT count(*) AS n FROM alliesense.failures WHERE status != 'resolved'"),
    conflictsToReview: await one('SELECT count(*) AS n FROM alliesense.conflicts WHERE reviewed_at IS NULL'),
    lastRuns,
    simulated: config.simulated,
  });
});

apiRoutes.get('/runs', requireUser(), async (c) =>
  c.json({ runs: await c.var.deps.sql.query('SELECT id::int, kind, started_at, finished_at, to_postgres, to_hubspot, created, conflicts, error FROM alliesense.runs ORDER BY id DESC LIMIT 50') }),
);

apiRoutes.post('/sync/:kind', requireUser('owner'), async (c) => {
  const kind = c.req.param('kind');
  if (kind !== 'pull' && kind !== 'push' && kind !== 'sweep') throw new HttpError(404, 'Unknown sync');
  if (!c.var.deps.syncer.configured) throw new HttpError(409, 'HubSpot is not set up (HUBSPOT_TOKEN).');
  const stats = await c.var.deps.syncer.run(kind);
  if (!stats) throw new HttpError(409, c.var.deps.syncer.lastError ?? 'Another Alliesense process is syncing this database.');
  return c.json(stats);
});

// ---------- conflicts ----------

apiRoutes.get('/conflicts', requireUser(), async (c) => {
  const reviewed = c.req.query('reviewed') === '1';
  const rows = await c.var.deps.sql.query(
    `SELECT id::int, object, row_id, hubspot_id, field, base_value, postgres_value, hubspot_value, winner, policy, at, reviewed_at, reviewed_by, decision
       FROM alliesense.conflicts WHERE reviewed_at IS ${reviewed ? 'NOT ' : ''}NULL ORDER BY id DESC LIMIT 200`,
  );
  return c.json({ conflicts: rows });
});

/**
 * "keep" accepts the automatic decision. "reverse" puts the other value back by editing the Postgres row as any
 * app would: the change trigger records it and the next push carries it to HubSpot.
 */
apiRoutes.post('/conflicts/:id/review', requireUser('owner'), async (c) => {
  const { action } = await body(c, z.object({ action: z.enum(['keep', 'reverse']) }));
  const { sql, mapping } = c.var.deps;
  const id = idParam(c.req.param('id'));
  const [k] = await sql.query<{ object: string; row_id: string; field: string; postgres_value: string | null; hubspot_value: string | null; winner: string; reviewed_at: string | null }>(
    'SELECT object, row_id::text, field, postgres_value, hubspot_value, winner, reviewed_at FROM alliesense.conflicts WHERE id = $1', [id]);
  if (!k) throw new HttpError(404, 'Conflict not found');
  if (k.reviewed_at) throw new HttpError(409, 'This conflict was already reviewed');
  if (action === 'reverse') {
    const o = mapping.find((m) => m.name === k.object);
    if (!o) throw new HttpError(409, 'This object is no longer synced');
    const value = k.winner === 'hubspot' ? k.postgres_value : k.hubspot_value;
    const r =
      k.field === COMPANY_FIELD
        ? await sql.query(`UPDATE crm.${o.name} SET company_id = (SELECT id FROM crm.companies WHERE hubspot_id = $2) WHERE id = $1 RETURNING id`, [k.row_id, value])
        : await (() => {
            const f = o.fields.find((x) => x.property === k.field);
            if (!f) throw new HttpError(409, 'This field is no longer synced');
            return sql.query(`UPDATE crm.${o.name} SET ${f.column} = $2 WHERE id = $1 RETURNING id`, [k.row_id, value]);
          })();
    if (!r.length) throw new HttpError(409, 'That record no longer exists');
  }
  await sql.query('UPDATE alliesense.conflicts SET reviewed_at = clock_timestamp(), reviewed_by = $2, decision = $3 WHERE id = $1', [id, c.var.user.name, action === 'keep' ? 'kept' : 'reversed']);
  audit(c.var.deps.db, c.var.user.id, `conflict.${action}`, 'conflict', id, { object: k.object, field: k.field });
  return c.json({ ok: true });
});

// ---------- failures and deletions ----------

apiRoutes.get('/failures', requireUser(), async (c) => {
  const all = c.req.query('all') === '1';
  return c.json({
    failures: await c.var.deps.sql.query(
      `SELECT id::int, object, row_id, hubspot_id, error, attempts, status, next_attempt_at, first_at, last_at FROM alliesense.failures ${all ? '' : "WHERE status != 'resolved'"} ORDER BY last_at DESC LIMIT 200`,
    ),
  });
});

apiRoutes.post('/failures/:id/:action', requireUser('owner'), async (c) => {
  const action = c.req.param('action');
  if (action !== 'retry' && action !== 'dismiss') throw new HttpError(404, 'Not found');
  const id = idParam(c.req.param('id'));
  const { sql } = c.var.deps;
  const r =
    action === 'retry'
      ? await sql.query("UPDATE alliesense.failures SET status = 'retrying', next_attempt_at = clock_timestamp() - interval '1 second' WHERE id = $1 AND status != 'resolved' RETURNING object, row_id::text", [id])
      : await sql.query("UPDATE alliesense.failures SET status = 'resolved' WHERE id = $1 AND status != 'resolved' RETURNING object, row_id::text", [id]);
  if (!r.length) throw new HttpError(404, 'Failure not found or already resolved');
  // A retry needs something in the outbox: re-queue the row (a parked create, for instance).
  const row = r[0] as { object: string; row_id: string | null };
  if (action === 'retry' && row.row_id) {
    // The message for an unconfirmed create without an email/domain asks the owner to check HubSpot first;
    // retrying is their go-ahead to create it.
    await sql.query('DELETE FROM alliesense.pending_create WHERE object = $1 AND row_id = $2', [row.object, row.row_id]);
    await sql.query("INSERT INTO alliesense.outbox (object, row_id, op) VALUES ($1, $2, 'UPDATE')", [row.object, row.row_id]);
  }
  audit(c.var.deps.db, c.var.user.id, `failure.${action}`, 'failure', id);
  return c.json({ ok: true });
});

apiRoutes.get('/deletions', requireUser(), async (c) =>
  c.json({ deletions: await c.var.deps.sql.query('SELECT id::int, object, row_id, hubspot_id, side, propagated, at, cleared_at FROM alliesense.deletions ORDER BY id DESC LIMIT 200') }),
);

/** Lets a record deleted in Postgres (but kept in HubSpot) be imported again on the next sync. */
apiRoutes.post('/deletions/:id/bring-back', requireUser('owner'), async (c) => {
  const id = idParam(c.req.param('id'));
  const r = await c.var.deps.sql.query<{ object: string; hubspot_id: string }>(
    "UPDATE alliesense.deletions SET cleared_at = clock_timestamp() WHERE id = $1 AND side = 'postgres' AND NOT propagated AND cleared_at IS NULL RETURNING object, hubspot_id", [id]);
  if (!r.length) throw new HttpError(404, 'Nothing to bring back');
  await c.var.deps.syncer.reconcileHubspot(r[0]!.object, r[0]!.hubspot_id);
  audit(c.var.deps.db, c.var.user.id, 'deletion.bring-back', 'deletion', id);
  return c.json({ ok: true });
});

// ---------- records ----------

apiRoutes.get('/records/:object', requireUser(), async (c) => {
  const o = objectOf(c, c.req.param('object'));
  const q = (c.req.query('q') ?? '').trim().slice(0, 100);
  const offset = Math.max(0, Math.min(Number(c.req.query('offset') ?? 0) || 0, 100_000));
  const cols = o.fields.map((f) => `r.${f.column}`).join(', ');
  const text = o.fields.filter((f) => f.type === 'text').map((f) => `coalesce(r.${f.column}, '')`).join(` || ' ' || `);
  const company = o.name === 'contacts' ? ', co.name AS company_name' : '';
  const join = o.name === 'contacts' ? ' LEFT JOIN crm.companies co ON co.id = r.company_id' : '';
  const where = q ? `WHERE (${text}) ILIKE $1` : '';
  const args = q ? [`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`] : [];
  const rows = await c.var.deps.sql.query(
    `SELECT r.id, r.hubspot_id, ${cols}${company}, r.updated_at, r.hubspot_archived_at,
            EXISTS (SELECT 1 FROM alliesense.outbox ob WHERE ob.object = '${o.name}' AND ob.row_id = r.id) AS pending,
            (SELECT f.status FROM alliesense.failures f WHERE f.object = '${o.name}' AND f.row_id = r.id AND f.status != 'resolved' LIMIT 1) AS failure
       FROM crm.${o.name} r${join} ${where} ORDER BY r.updated_at DESC LIMIT 50 OFFSET ${offset}`,
    args,
  );
  const [total] = await c.var.deps.sql.query<{ n: string }>(`SELECT count(*) AS n FROM crm.${o.name} r ${where}`, args);
  return c.json({ fields: o.fields, records: rows, total: num(total?.n) });
});

// ---------- demo only: edit a Postgres row the way an app would ----------

/** In the demo the embedded Postgres lives inside this process, so the page offers what an app would do: an UPDATE. */
apiRoutes.patch('/demo/postgres/:object/:id', requireUser('owner'), async (c) => {
  if (!c.var.deps.config.simulated) throw new HttpError(404, 'Not found');
  const o = objectOf(c, c.req.param('object'));
  const { values } = await body(c, z.object({ values: z.record(z.string(), z.string().max(500).nullable()) }));
  const sets: string[] = [];
  const args: unknown[] = [c.req.param('id')];
  for (const [col, v] of Object.entries(values)) {
    const f = o.fields.find((x) => x.column === col); // only mapped columns, so the name is a known identifier
    if (!f) throw new HttpError(400, `Unknown column ${col}`);
    args.push(v === '' ? null : v);
    sets.push(`${f.column} = $${args.length}`);
  }
  if (!sets.length) throw new HttpError(400, 'Nothing to change');
  if (!/^[0-9a-f-]{36}$/.test(c.req.param('id'))) throw new HttpError(404, 'Not found');
  const r = await c.var.deps.sql.query(`UPDATE crm.${o.name} SET ${sets.join(', ')} WHERE id = $1 RETURNING id`, args);
  if (!r.length) throw new HttpError(404, 'Not found');
  return c.json({ ok: true });
});

// ---------- the simulated HubSpot (demo only) ----------

const SimProps = z.record(z.string().regex(/^[a-z0-9_]{1,100}$/), z.string().max(500).nullable());

apiRoutes.get('/simulator/:type', requireUser(), (c) => {
  const sim = c.var.deps.simulator;
  const type = c.req.param('type');
  if (!sim || (type !== 'contacts' && type !== 'companies')) throw new HttpError(404, 'Not found');
  return c.json({ records: sim.all(type).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 100) });
});

apiRoutes.patch('/simulator/:type/:id', requireUser('owner'), async (c) => {
  const sim = c.var.deps.simulator;
  const type = c.req.param('type');
  if (!sim || (type !== 'contacts' && type !== 'companies') || !sim.get(type, c.req.param('id'))) throw new HttpError(404, 'Not found');
  const { properties } = await body(c, z.object({ properties: SimProps }));
  sim.update(type, c.req.param('id'), properties);
  return c.json({ ok: true });
});
