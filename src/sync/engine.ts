import type { Sql, Tx } from '../pg/index.js';
import { COMPANY_FIELD, normalise, type Mapping, type ObjectDef } from '../mapping.js';
import { HubSpotError, type HsObject, type HubSpot } from '../hubspot/client.js';
import { merge, type Policy, type Values } from './merge.js';

export type EngineDeps = {
  sql: Sql;
  hs: HubSpot;
  mapping: Mapping;
  policy: Policy;
  /** Off by default: a delete on one side is recorded, not copied (see the design's anti-goals). */
  propagateDeletes: boolean;
  now?: () => number;
  /** HubSpot search stops after this many results (10,000); a new search starts from the newest change seen. */
  searchWindow?: number;
};

export type Stats = { toPostgres: number; toHubspot: number; created: number; conflicts: number; failed: number };
const emptyStats = (): Stats => ({ toPostgres: 0, toHubspot: 0, created: 0, conflicts: 0, failed: 0 });

/** A problem a person has to look at; never retried automatically. */
export class NeedsReview extends Error {}

/** How long a create sent to HubSpot may take to appear in its search index before a retry looks for it. */
const CREATE_SETTLE_MS = 120_000;
const BACKOFF_S = [60, 300, 1800, 7200];

type Row = Record<string, unknown> & { id: string; hubspot_id: string | null; seen: string; local_ms: number; company_hs?: string | null };

const props = (o: ObjectDef) => o.fields.map((f) => f.property);
const fieldsOf = (o: ObjectDef) => [...props(o), ...(o.name === 'contacts' ? [COMPANY_FIELD] : [])];
/** Email and domain compare case-insensitively (HubSpot stores emails in lower case). */
const norm = (o: ObjectDef, property: string, v: unknown) => {
  const f = o.fields.find((x) => x.property === property);
  const s = normalise(v, f?.type ?? 'text');
  return s && (property === 'email' || property === 'domain') ? s.toLowerCase() : s;
};

function pgValues(o: ObjectDef, row: Row): Values {
  const v: Values = {};
  for (const f of o.fields) v[f.property] = norm(o, f.property, row[f.column]);
  if (o.name === 'contacts') v[COMPANY_FIELD] = row.company_hs ?? null;
  return v;
}

function hsValues(o: ObjectDef, rec: HsObject, companies?: Map<string, string[]>): Values {
  const v: Values = {};
  for (const f of o.fields) v[f.property] = norm(o, f.property, rec.properties[f.property]);
  if (o.name === 'contacts') v[COMPANY_FIELD] = [...(companies?.get(rec.id) ?? [])].sort()[0] ?? null;
  return v;
}

async function loadRows(sql: Sql | Tx, o: ObjectDef, by: 'id' | 'hubspot_id', keys: string[]): Promise<Row[]> {
  if (!keys.length) return [];
  const company = o.name === 'contacts' ? ', (SELECT c.hubspot_id FROM crm.companies c WHERE c.id = r.company_id) AS company_hs' : '';
  return sql.query<Row>(
    `SELECT r.*, r.updated_at::text AS seen, (extract(epoch FROM r.local_changed_at) * 1000)::float8 AS local_ms${company}
       FROM crm.${o.name} r WHERE r.${by}::text = ANY($1::text[])`,
    [keys],
  );
}

const origin = (tx: Tx) => tx.query("SELECT set_config('alliesense.origin', 'hubspot', true)");

export function createEngine(deps: EngineDeps) {
  const { sql, hs, mapping } = deps;
  const now = deps.now ?? Date.now;

  async function saveBase(tx: Sql | Tx, o: ObjectDef, rowId: string, hubspotId: string, vals: Values) {
    await tx.query(
      `INSERT INTO alliesense.base (object, row_id, hubspot_id, vals, synced_at) VALUES ($1, $2, $3, $4, clock_timestamp())
       ON CONFLICT (object, row_id) DO UPDATE SET hubspot_id = EXCLUDED.hubspot_id, vals = alliesense.base.vals || EXCLUDED.vals, synced_at = clock_timestamp()`,
      [o.name, rowId, hubspotId, JSON.stringify(vals)],
    );
  }

  async function recordFailure(o: ObjectDef, rowId: string | null, hubspotId: string | null, e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    // Rejected data (bad email, unknown property) and review cases need a person; everything else is retried.
    const park = e instanceof NeedsReview || (e instanceof HubSpotError && e.status >= 400 && e.status < 500 && e.status !== 429);
    if (!rowId) {
      await sql.query('INSERT INTO alliesense.failures (object, hubspot_id, error, status) VALUES ($1, $2, $3, $4)', [o.name, hubspotId, message.slice(0, 1000), park ? 'parked' : 'retrying']);
      return;
    }
    const cur = await sql.query<{ attempts: number }>("SELECT attempts FROM alliesense.failures WHERE object = $1 AND row_id = $2 AND status != 'resolved'", [o.name, rowId]);
    const attempts = (cur[0]?.attempts ?? 0) + 1;
    const wait = BACKOFF_S[attempts - 1];
    const status = park || wait === undefined ? 'parked' : 'retrying';
    const next = status === 'retrying' ? new Date(now() + wait! * 1000).toISOString() : null;
    if (cur.length) {
      await sql.query("UPDATE alliesense.failures SET attempts = $3, error = $4, status = $5, next_attempt_at = $6, last_at = clock_timestamp(), hubspot_id = coalesce($7, hubspot_id) WHERE object = $1 AND row_id = $2 AND status != 'resolved'", [o.name, rowId, attempts, message.slice(0, 1000), status, next, hubspotId]);
    } else {
      await sql.query('INSERT INTO alliesense.failures (object, row_id, hubspot_id, error, status, next_attempt_at) VALUES ($1, $2, $3, $4, $5, $6)', [o.name, rowId, hubspotId, message.slice(0, 1000), status, next]);
    }
  }

  const resolveFailures = (o: ObjectDef, rowIds: string[]) =>
    rowIds.length ? sql.query("UPDATE alliesense.failures SET status = 'resolved', last_at = clock_timestamp() WHERE object = $1 AND row_id::text = ANY($2::text[]) AND status != 'resolved'", [o.name, rowIds]) : Promise.resolve([]);

  /** Writes values to a Postgres row (as Alliesense, so the triggers do not echo it), only if nobody changed it since it was read. */
  async function writePostgres(tx: Tx, o: ObjectDef, row: Row, vals: Values): Promise<boolean> {
    const sets: string[] = [];
    const args: unknown[] = [row.id, row.seen];
    for (const [p, v] of Object.entries(vals)) {
      if (p === COMPANY_FIELD) {
        args.push(v);
        sets.push(`company_id = (SELECT id FROM crm.companies WHERE hubspot_id = $${args.length})`);
      } else {
        args.push(v);
        sets.push(`${o.fields.find((f) => f.property === p)!.column} = $${args.length}`);
      }
    }
    if (!sets.length) return true;
    const r = await tx.query(`UPDATE crm.${o.name} SET ${sets.join(', ')}, hubspot_archived_at = NULL WHERE id = $1 AND updated_at = $2::timestamptz RETURNING id`, args);
    return r.length === 1;
  }

  /** Applies a company change for a contact in HubSpot (the association is the "field"). */
  async function writeCompanyAssociation(contactHsId: string, from: string | null, to: string | null) {
    if (from && from !== to) await hs.unassociateCompany(contactHsId, from);
    if (to && from !== to) await hs.associateCompany(contactHsId, to);
  }

  /** Merges one linked pair and writes each side what it is missing. */
  async function mergePair(o: ObjectDef, row: Row, rec: HsObject, base: Values | null, companies: Map<string, string[]> | undefined, stats: Stats) {
    const p = pgValues(o, row);
    const h = hsValues(o, rec, companies);
    const m = merge(fieldsOf(o), base, p, h, deps.policy, { postgres: Number(row.local_ms), hubspot: Date.parse(rec.updatedAt) });

    // A contact's company that is not in Postgres yet cannot be linked there: leave it for a later round.
    if (o.name === 'contacts' && m.toPostgres[COMPANY_FIELD]) {
      const exists = await sql.query('SELECT 1 FROM crm.companies WHERE hubspot_id = $1', [m.toPostgres[COMPANY_FIELD]]);
      if (!exists.length) {
        delete m.toPostgres[COMPANY_FIELD];
        m.agreed[COMPANY_FIELD] = base?.[COMPANY_FIELD] ?? p[COMPANY_FIELD] ?? null;
      }
    }

    // HubSpot first; each field it accepts becomes part of the base at once, so a failure later never turns
    // our own write into a false conflict.
    const toHs = { ...m.toHubspot };
    const company = COMPANY_FIELD in toHs;
    delete toHs[COMPANY_FIELD];
    if (Object.keys(toHs).length) {
      await hs.update(o.hubspotType, rec.id, Object.fromEntries(Object.entries(toHs).map(([k, v]) => [k, v ?? ''])));
      await saveBase(sql, o, row.id, rec.id, toHs);
    }
    if (company) {
      await writeCompanyAssociation(rec.id, h[COMPANY_FIELD] ?? null, m.toHubspot[COMPANY_FIELD] ?? null);
      await saveBase(sql, o, row.id, rec.id, { [COMPANY_FIELD]: m.toHubspot[COMPANY_FIELD] ?? null });
    }
    if (Object.keys(m.toHubspot).length) stats.toHubspot++;

    const applied = await sql.transaction(async (tx) => {
      await origin(tx);
      if (!(await writePostgres(tx, o, row, m.toPostgres))) return false; // changed meanwhile: next round
      await saveBase(tx, o, row.id, rec.id, m.agreed);
      for (const c of m.conflicts) {
        await tx.query(
          'INSERT INTO alliesense.conflicts (object, row_id, hubspot_id, field, base_value, postgres_value, hubspot_value, winner, policy) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          [o.name, row.id, rec.id, c.field, c.base, c.postgres, c.hubspot, c.winner, deps.policy],
        );
      }
      return true;
    });
    if (applied) {
      if (Object.keys(m.toPostgres).length) stats.toPostgres++;
      stats.conflicts += m.conflicts.length;
    }
  }

  /** Links a Postgres row to an existing HubSpot record, then merges them (no base yet). */
  async function link(o: ObjectDef, row: Row, rec: HsObject, companies: Map<string, string[]> | undefined, stats: Stats) {
    await sql.transaction(async (tx) => {
      await origin(tx);
      await tx.query(`UPDATE crm.${o.name} SET hubspot_id = $2 WHERE id = $1 AND hubspot_id IS NULL`, [row.id, rec.id]);
      await tx.query('DELETE FROM alliesense.pending_create WHERE object = $1 AND row_id = $2', [o.name, row.id]);
    });
    const [fresh] = await loadRows(sql, o, 'id', [row.id]);
    if (fresh?.hubspot_id !== rec.id) throw new Error(`Row ${row.id} is already linked to another HubSpot record`);
    const cmap = o.name === 'contacts' ? (companies?.has(rec.id) ? companies : await hs.contactCompanies([rec.id])) : undefined;
    await mergePair(o, fresh, rec, null, cmap, stats);
  }

  /** A Postgres row with no HubSpot record yet: find a matching one, or create it exactly once. */
  async function createOrLink(o: ObjectDef, row: Row, stats: Stats) {
    const p = pgValues(o, row);
    const key = p[o.matchProperty];
    const [pending] = await sql.query<{ started_ms: number }>('SELECT (extract(epoch FROM started_at) * 1000)::float8 AS started_ms FROM alliesense.pending_create WHERE object = $1 AND row_id = $2', [o.name, row.id]);
    if (pending) {
      if (!key) throw new NeedsReview(`A create was sent to HubSpot but not confirmed, and this record has no ${o.matchProperty} to look it up by. Check HubSpot for it, then retry.`);
      if (now() - pending.started_ms < CREATE_SETTLE_MS) return; // let HubSpot's search catch up before checking
    }
    if (key) {
      const found = await hs.findBy(o.hubspotType, o.matchProperty, key, props(o));
      if (found) return link(o, row, found, undefined, stats);
    }
    await sql.query('INSERT INTO alliesense.pending_create (object, row_id, started_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [o.name, row.id, new Date(now()).toISOString()]);
    const send = Object.fromEntries(o.fields.map((f) => [f.property, p[f.property]]).filter(([, v]) => v !== null)) as Record<string, string>;
    let rec: HsObject;
    try {
      rec = await hs.create(o.hubspotType, send);
    } catch (e) {
      if (e instanceof HubSpotError && e.existingId) {
        const [existing] = await hs.batchRead(o.hubspotType, [e.existingId], props(o));
        // Link only to a record that really has the same email or domain as this row.
        if (existing && key && norm(o, o.matchProperty, existing.properties[o.matchProperty]) === key) return link(o, row, existing, undefined, stats);
      }
      if (e instanceof HubSpotError && !e.unknownOutcome) await sql.query('DELETE FROM alliesense.pending_create WHERE object = $1 AND row_id = $2', [o.name, row.id]);
      throw e; // unknown outcome keeps the pending marker, so the retry looks before creating
    }
    const company = o.name === 'contacts' ? (p[COMPANY_FIELD] ?? null) : null;
    if (company) await hs.associateCompany(rec.id, company);
    await sql.transaction(async (tx) => {
      await origin(tx);
      const r = await tx.query(`UPDATE crm.${o.name} SET hubspot_id = $2 WHERE id = $1 AND hubspot_id IS NULL RETURNING id`, [row.id, rec.id]);
      await tx.query('DELETE FROM alliesense.pending_create WHERE object = $1 AND row_id = $2', [o.name, row.id]);
      if (r.length) await saveBase(tx, o, row.id, rec.id, { ...Object.fromEntries(o.fields.map((f) => [f.property, p[f.property] ?? null])), ...(o.name === 'contacts' ? { [COMPANY_FIELD]: company } : {}) });
    });
    stats.created++;
  }

  /** A HubSpot record with no Postgres row: link to an unlinked row with the same email/domain, or insert one. */
  async function importRecord(o: ObjectDef, rec: HsObject, companies: Map<string, string[]> | undefined, stats: Stats) {
    const tomb = await sql.query("SELECT 1 FROM alliesense.deletions WHERE object = $1 AND hubspot_id = $2 AND side = 'postgres' AND NOT propagated AND cleared_at IS NULL", [o.name, rec.id]);
    if (tomb.length) return; // deleted in Postgres on purpose; shown on the page, can be brought back there
    const h = hsValues(o, rec, companies);
    const key = h[o.matchProperty];
    const col = o.fields.find((f) => f.property === o.matchProperty)!.column;
    if (key) {
      const [twin] = await sql.query<{ id: string }>(`SELECT id::text FROM crm.${o.name} WHERE lower(${col}) = $1 AND hubspot_id IS NULL LIMIT 1`, [key]);
      if (twin) {
        const [row] = await loadRows(sql, o, 'id', [twin.id]);
        return link(o, row!, rec, companies, stats);
      }
    }
    await sql.transaction(async (tx) => {
      await origin(tx);
      const cols = o.fields.map((f) => f.column);
      const args: unknown[] = [rec.id, ...o.fields.map((f) => h[f.property])];
      let companySql = '';
      if (o.name === 'contacts') {
        args.push(h[COMPANY_FIELD]);
        companySql = `, (SELECT id FROM crm.companies WHERE hubspot_id = $${args.length})`;
      }
      const r = await tx.query<{ id: string }>(
        `INSERT INTO crm.${o.name} (hubspot_id, ${cols.join(', ')}${o.name === 'contacts' ? ', company_id' : ''})
         VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}${companySql})
         ON CONFLICT (hubspot_id) DO NOTHING RETURNING id::text, ${o.name === 'contacts' ? 'company_id IS NOT NULL' : 'true'} AS has_company`,
        args,
      );
      if (!r.length) return;
      const agreed = { ...h };
      // A company not in Postgres yet is left out of the base, so a later round links it.
      if (o.name === 'contacts' && !(r[0] as unknown as { has_company: boolean }).has_company) agreed[COMPANY_FIELD] = null;
      await saveBase(tx, o, r[0]!.id, rec.id, agreed);
      stats.toPostgres++;
    });
  }

  /** The HubSpot record behind a linked row is archived or gone. */
  async function hubspotGone(o: ObjectDef, row: Row) {
    if (row.hubspot_archived_at) return;
    await sql.transaction(async (tx) => {
      await origin(tx);
      await tx.query("INSERT INTO alliesense.deletions (object, row_id, hubspot_id, side, propagated) VALUES ($1, $2, $3, 'hubspot', $4)", [o.name, row.id, row.hubspot_id, deps.propagateDeletes]);
      if (deps.propagateDeletes) {
        await tx.query(`DELETE FROM crm.${o.name} WHERE id = $1`, [row.id]);
        await tx.query('DELETE FROM alliesense.base WHERE object = $1 AND row_id = $2', [o.name, row.id]);
      } else {
        await tx.query(`UPDATE crm.${o.name} SET hubspot_archived_at = clock_timestamp() WHERE id = $1`, [row.id]);
      }
    });
  }

  /**
   * Brings Postgres rows and HubSpot records into agreement. Pull, push and the periodic sweep all come through
   * here, so every path reads HubSpot's current values before writing to it.
   * Returns the ids of rows that failed (left for a retry).
   */
  async function reconcile(o: ObjectDef, input: { rowIds?: string[]; hubspotIds?: string[] }, stats: Stats): Promise<Set<string>> {
    const failed = new Set<string>();
    const rows = [...(await loadRows(sql, o, 'id', input.rowIds ?? [])), ...(await loadRows(sql, o, 'hubspot_id', input.hubspotIds ?? []))];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const byHs = new Map(rows.filter((r) => r.hubspot_id).map((r) => [r.hubspot_id!, r]));
    const hsIds = [...new Set([...byHs.keys(), ...(input.hubspotIds ?? [])])];
    const recs = new Map((await hs.batchRead(o.hubspotType, hsIds, props(o))).map((r) => [r.id, r]));
    const companies = o.name === 'contacts' && recs.size ? await hs.contactCompanies([...recs.keys()]) : undefined;
    const bases = new Map(
      (await sql.query<{ row_id: string; vals: Values | string }>('SELECT row_id::text, vals FROM alliesense.base WHERE object = $1 AND row_id::text = ANY($2::text[])', [o.name, [...byId.keys()]])).map((b) => [
        b.row_id,
        typeof b.vals === 'string' ? (JSON.parse(b.vals) as Values) : b.vals,
      ]),
    );

    const attempt = async (rowId: string | null, hubspotId: string | null, fn: () => Promise<unknown>) => {
      try {
        await fn();
        if (rowId) await resolveFailures(o, [rowId]);
      } catch (e) {
        stats.failed++;
        if (rowId) failed.add(rowId);
        await recordFailure(o, rowId, hubspotId, e);
      }
    };

    for (const row of byId.values()) {
      if (!row.hubspot_id) await attempt(row.id, null, () => createOrLink(o, row, stats));
    }
    for (const id of hsIds) {
      const row = byHs.get(id) ?? null;
      const rec = recs.get(id);
      await attempt(row?.id ?? null, id, async () => {
        if (rec && row) return mergePair(o, row, rec, bases.get(row.id) ?? null, companies, stats);
        if (rec) return importRecord(o, rec, companies, stats);
        if (row) {
          const state = await hs.state(o.hubspotType, id);
          if (state !== 'live') return hubspotGone(o, row);
        }
      });
    }
    return failed;
  }

  /** HubSpot -> Postgres: everything changed since the cursor (with a 2-minute overlap), then archived records. */
  async function pull(stats: Stats) {
    for (const o of mapping) {
      const [cur] = await sql.query<{ since: string | null; archived_since: string | null }>('SELECT since::text, archived_since::text FROM alliesense.cursors WHERE object = $1', [o.name]);
      const start = cur?.since ? new Date(Date.parse(cur.since) - 120_000).toISOString() : '1970-01-01T00:00:00.000Z';
      let since = start;
      let after: string | undefined;
      let newest = cur?.since ? Date.parse(cur.since) : 0;
      for (let pages = 0; pages < 10_000; pages++) {
        const page = await hs.searchModified(o.hubspotType, o.modifiedProperty, since, props(o), after);
        if (page.results.length) await reconcile(o, { hubspotIds: page.results.map((r) => r.id) }, stats);
        for (const r of page.results) newest = Math.max(newest, Date.parse(r.updatedAt));
        const next = page.paging?.next?.after;
        if (!next) break;
        if (Number(next) + 100 > (deps.searchWindow ?? 10_000)) {
          // HubSpot search stops at 10,000 results: start a new search from the newest change seen.
          since = new Date(newest).toISOString();
          after = undefined;
        } else after = next;
      }
      // Archived records (only linked ones matter).
      let archivedNewest = cur?.archived_since ? Date.parse(cur.archived_since) : 0;
      let aAfter: string | undefined;
      const gone: string[] = [];
      for (let pages = 0; pages < 100; pages++) {
        const page = await hs.listArchived(o.hubspotType, aAfter);
        for (const r of page.results) {
          const at = Date.parse(r.archivedAt ?? r.updatedAt);
          if (at > archivedNewest - 120_000) gone.push(r.id);
          archivedNewest = Math.max(archivedNewest, at);
        }
        aAfter = page.paging?.next?.after;
        if (!aAfter) break;
      }
      if (gone.length) {
        for (const row of await loadRows(sql, o, 'hubspot_id', gone)) {
          try {
            await hubspotGone(o, row);
          } catch (e) {
            await recordFailure(o, row.id, row.hubspot_id, e);
          }
        }
      }
      await sql.query(
        `INSERT INTO alliesense.cursors (object, since, archived_since) VALUES ($1, $2, $3)
         ON CONFLICT (object) DO UPDATE SET since = EXCLUDED.since, archived_since = EXCLUDED.archived_since`,
        [o.name, newest ? new Date(newest).toISOString() : null, archivedNewest ? new Date(archivedNewest).toISOString() : null],
      );
    }
  }

  /** Postgres -> HubSpot: drains the outbox, oldest first, skipping rows that are waiting to be retried. */
  async function push(stats: Stats) {
    const work = await sql.query<{ object: string; row_id: string; max_id: string; last_op: string; hubspot_id: string | null }>(
      `SELECT o.object, o.row_id::text, max(o.id)::text AS max_id,
              (array_agg(o.op ORDER BY o.id DESC))[1] AS last_op,
              (array_agg(o.hubspot_id ORDER BY o.id DESC) FILTER (WHERE o.hubspot_id IS NOT NULL))[1] AS hubspot_id
         FROM alliesense.outbox o
        WHERE NOT EXISTS (SELECT 1 FROM alliesense.failures f WHERE f.object = o.object AND f.row_id = o.row_id AND f.status != 'resolved'
                            AND ((f.status = 'retrying' AND f.next_attempt_at > $1::timestamptz)
                              -- parked until someone changes the row again (e.g. fixes the bad email)
                              OR (f.status = 'parked' AND f.last_at >= (SELECT max(o2.at) FROM alliesense.outbox o2 WHERE o2.object = o.object AND o2.row_id = o.row_id))))
        GROUP BY o.object, o.row_id ORDER BY min(o.id) LIMIT 500`,
      [new Date(now()).toISOString()],
    );
    for (const o of mapping) {
      const mine = work.filter((w) => w.object === o.name);
      if (!mine.length) continue;
      const existing = new Set((await loadRows(sql, o, 'id', mine.map((w) => w.row_id))).map((r) => r.id));
      const deleted = mine.filter((w) => !existing.has(w.row_id));
      const failed = new Set<string>();
      for (const d of deleted) {
        try {
          if (d.hubspot_id && deps.propagateDeletes) await hs.archive(o.hubspotType, d.hubspot_id);
          if (d.hubspot_id) {
            await sql.query("INSERT INTO alliesense.deletions (object, row_id, hubspot_id, side, propagated) VALUES ($1, $2, $3, 'postgres', $4)", [o.name, d.row_id, d.hubspot_id, deps.propagateDeletes]);
          }
          await sql.query('DELETE FROM alliesense.base WHERE object = $1 AND row_id = $2', [o.name, d.row_id]);
          await sql.query('DELETE FROM alliesense.pending_create WHERE object = $1 AND row_id = $2', [o.name, d.row_id]);
        } catch (e) {
          failed.add(d.row_id);
          stats.failed++;
          await recordFailure(o, d.row_id, d.hubspot_id, e);
        }
      }
      const live = mine.filter((w) => existing.has(w.row_id)).map((w) => w.row_id);
      for (let i = 0; i < live.length; i += 100) for (const f of await reconcile(o, { rowIds: live.slice(i, i + 100) }, stats)) failed.add(f);
      // Only what was handled leaves the outbox; changes made meanwhile have higher ids and stay.
      for (const w of mine) {
        if (!failed.has(w.row_id)) await sql.query('DELETE FROM alliesense.outbox WHERE object = $1 AND row_id = $2 AND id <= $3', [o.name, w.row_id, w.max_id]);
      }
    }
  }

  /** Safety net: reconciles every linked record, catching anything polling cannot see (e.g. association-only changes). */
  async function sweep(stats: Stats) {
    for (const o of mapping) {
      let last = '00000000-0000-0000-0000-000000000000';
      for (;;) {
        const ids = await sql.query<{ id: string }>(`SELECT id::text FROM crm.${o.name} WHERE hubspot_id IS NOT NULL AND id > $1::uuid ORDER BY id LIMIT 100`, [last]);
        if (!ids.length) break;
        await reconcile(o, { rowIds: ids.map((r) => r.id) }, stats);
        last = ids.at(-1)!.id;
      }
    }
  }

  async function run(kind: 'pull' | 'push' | 'sweep'): Promise<Stats> {
    const stats = emptyStats();
    const [r] = await sql.query<{ id: string }>('INSERT INTO alliesense.runs (kind) VALUES ($1) RETURNING id::text', [kind]);
    let error: string | null = null;
    try {
      if (kind === 'pull') await pull(stats);
      else if (kind === 'push') await push(stats);
      else await sweep(stats);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      throw e;
    } finally {
      await sql.query(
        'UPDATE alliesense.runs SET finished_at = clock_timestamp(), to_postgres = $2, to_hubspot = $3, created = $4, conflicts = $5, error = $6 WHERE id = $1',
        [r!.id, stats.toPostgres, stats.toHubspot, stats.created, stats.conflicts, error],
      );
    }
    return stats;
  }

  return { run, reconcile, pull: () => run('pull'), push: () => run('push'), sweep: () => run('sweep') };
}

export type Engine = ReturnType<typeof createEngine>;
