export type Values = Record<string, string | null>;
export type Policy = 'newest-wins' | 'hubspot-wins' | 'postgres-wins';
export type Conflict = { field: string; base: string | null; postgres: string | null; hubspot: string | null; winner: 'postgres' | 'hubspot' };
export type MergeResult = {
  /** Fields to write to Postgres (HubSpot's value wins or only HubSpot changed). */
  toPostgres: Values;
  /** Fields to write to HubSpot (Postgres's value wins or only Postgres changed). */
  toHubspot: Values;
  /** What both sides hold afterwards: the next base. */
  agreed: Values;
  conflicts: Conflict[];
};

/**
 * Three-way merge, field by field, against the last values both sides agreed on (base):
 * - same on both sides: nothing to do;
 * - only one side changed since base: that change is copied to the other side;
 * - both changed, differently: a conflict, decided by the policy and reported.
 * With no base yet (two records just linked), an empty side takes the other's value; two different
 * non-empty values are a conflict.
 * "Newest" compares when each side last changed the record; a tie goes to HubSpot.
 */
export function merge(
  fields: string[],
  base: Values | null,
  postgres: Values,
  hubspot: Values,
  policy: Policy,
  /** When each side last changed: one time for the record, or (HubSpot) a time per field from its property history. */
  times: { postgres: number; hubspot: number | Record<string, number> },
): MergeResult {
  const out: MergeResult = { toPostgres: {}, toHubspot: {}, agreed: {}, conflicts: [] };
  const hubspotTime = (f: string) => (typeof times.hubspot === 'number' ? times.hubspot : (times.hubspot[f] ?? 0));
  const winner = (f: string): 'postgres' | 'hubspot' =>
    policy === 'postgres-wins' ? 'postgres' : policy === 'hubspot-wins' ? 'hubspot' : times.postgres > hubspotTime(f) ? 'postgres' : 'hubspot';

  for (const f of fields) {
    const p = postgres[f] ?? null;
    const h = hubspot[f] ?? null;
    if (p === h) {
      out.agreed[f] = p;
      continue;
    }
    const b = base ? (base[f] ?? null) : undefined;
    let take: 'postgres' | 'hubspot';
    if (b === undefined) {
      if (p === null) take = 'hubspot';
      else if (h === null) take = 'postgres';
      else {
        take = winner(f);
        out.conflicts.push({ field: f, base: null, postgres: p, hubspot: h, winner: take });
      }
    } else if (p === b) take = 'hubspot';
    else if (h === b) take = 'postgres';
    else {
      take = winner(f);
      out.conflicts.push({ field: f, base: b, postgres: p, hubspot: h, winner: take });
    }
    if (take === 'hubspot') out.toPostgres[f] = h;
    else out.toHubspot[f] = p;
    out.agreed[f] = take === 'hubspot' ? h : p;
  }
  return out;
}
