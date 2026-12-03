import { readFileSync } from 'node:fs';
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';

/** The small slice of a Postgres client Alliesense needs; implemented over node-postgres and PGlite. */
export type Sql = {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
  /** Runs fn in one transaction. Inside, set origin = 'hubspot' so the change triggers skip what Alliesense writes. */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  kind: 'postgres' | 'pglite';
};
export type Tx = Pick<Sql, 'query'>;

export function fromPool(pool: pg.Pool): Sql {
  return {
    kind: 'postgres',
    async query(text, params) {
      return (await pool.query(text, params as unknown[])).rows;
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn({ query: async (t, p) => (await client.query(t, p as unknown[])).rows });
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

export function fromPglite(db: PGlite): Sql {
  return {
    kind: 'pglite',
    async query(text, params) {
      return (await db.query(text, params as unknown[])).rows as never;
    },
    transaction: (fn) => db.transaction((tx) => fn({ query: async (t, p) => (await tx.query(t, p as unknown[])).rows as never })),
    close: () => db.close(),
  };
}

/** TLS for hosted Postgres: certificates are verified; a provider's own CA (e.g. Supabase's) can be given as a file. */
function tlsFor(url: URL, caFile: string | null | undefined): pg.PoolConfig['ssl'] {
  const mode = url.searchParams.get('sslmode');
  const local = ['localhost', '127.0.0.1', '::1', 'postgres', 'db'].includes(url.hostname);
  if (mode === 'disable' || (local && !mode)) return undefined;
  // Only when the connection string says so explicitly: encrypted but unverified (vulnerable to interception).
  if (mode === 'no-verify') return { rejectUnauthorized: false };
  return { rejectUnauthorized: true, ...(caFile ? { ca: readFileSync(caFile, 'utf8') } : {}) };
}

/** DATABASE_URL for a real Postgres (Supabase or any other); otherwise an embedded Postgres in a folder (or memory). */
export async function connect(opts: { databaseUrl?: string | null; caFile?: string | null; pgliteDir?: string | null }): Promise<Sql> {
  if (opts.databaseUrl) {
    const url = new URL(opts.databaseUrl);
    // sslmode is handled here, so it is removed from the string (node-postgres would otherwise override our settings).
    url.searchParams.delete('sslmode');
    const pool = new pg.Pool({ connectionString: url.toString(), max: 5, ssl: tlsFor(new URL(opts.databaseUrl), opts.caFile) });
    return fromPool(pool);
  }
  return fromPglite(new PGlite(opts.pgliteDir ?? undefined));
}
