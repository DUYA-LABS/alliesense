import { readFileSync } from 'node:fs';
import { z } from 'zod';

export type FieldType = 'text' | 'number' | 'boolean';
export type FieldDef = { column: string; property: string; type: FieldType };
export type ObjectName = 'companies' | 'contacts';
export type ObjectDef = {
  name: ObjectName;
  hubspotType: 'companies' | 'contacts';
  /** HubSpot's "last modified" property differs by object. */
  modifiedProperty: string;
  /** Used to find an existing HubSpot record before creating one, so a retry never makes a duplicate. */
  matchProperty: string;
  fields: FieldDef[];
};

/** Column and property names end up in SQL (DDL), so they are checked against strict patterns, never quoted blindly. */
const Column = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/, 'Column names: lower-case letters, digits and _ (max 63)');
const Property = z.string().regex(/^[a-z0-9_]{1,100}$/, 'HubSpot property names: lower-case letters, digits and _');
const Field = z.object({ column: Column, property: Property, type: z.enum(['text', 'number', 'boolean']).default('text') });
const RESERVED = new Set(['id', 'hubspot_id', 'company_id', 'created_at', 'updated_at', 'local_changed_at', 'hubspot_archived_at']);

export const MappingFile = z.object({
  contacts: z.object({ extraFields: z.array(Field).max(100).default([]) }).default({ extraFields: [] }),
  companies: z.object({ extraFields: z.array(Field).max(100).default([]) }).default({ extraFields: [] }),
});

const DEFAULTS: Record<ObjectName, ObjectDef> = {
  companies: {
    name: 'companies',
    hubspotType: 'companies',
    modifiedProperty: 'hs_lastmodifieddate',
    matchProperty: 'domain',
    fields: [
      { column: 'name', property: 'name', type: 'text' },
      { column: 'domain', property: 'domain', type: 'text' },
      { column: 'industry', property: 'industry', type: 'text' },
      { column: 'city', property: 'city', type: 'text' },
      { column: 'country', property: 'country', type: 'text' },
    ],
  },
  contacts: {
    name: 'contacts',
    hubspotType: 'contacts',
    modifiedProperty: 'lastmodifieddate',
    matchProperty: 'email',
    fields: [
      { column: 'email', property: 'email', type: 'text' },
      { column: 'first_name', property: 'firstname', type: 'text' },
      { column: 'last_name', property: 'lastname', type: 'text' },
      { column: 'phone', property: 'phone', type: 'text' },
      { column: 'job_title', property: 'jobtitle', type: 'text' },
      { column: 'lifecycle_stage', property: 'lifecyclestage', type: 'text' },
    ],
  },
};

/** The pseudo-field for a contact's company: compared as the company's HubSpot id on both sides. */
export const COMPANY_FIELD = '_company';

/** Sync order: companies first, so a contact's company already exists on both sides. */
export type Mapping = ObjectDef[];

export function loadMapping(file?: string | null): Mapping {
  const extra = file ? MappingFile.parse(JSON.parse(readFileSync(file, 'utf8'))) : MappingFile.parse({});
  return (['companies', 'contacts'] as const).map((name) => {
    const base = DEFAULTS[name];
    const fields = [...base.fields];
    for (const f of extra[name].extraFields) {
      if (RESERVED.has(f.column)) throw new Error(`Mapping: column "${f.column}" is reserved`);
      if (fields.some((x) => x.column === f.column || x.property === f.property)) throw new Error(`Mapping: ${name}.${f.column} (${f.property}) is mapped twice`);
      fields.push(f);
    }
    return { ...base, fields };
  });
}

/** HubSpot sends every property as a string (or null); Postgres values are normalised the same way to compare. */
export function normalise(value: unknown, type: FieldType): string | null {
  if (value === null || value === undefined) return null;
  const s = typeof value === 'string' ? value.trim() : String(value);
  if (s === '') return null;
  if (type === 'number') {
    const n = Number(s);
    return Number.isFinite(n) ? String(n) : s;
  }
  if (type === 'boolean') return /^(true|t|1|yes)$/i.test(s) ? 'true' : /^(false|f|0|no)$/i.test(s) ? 'false' : s;
  return s;
}
