import { describe, it, expect } from 'vitest';
import { merge } from '../src/sync/merge.js';

const F = ['name', 'city', 'phone'];
const t = { postgres: 2, hubspot: 1 };

describe('three-way merge', () => {
  it('copies a change made on one side only, and keeps independent edits to different fields', () => {
    const base = { name: 'Acme', city: 'Kampala', phone: '1' };
    const r = merge(F, base, { name: 'Acme Ltd', city: 'Kampala', phone: '1' }, { name: 'Acme', city: 'Entebbe', phone: '1' }, 'newest-wins', t);
    expect(r.toHubspot).toEqual({ name: 'Acme Ltd' });
    expect(r.toPostgres).toEqual({ city: 'Entebbe' });
    expect(r.conflicts).toEqual([]);
    expect(r.agreed).toEqual({ name: 'Acme Ltd', city: 'Entebbe', phone: '1' });
  });

  it('a field changed differently on both sides is a conflict decided by the policy', () => {
    const base = { name: 'Acme', city: null, phone: null };
    const pg = { name: 'Acme PG', city: null, phone: null };
    const hs = { name: 'Acme HS', city: null, phone: null };
    expect(merge(F, base, pg, hs, 'newest-wins', { postgres: 5, hubspot: 9 })).toMatchObject({ toPostgres: { name: 'Acme HS' }, toHubspot: {}, conflicts: [{ field: 'name', base: 'Acme', postgres: 'Acme PG', hubspot: 'Acme HS', winner: 'hubspot' }] });
    expect(merge(F, base, pg, hs, 'newest-wins', { postgres: 9, hubspot: 5 }).toHubspot).toEqual({ name: 'Acme PG' });
    expect(merge(F, base, pg, hs, 'postgres-wins', { postgres: 1, hubspot: 9 }).toHubspot).toEqual({ name: 'Acme PG' });
    expect(merge(F, base, pg, hs, 'hubspot-wins', { postgres: 9, hubspot: 1 }).toPostgres).toEqual({ name: 'Acme HS' });
    expect(merge(F, base, pg, hs, 'newest-wins', { postgres: 5, hubspot: 5 }).conflicts[0]!.winner).toBe('hubspot');
  });

  it('both sides making the same change is not a conflict', () => {
    const r = merge(F, { name: 'a', city: null, phone: null }, { name: 'b', city: null, phone: null }, { name: 'b', city: null, phone: null }, 'newest-wins', t);
    expect(r).toMatchObject({ toPostgres: {}, toHubspot: {}, conflicts: [] });
  });

  it('a cleared field is a change like any other', () => {
    const r = merge(F, { name: 'a', city: 'X', phone: null }, { name: 'a', city: null, phone: null }, { name: 'a', city: 'X', phone: null }, 'newest-wins', t);
    expect(r.toHubspot).toEqual({ city: null });
  });

  it('first link (no base): empty sides are filled, two different values are a conflict', () => {
    const r = merge(F, null, { name: 'Acme', city: null, phone: '1' }, { name: 'ACME Inc', city: 'Kampala', phone: null }, 'hubspot-wins', t);
    expect(r.toPostgres).toEqual({ name: 'ACME Inc', city: 'Kampala' });
    expect(r.toHubspot).toEqual({ phone: '1' });
    expect(r.conflicts).toEqual([{ field: 'name', base: null, postgres: 'Acme', hubspot: 'ACME Inc', winner: 'hubspot' }]);
  });
});
