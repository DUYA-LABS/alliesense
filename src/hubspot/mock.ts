import { Hono } from 'hono';

/**
 * A simulated HubSpot: the subset of the CRM v3/v4 API that Alliesense uses, with HubSpot's documented
 * response shapes and behaviour (search paging and its 10,000-result ceiling, duplicate-email conflicts,
 * validation errors, archive, associations, rate limits). Used for tests, the demo, and trying Alliesense
 * without a HubSpot account. Not a full HubSpot.
 */

type Rec = { id: string; properties: Record<string, string | null>; createdAt: string; updatedAt: string; archived: boolean; archivedAt?: string; history?: Record<string, { value: string | null; timestamp: string }[]> };
type Type = 'contacts' | 'companies';
export type MockState = { nextId: number; objects: Record<Type, Map<string, Rec>>; assoc: Map<string, Map<string, Set<number>>>; mergedInto: Map<string, string> };

const MODIFIED: Record<Type, string> = { contacts: 'lastmodifieddate', companies: 'hs_lastmodifieddate' };
const KNOWN: Record<Type, Set<string>> = {
  contacts: new Set(['email', 'firstname', 'lastname', 'phone', 'jobtitle', 'lifecyclestage', 'company', 'website', 'city', 'country', 'hs_lead_status']),
  companies: new Set(['name', 'domain', 'industry', 'city', 'country', 'phone', 'numberofemployees', 'annualrevenue', 'description']),
};
const SYSTEM = new Set(['hs_object_id', 'createdate', 'lastmodifieddate', 'hs_lastmodifieddate', 'hs_merged_object_ids']);

export type MockOptions = {
  token: string;
  /** Requests allowed per 10 seconds (HubSpot private apps: 100). */
  ratePerTenSeconds?: number;
  /** Clock, so tests control time. */
  now?: () => number;
  /** Search results reachable by paging (HubSpot: 10,000). */
  searchCap?: number;
};

export function createMockState(): MockState {
  return { nextId: 1001, objects: { contacts: new Map(), companies: new Map() }, assoc: new Map(), mergedInto: new Map() };
}

const err = (status: number, message: string, category: string, extra: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ status: 'error', message, correlationId: crypto.randomUUID(), category, ...extra }), { status, headers: { 'content-type': 'application/json' } });

export function mockHubSpot(state: MockState, opts: MockOptions) {
  const app = new Hono();
  const now = opts.now ?? Date.now;
  const rate = opts.ratePerTenSeconds ?? 100;
  const hits: number[] = [];
  /** Test knobs: make the next N requests fail with this status. */
  // failAfterNext: the next N writes are carried out, but the reply is lost (a 502), like a dropped connection.
  const chaos = { failNext: 0, status: 500, calls: 0, failAfterNext: 0, failCreates: 0 };

  const iso = () => new Date(now()).toISOString();
  const view = (r: Rec, props: string[] | undefined) => ({
    id: r.id,
    properties: Object.fromEntries(
      [...new Set(['hs_object_id', 'createdate', MODIFIED[typeOf(r)], ...(props ?? [])])].map((p) => [p, r.properties[p] ?? null]),
    ),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    archived: r.archived,
    ...(r.archivedAt ? { archivedAt: r.archivedAt } : {}),
  });
  const typeOf = (r: Rec): Type => (state.objects.contacts.get(r.id) === r ? 'contacts' : 'companies');

  function validate(type: Type, props: Record<string, unknown>, selfId?: string): Response | null {
    for (const k of Object.keys(props)) {
      if (!KNOWN[type].has(k) && !SYSTEM.has(k)) return err(400, `Property values were not valid: [{"isValid":false,"message":"Property \\"${k}\\" does not exist","error":"PROPERTY_DOESNT_EXIST","name":"${k}"}]`, 'VALIDATION_ERROR');
      if (SYSTEM.has(k)) return err(400, `Property values were not valid: [{"isValid":false,"message":"\\"${k}\\" is a read only property","error":"READ_ONLY_VALUE","name":"${k}"}]`, 'VALIDATION_ERROR');
    }
    if (type === 'contacts' && props.email !== undefined && props.email !== null && props.email !== '') {
      const email = String(props.email);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return err(400, `Property values were not valid: [{"isValid":false,"message":"Email address ${email} is invalid","error":"INVALID_EMAIL","name":"email"}]`, 'VALIDATION_ERROR');
      const dup = [...state.objects.contacts.values()].find((c) => !c.archived && c.id !== selfId && c.properties.email?.toLowerCase() === email.toLowerCase());
      if (dup) return err(409, `Contact already exists. Existing ID: ${dup.id}`, 'CONFLICT');
    }
    return null;
  }

  function write(type: Type, rec: Rec, props: Record<string, unknown>) {
    for (const [k, v] of Object.entries(props)) {
      // HubSpot stores emails in lower case and treats "" as clearing the value.
      const s = v === null || v === undefined || v === '' ? null : String(v);
      rec.properties[k] = k === 'email' && s ? s.toLowerCase() : s;
      rec.history ??= {};
      (rec.history[k] ??= []).unshift({ value: rec.properties[k] ?? null, timestamp: iso() });
    }
    rec.updatedAt = iso();
    rec.properties[MODIFIED[type]] = rec.updatedAt;
  }

  app.use('*', async (c, next) => {
    if (c.req.header('authorization') !== `Bearer ${opts.token}`) {
      return err(401, 'Authentication credentials not found. This API supports OAuth 2.0 authentication.', 'INVALID_AUTHENTICATION');
    }
    chaos.calls++;
    const t = now();
    while (hits.length && t - hits[0]! >= 10_000) hits.shift();
    if (hits.length >= rate) {
      return new Response(JSON.stringify({ status: 'error', message: 'You have reached your ten_secondly_rolling limit.', errorType: 'RATE_LIMIT', policyName: 'TEN_SECONDLY_ROLLING', correlationId: crypto.randomUUID() }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '1' },
      });
    }
    hits.push(t);
    // failCreates: the next N creates fail with a 500 before anything is created.
    if (chaos.failCreates > 0 && c.req.method === 'POST' && /^\/crm\/v3\/objects\/[a-z]+$/.test(c.req.path)) {
      chaos.failCreates--;
      return err(500, 'Internal error (simulated)', 'INTERNAL_ERROR');
    }
    if (chaos.failNext > 0) {
      chaos.failNext--;
      return err(chaos.status, 'Internal error (simulated)', 'INTERNAL_ERROR');
    }
    await next();
    if (chaos.failAfterNext > 0 && c.req.method !== 'GET' && !c.req.path.endsWith('/search') && !c.req.path.endsWith('/read')) {
      chaos.failAfterNext--;
      c.res = err(502, 'Bad gateway (simulated: the change was made, the reply was lost)', 'INTERNAL_ERROR');
    }
  });

  const typeParam = (t: string | undefined): Type | null => (t === 'contacts' || t === 'companies' ? t : null);

  app.post('/crm/v3/objects/:type/search', async (c) => {
    const type = typeParam(c.req.param('type'));
    if (!type) return err(404, 'Unknown object type', 'OBJECT_NOT_FOUND');
    const body = (await c.req.json()) as { filterGroups?: { filters: { propertyName: string; operator: string; value: string }[] }[]; sorts?: { propertyName: string; direction: string }[]; properties?: string[]; limit?: number; after?: string };
    const limit = Math.min(body.limit ?? 10, 200);
    const after = Number(body.after ?? 0);
    if (after + limit > (opts.searchCap ?? 10_000)) return err(400, 'There was a problem with the request.', 'VALIDATION_ERROR', { message: 'Paging past 10,000 results is not supported for search' });
    const asTime = (v: string | null) => (v === null ? NaN : /^\d+$/.test(v) ? Number(v) : Date.parse(v));
    let rows = [...state.objects[type].values()].filter((r) => !r.archived);
    const groups = body.filterGroups ?? [];
    if (groups.length) {
      rows = rows.filter((r) =>
        groups.some((g) =>
          g.filters.every((f) => {
            const v = r.properties[f.propertyName] ?? null;
            if (f.operator === 'EQ') return v !== null && v.toLowerCase() === String(f.value).toLowerCase();
            if (f.operator === 'GTE') return asTime(v) >= asTime(String(f.value));
            if (f.operator === 'GT') return asTime(v) > asTime(String(f.value));
            return false;
          }),
        ),
      );
    }
    const sort = body.sorts?.[0];
    rows.sort((a, b) => {
      if (sort) {
        const d = asTime(a.properties[sort.propertyName] ?? null) - asTime(b.properties[sort.propertyName] ?? null);
        if (d) return sort.direction === 'DESCENDING' ? -d : d;
      }
      return Number(a.id) - Number(b.id);
    });
    const page = rows.slice(after, after + limit);
    const next = after + limit < rows.length ? { paging: { next: { after: String(after + limit) } } } : {};
    return c.json({ total: rows.length, results: page.map((r) => view(r, body.properties)), ...next });
  });

  app.post('/crm/v3/objects/:type/batch/read', async (c) => {
    const type = typeParam(c.req.param('type'));
    if (!type) return err(404, 'Unknown object type', 'OBJECT_NOT_FOUND');
    const body = (await c.req.json()) as { properties?: string[]; propertiesWithHistory?: string[]; inputs: { id: string }[] };
    if (body.inputs.length > 100) return err(400, 'Batch size limit is 100', 'VALIDATION_ERROR');
    // A merged-away id reads as the record it was merged into.
    const results = body.inputs.map((i) => state.objects[type].get(state.mergedInto.get(String(i.id)) ?? String(i.id))).filter((r): r is Rec => Boolean(r && !r.archived));
    return c.json({
      status: 'COMPLETE',
      results: [...new Set(results)].map((r) => ({
        ...view(r, body.properties),
        ...(body.propertiesWithHistory?.length ? { propertiesWithHistory: Object.fromEntries(body.propertiesWithHistory.map((p) => [p, r.history?.[p] ?? []])) } : {}),
      })),
      startedAt: iso(),
      completedAt: iso(),
    });
  });

  app.post('/crm/v3/objects/:type', async (c) => {
    const type = typeParam(c.req.param('type'));
    if (!type) return err(404, 'Unknown object type', 'OBJECT_NOT_FOUND');
    const { properties = {} } = (await c.req.json()) as { properties?: Record<string, unknown> };
    const invalid = validate(type, properties);
    if (invalid) return invalid;
    const id = String(state.nextId++);
    const rec: Rec = { id, properties: { hs_object_id: id, createdate: iso() }, createdAt: iso(), updatedAt: iso(), archived: false };
    write(type, rec, properties);
    state.objects[type].set(id, rec);
    return c.json(view(rec, Object.keys(properties)), 201);
  });

  app.patch('/crm/v3/objects/:type/:id', async (c) => {
    const type = typeParam(c.req.param('type'));
    const rec = type ? state.objects[type].get(c.req.param('id')) : undefined;
    if (!type || !rec || rec.archived) return err(404, 'Object not found.  objectId are usually numeric.', 'OBJECT_NOT_FOUND');
    const { properties = {} } = (await c.req.json()) as { properties?: Record<string, unknown> };
    const invalid = validate(type, properties, rec.id);
    if (invalid) return invalid;
    write(type, rec, properties);
    return c.json(view(rec, Object.keys(properties)));
  });

  app.delete('/crm/v3/objects/:type/:id', (c) => {
    const type = typeParam(c.req.param('type'));
    const rec = type ? state.objects[type].get(c.req.param('id')) : undefined;
    if (rec && !rec.archived) {
      rec.archived = true;
      rec.archivedAt = iso();
      rec.updatedAt = rec.archivedAt;
    }
    return new Response(null, { status: 204 });
  });

  app.get('/crm/v3/objects/:type/:id', (c) => {
    const type = typeParam(c.req.param('type'));
    const id = c.req.param('id');
    const archived = c.req.query('archived') === 'true';
    const rec = type ? state.objects[type].get(archived ? id : (state.mergedInto.get(id) ?? id)) : undefined;
    if (!rec || rec.archived !== archived) return err(404, 'Object not found.  objectId are usually numeric.', 'OBJECT_NOT_FOUND');
    return c.json(view(rec, c.req.query('properties')?.split(',')));
  });

  app.get('/crm/v3/objects/:type', (c) => {
    const type = typeParam(c.req.param('type'));
    if (!type) return err(404, 'Unknown object type', 'OBJECT_NOT_FOUND');
    const archived = c.req.query('archived') === 'true';
    const limit = Math.min(Number(c.req.query('limit') ?? 10), 100);
    const rows = [...state.objects[type].values()].filter((r) => r.archived === archived).sort((a, b) => Number(a.id) - Number(b.id));
    const after = rows.findIndex((r) => Number(r.id) > Number(c.req.query('after') ?? 0));
    const start = c.req.query('after') ? (after < 0 ? rows.length : after) : 0;
    const page = rows.slice(start, start + limit);
    const next = start + limit < rows.length ? { paging: { next: { after: page.at(-1)!.id } } } : {};
    return c.json({ results: page.map((r) => view(r, c.req.query('properties')?.split(','))), ...next });
  });

  // contact -> company -> association type ids. 279 is the plain contact-to-company association, 1 is "Primary"
  // (one per contact). Association changes do not bump the contact's last-modified time here (conservative:
  // Alliesense must not rely on it), so the engine's periodic full reconcile is what picks them up.
  const links = (contactId: string) => {
    let m = state.assoc.get(contactId);
    if (!m) state.assoc.set(contactId, (m = new Map()));
    return m;
  };
  function link(contactId: string, companyId: string, types: number[]) {
    const m = links(contactId);
    if (types.includes(1)) for (const t of m.values()) t.delete(1); // a new primary replaces the old one
    const set = m.get(companyId) ?? new Set<number>([279]);
    for (const t of types) set.add(t);
    m.set(companyId, set);
  }

  app.post('/crm/v4/associations/contacts/companies/batch/read', async (c) => {
    const body = (await c.req.json()) as { inputs: { id: string }[] };
    const results = body.inputs
      .map((i) => String(i.id))
      .filter((id) => (state.assoc.get(id)?.size ?? 0) > 0)
      .map((id) => ({
        from: { id },
        to: [...state.assoc.get(id)!].map(([to, types]) => ({
          toObjectId: Number(to),
          associationTypes: [...types].map((typeId) => ({ category: 'HUBSPOT_DEFINED', typeId, label: typeId === 1 ? 'Primary' : null })),
        })),
      }));
    return c.json({ status: 'COMPLETE', results, startedAt: iso(), completedAt: iso() });
  });

  // Two documented forms: .../associations/default/companies/{id} (plain) and .../associations/companies/{id} with labels.
  const associate = async (c: import('hono').Context, plain: boolean) => {
    const contact = state.objects.contacts.get(c.req.param('id') ?? '');
    const company = state.objects.companies.get(c.req.param('to') ?? '');
    if (!contact || !company || contact.archived || company.archived) return err(404, 'Object not found', 'OBJECT_NOT_FOUND');
    if (plain) link(contact.id, company.id, [279]);
    else {
      const labels = (await c.req.json().catch(() => [])) as { associationCategory: string; associationTypeId: number }[];
      link(contact.id, company.id, labels.map((l) => l.associationTypeId));
    }
    return c.json({ status: 'COMPLETE', results: [{ from: { id: contact.id }, to: { id: company.id } }] });
  };
  app.put('/crm/v4/objects/contacts/:id/associations/default/companies/:to', (c) => associate(c, true));
  app.put('/crm/v4/objects/contacts/:id/associations/companies/:to', (c) => associate(c, false));

  app.delete('/crm/v4/objects/contacts/:id/associations/companies/:to', (c) => {
    state.assoc.get(c.req.param('id'))?.delete(c.req.param('to'));
    return new Response(null, { status: 204 });
  });

  app.notFound(() => err(404, 'Not found in the simulated HubSpot (Alliesense only simulates the endpoints it uses).', 'NOT_FOUND'));

  /** Changes made "by a salesperson in HubSpot": used by tests and the demo. */
  const ui = {
    create(type: Type, props: Record<string, string | null>) {
      const id = String(state.nextId++);
      const rec: Rec = { id, properties: { hs_object_id: id, createdate: iso() }, createdAt: iso(), updatedAt: iso(), archived: false };
      write(type, rec, props);
      state.objects[type].set(id, rec);
      return id;
    },
    update(type: Type, id: string, props: Record<string, string | null>) {
      write(type, state.objects[type].get(id)!, props);
    },
    archive(type: Type, id: string) {
      const r = state.objects[type].get(id)!;
      r.archived = true;
      r.archivedAt = iso();
      r.updatedAt = r.archivedAt;
    },
    /** Associates the company and makes it the contact's primary company. */
    associate(contactId: string, companyId: string) {
      link(contactId, companyId, [279, 1]);
    },
    /** Adds a further, non-primary company. */
    addCompany(contactId: string, companyId: string) {
      link(contactId, companyId, [279]);
    },
    /** HubSpot merge: gone disappears; reads of its id return the survivor, which lists gone in hs_merged_object_ids. */
    merge(type: Type, keepId: string, goneId: string) {
      const keep = state.objects[type].get(keepId)!;
      const gone = state.objects[type].get(goneId)!;
      gone.archived = true;
      state.mergedInto.set(goneId, keepId);
      write(type, keep, {});
      keep.properties.hs_merged_object_ids = [keep.properties.hs_merged_object_ids, goneId].filter(Boolean).join(';');
    },
    get: (type: Type, id: string) => state.objects[type].get(id),
    all: (type: Type) => [...state.objects[type].values()].filter((r) => !r.archived),
  };

  return { app, chaos, ui };
}

export type MockUi = ReturnType<typeof mockHubSpot>['ui'];
