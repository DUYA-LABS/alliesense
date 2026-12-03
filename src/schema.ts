import type { Mapping, FieldType } from './mapping.js';
import type { Sql } from './pg/index.js';

const SQL_TYPE: Record<FieldType, string> = { text: 'text', number: 'numeric', boolean: 'boolean' };

/**
 * Creates (or upgrades) the data tables, the sync tables and the change triggers. Safe to run on every start:
 * everything is IF NOT EXISTS / CREATE OR REPLACE, and new mapped columns are added without touching data.
 * Names come from the validated mapping only (see mapping.ts), never from user text at runtime.
 */
export function schemaSql(mapping: Mapping): string {
  const parts: string[] = [
    `CREATE SCHEMA IF NOT EXISTS crm;`,
    `CREATE SCHEMA IF NOT EXISTS alliesense;`,
  ];
  for (const o of mapping) {
    const extra = o.name === 'contacts' ? `,\n  company_id uuid REFERENCES crm.companies(id) ON DELETE SET NULL` : '';
    parts.push(`CREATE TABLE IF NOT EXISTS crm.${o.name} (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hubspot_id text UNIQUE${extra},
  hubspot_archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Last change made here by anyone but Alliesense: what "newest wins" compares with HubSpot.
  local_changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);`);
    parts.push();
    parts.push(`ALTER TABLE crm.${o.name} ADD COLUMN IF NOT EXISTS local_changed_at timestamptz NOT NULL DEFAULT clock_timestamp();`);
    for (const f of o.fields) parts.push(`ALTER TABLE crm.${o.name} ADD COLUMN IF NOT EXISTS ${f.column} ${SQL_TYPE[f.type]};`);
    parts.push(`CREATE INDEX IF NOT EXISTS ${o.name}_${o.fields.find((f) => f.property === o.matchProperty)!.column}_idx ON crm.${o.name} (lower(${o.fields.find((f) => f.property === o.matchProperty)!.column}));`);
    parts.push(`DROP TRIGGER IF EXISTS touch ON crm.${o.name};
CREATE TRIGGER touch BEFORE UPDATE ON crm.${o.name} FOR EACH ROW EXECUTE FUNCTION alliesense.touch();`);
    parts.push(`DROP TRIGGER IF EXISTS capture ON crm.${o.name};
CREATE TRIGGER capture AFTER INSERT OR UPDATE OR DELETE ON crm.${o.name} FOR EACH ROW EXECUTE FUNCTION alliesense.capture();`);
  }
  // Functions and sync tables go first in the final script (the table triggers above refer to them).
  return [...SYNC_TABLES, ...parts].join('\n');
}

const SYNC_TABLES = [
  `CREATE SCHEMA IF NOT EXISTS alliesense;`,
  `CREATE TABLE IF NOT EXISTS alliesense.outbox (
  id bigserial PRIMARY KEY,
  object text NOT NULL,
  row_id uuid NOT NULL,
  hubspot_id text,
  op text NOT NULL CHECK (op IN ('INSERT', 'UPDATE', 'DELETE')),
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);`,
  `CREATE INDEX IF NOT EXISTS outbox_row ON alliesense.outbox (object, row_id);`,
  // The last value of each field both sides agreed on: what a three-way merge compares against.
  `CREATE TABLE IF NOT EXISTS alliesense.base (
  object text NOT NULL,
  row_id uuid NOT NULL,
  hubspot_id text NOT NULL,
  vals jsonb NOT NULL,
  synced_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (object, row_id)
);`,
  `CREATE TABLE IF NOT EXISTS alliesense.cursors (object text PRIMARY KEY, since timestamptz, archived_since timestamptz);`,
  `CREATE TABLE IF NOT EXISTS alliesense.conflicts (
  id bigserial PRIMARY KEY,
  object text NOT NULL,
  row_id uuid NOT NULL,
  hubspot_id text,
  field text NOT NULL,
  base_value text,
  postgres_value text,
  hubspot_value text,
  winner text NOT NULL CHECK (winner IN ('postgres', 'hubspot')),
  policy text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reviewed_at timestamptz,
  reviewed_by text
);`,
  `ALTER TABLE alliesense.conflicts ADD COLUMN IF NOT EXISTS decision text;`,
  `CREATE TABLE IF NOT EXISTS alliesense.failures (
  id bigserial PRIMARY KEY,
  object text NOT NULL,
  row_id uuid,
  hubspot_id text,
  error text NOT NULL,
  attempts int NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'retrying' CHECK (status IN ('retrying', 'parked', 'resolved')),
  next_attempt_at timestamptz,
  first_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_at timestamptz NOT NULL DEFAULT clock_timestamp()
);`,
  `CREATE UNIQUE INDEX IF NOT EXISTS failures_open ON alliesense.failures (object, row_id) WHERE status != 'resolved' AND row_id IS NOT NULL;`,
  // A create sent to HubSpot but not yet linked: lets a retry find (not duplicate) a record without a match key.
  `CREATE TABLE IF NOT EXISTS alliesense.pending_create (object text NOT NULL, row_id uuid NOT NULL, started_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY (object, row_id));`,
  `CREATE TABLE IF NOT EXISTS alliesense.deletions (
  id bigserial PRIMARY KEY,
  object text NOT NULL,
  row_id uuid,
  hubspot_id text,
  side text NOT NULL CHECK (side IN ('postgres', 'hubspot')),
  propagated boolean NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- A Postgres-side delete that was not sent to HubSpot keeps the record from being imported again, until cleared.
  cleared_at timestamptz
);`,
  `CREATE TABLE IF NOT EXISTS alliesense.runs (
  id bigserial PRIMARY KEY,
  kind text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  to_postgres int NOT NULL DEFAULT 0,
  to_hubspot int NOT NULL DEFAULT 0,
  created int NOT NULL DEFAULT 0,
  conflicts int NOT NULL DEFAULT 0,
  error text
);`,
  // Only one Alliesense process syncs a database at a time.
  `CREATE TABLE IF NOT EXISTS alliesense.lease (id int PRIMARY KEY CHECK (id = 1), holder text NOT NULL, until timestamptz NOT NULL);`,
  `CREATE OR REPLACE FUNCTION alliesense.touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := clock_timestamp();
  IF coalesce(current_setting('alliesense.origin', true), '') != 'hubspot' THEN NEW.local_changed_at := clock_timestamp(); END IF;
  RETURN NEW;
END $$;`,
  // Records every change made by anyone except Alliesense itself (which sets alliesense.origin = 'hubspot').
  // An UPDATE that changes nothing but updated_at is ignored.
  `CREATE OR REPLACE FUNCTION alliesense.capture() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('alliesense.origin', true), '') = 'hubspot' THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - 'updated_at' - 'local_changed_at') = (to_jsonb(OLD) - 'updated_at' - 'local_changed_at') THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN
    INSERT INTO alliesense.outbox (object, row_id, hubspot_id, op) VALUES (TG_TABLE_NAME, OLD.id, OLD.hubspot_id, 'DELETE');
    -- The tombstone is written now, so a pull that runs before the push cannot import the record again.
    IF OLD.hubspot_id IS NOT NULL THEN
      INSERT INTO alliesense.deletions (object, row_id, hubspot_id, side, propagated) VALUES (TG_TABLE_NAME, OLD.id, OLD.hubspot_id, 'postgres', false);
    END IF;
  ELSE
    INSERT INTO alliesense.outbox (object, row_id, hubspot_id, op) VALUES (TG_TABLE_NAME, NEW.id, NEW.hubspot_id, TG_OP);
  END IF;
  RETURN NULL;
END $$;`,
];

export async function setupSchema(sql: Sql, mapping: Mapping): Promise<void> {
  await sql.transaction(async (tx) => {
    // One setup at a time, even with several Alliesense processes starting together.
    await tx.query('SELECT pg_advisory_xact_lock(7041994)');
    for (const stmt of splitStatements(schemaSql(mapping))) await tx.query(stmt);
  });
}

/** Splits on ; at line ends, keeping $$-quoted function bodies whole. */
export function splitStatements(script: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inBody = false;
  for (const line of script.split('\n')) {
    cur += `${line}\n`;
    if ((line.match(/\$\$/g) ?? []).length % 2 === 1) inBody = !inBody;
    if (!inBody && line.trimEnd().endsWith(';')) {
      out.push(cur.trim());
      cur = '';
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
