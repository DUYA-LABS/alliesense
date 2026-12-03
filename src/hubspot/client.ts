/**
 * HubSpot CRM adapter (v3 objects, v4 associations), following HubSpot's documented request and response shapes.
 * The same code talks to the real API and to the bundled simulator (HUBSPOT_BASE_URL).
 * The token is sent only in the Authorization header and never appears in errors or logs.
 */

export type HsObject = { id: string; properties: Record<string, string | null>; createdAt: string; updatedAt: string; archived?: boolean; archivedAt?: string };
export type HsType = 'contacts' | 'companies';

export class HubSpotError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The request may or may not have been carried out (timeout, connection lost after sending). */
    readonly unknownOutcome = false,
    readonly category: string | null = null,
    /** For "already exists" conflicts: the id HubSpot reports for the existing record. */
    readonly existingId: string | null = null,
  ) {
    super(message);
  }
}

export type HubSpotOptions = { baseUrl: string; token: string; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; timeoutMs?: number; maxPerTenSeconds?: number; maxSearchesPerSecond?: number };

export function createHubSpot(opts: HubSpotOptions) {
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const base = opts.baseUrl.replace(/\/+$/, '');
  const limit = opts.maxPerTenSeconds ?? 90; // HubSpot private apps: 100 per 10 seconds; stay under it.
  const sent: number[] = [];
  let calls = 0;

  const searches: number[] = [];
  /** Spaces requests so no 10-second window holds more than the limit (and searches stay under ~4 per second). */
  async function pace(search: boolean) {
    for (;;) {
      const now = Date.now();
      while (sent.length && now - sent[0]! >= 10_000) sent.shift();
      while (searches.length && now - searches[0]! >= 1000) searches.shift();
      if (sent.length < limit && (!search || searches.length < (opts.maxSearchesPerSecond ?? 4))) {
        sent.push(now);
        if (search) searches.push(now);
        return;
      }
      const waitAll = sent.length >= limit ? 10_000 - (now - sent[0]!) : 0;
      const waitSearch = search && searches.length ? 1000 - (now - searches[0]!) : 0;
      await sleep(Math.max(waitAll, waitSearch, 1) + 5);
    }
  }

  /**
   * One API call. Retries 429 (after Retry-After) and 5xx; retries network failures only when `safeToRepeat`
   * (reads, updates to fixed values, archives). A create that may have happened is reported as unknownOutcome.
   */
  async function call<T>(method: string, path: string, body: unknown, safeToRepeat: boolean): Promise<T> {
    const waits = [1000, 3000, 8000, 20000];
    for (let attempt = 0; ; attempt++) {
      await pace(path.endsWith('/search'));
      calls++;
      let res: Response;
      try {
        res = await doFetch(`${base}${path}`, {
          method,
          headers: { authorization: `Bearer ${opts.token}`, 'content-type': 'application/json', accept: 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
        });
      } catch (e) {
        if (safeToRepeat && attempt < waits.length) {
          await sleep(waits[attempt]!);
          continue;
        }
        throw new HubSpotError(`Could not reach HubSpot (${(e as Error).name})`, 0, !safeToRepeat);
      }
      if (res.status === 429 || res.status >= 500) {
        if (attempt < waits.length && (res.status === 429 || safeToRepeat)) {
          const after = Number(res.headers.get('retry-after'));
          await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 60_000) : waits[attempt]!);
          continue;
        }
        throw new HubSpotError(`HubSpot answered ${res.status}`, res.status, res.status >= 500 && !safeToRepeat);
      }
      if (res.status === 204) return undefined as T;
      const text = await res.text();
      let json: Record<string, unknown> | null = null;
      try {
        json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      } catch {
        throw new HubSpotError(`HubSpot sent a reply that is not JSON (${res.status})`, res.status);
      }
      if (!res.ok) {
        const message = typeof json?.message === 'string' ? json.message : `HubSpot answered ${res.status}`;
        // Only HubSpot's own duplicate-record conflict, in its exact wording, names an existing record. Other messages
        // can repeat values a user typed (an "email" containing "Existing ID: 999"), so they are never read for ids.
        const existing = res.status === 409 && json?.category === 'CONFLICT' ? (/^Contact already exists\. Existing ID: (\d+)$/.exec(message)?.[1] ?? null) : null;
        if (res.status === 401 || res.status === 403) throw new HubSpotError(`HubSpot refused the token (${res.status}): check HUBSPOT_TOKEN and its scopes`, res.status, false, (json?.category as string) ?? null);
        throw new HubSpotError(message.split(opts.token).join('[token]'), res.status, false, (json?.category as string) ?? null, existing);
      }
      return json as T;
    }
  }

  type Page = { results: HsObject[]; paging?: { next?: { after: string } }; total?: number };

  return {
    get calls() {
      return calls;
    },

    /** Records changed at or after `since` (ISO), oldest first. `after` pages within HubSpot's 10,000-result window. */
    searchModified(type: HsType, modifiedProperty: string, since: string, properties: string[], after?: string) {
      return call<Page>('POST', `/crm/v3/objects/${type}/search`, {
        filterGroups: [{ filters: [{ propertyName: modifiedProperty, operator: 'GTE', value: String(Date.parse(since)) }] }],
        sorts: [{ propertyName: modifiedProperty, direction: 'ASCENDING' }],
        properties,
        limit: 100,
        ...(after ? { after } : {}),
      }, true);
    },

    /** The record whose property equals value (case-insensitively for email and domain), if any. */
    async findBy(type: HsType, property: string, value: string, properties: string[]): Promise<HsObject | null> {
      const page = await call<Page>('POST', `/crm/v3/objects/${type}/search`, {
        filterGroups: [{ filters: [{ propertyName: property, operator: 'EQ', value }] }],
        properties,
        limit: 2,
      }, true);
      return page.results[0] ?? null;
    },

    async batchRead(type: HsType, ids: string[], properties: string[]): Promise<HsObject[]> {
      const out: HsObject[] = [];
      for (let i = 0; i < ids.length; i += 100) {
        const r = await call<{ results: HsObject[] }>('POST', `/crm/v3/objects/${type}/batch/read`, { properties, inputs: ids.slice(i, i + 100).map((id) => ({ id })) }, true);
        out.push(...r.results);
      }
      return out;
    },

    /** Creates one record. Not repeated automatically: the caller checks for it first (see reconcile). */
    create(type: HsType, properties: Record<string, string | null>) {
      return call<HsObject>('POST', `/crm/v3/objects/${type}`, { properties }, false);
    },

    /** Sets fields to fixed values, so repeating it is harmless. */
    update(type: HsType, id: string, properties: Record<string, string | null>) {
      return call<HsObject>('PATCH', `/crm/v3/objects/${type}/${encodeURIComponent(id)}`, { properties }, true);
    },

    archive(type: HsType, id: string) {
      return call<void>('DELETE', `/crm/v3/objects/${type}/${encodeURIComponent(id)}`, undefined, true);
    },

    /**
     * Confirms whether a record that a batch read did not return is really gone: archived, or deleted entirely.
     * Returns 'live' if it exists after all (never treat "missing from a batch" as deleted without asking).
     */
    async state(type: HsType, id: string): Promise<'live' | 'archived' | 'gone'> {
      try {
        const r = await call<HsObject>('GET', `/crm/v3/objects/${type}/${encodeURIComponent(id)}?archived=true`, undefined, true);
        if (r?.archived) return 'archived';
      } catch (e) {
        if (!(e instanceof HubSpotError) || e.status !== 404) throw e;
      }
      try {
        await call<HsObject>('GET', `/crm/v3/objects/${type}/${encodeURIComponent(id)}`, undefined, true);
        return 'live';
      } catch (e) {
        if (e instanceof HubSpotError && e.status === 404) return 'gone';
        throw e;
      }
    },

    /** Archived records, newest pages first as HubSpot returns them. */
    listArchived(type: HsType, after?: string) {
      const q = new URLSearchParams({ archived: 'true', limit: '100', ...(after ? { after } : {}) });
      return call<Page>('GET', `/crm/v3/objects/${type}?${q}`, undefined, true);
    },

    /**
     * contact id -> its companies (v4 associations), each marked primary or not. HubSpot's primary
     * contact-to-company association is HUBSPOT_DEFINED type 1; any other association is not primary.
     */
    async contactCompanies(contactIds: string[]): Promise<Map<string, { id: string; primary: boolean }[]>> {
      const out = new Map<string, { id: string; primary: boolean }[]>();
      for (let i = 0; i < contactIds.length; i += 100) {
        const r = await call<{ results: { from: { id: string }; to: { toObjectId: number | string; associationTypes?: { category: string; typeId: number }[] }[] }[] }>(
          'POST', '/crm/v4/associations/contacts/companies/batch/read', { inputs: contactIds.slice(i, i + 100).map((id) => ({ id })) }, true);
        for (const row of r.results) {
          out.set(String(row.from.id), row.to.map((t) => ({ id: String(t.toObjectId), primary: (t.associationTypes ?? []).some((a) => a.category === 'HUBSPOT_DEFINED' && a.typeId === 1) })));
        }
      }
      return out;
    },

    /** Associates the company and makes it the contact's primary company (HubSpot keeps one primary). */
    associateCompany(contactId: string, companyId: string) {
      return call<unknown>('PUT', `/crm/v4/objects/contacts/${encodeURIComponent(contactId)}/associations/companies/${encodeURIComponent(companyId)}`, [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 1 }], true);
    },

    /**
     * When each of the given properties last changed (from HubSpot's property history), for deciding
     * "newest wins" per field rather than by the whole record's last-modified time.
     */
    async propertyTimes(type: HsType, id: string, properties: string[]): Promise<Record<string, number>> {
      const r = await call<{ results: { id: string; propertiesWithHistory?: Record<string, { timestamp: string }[]> }[] }>(
        'POST', `/crm/v3/objects/${type}/batch/read`, { properties: [], propertiesWithHistory: properties, inputs: [{ id }] }, true);
      const out: Record<string, number> = {};
      for (const [p, history] of Object.entries(r.results[0]?.propertiesWithHistory ?? {})) {
        const times = history.map((h) => Date.parse(h.timestamp)).filter(Number.isFinite);
        if (times.length) out[p] = Math.max(...times);
      }
      return out;
    },

    unassociateCompany(contactId: string, companyId: string) {
      return call<void>('DELETE', `/crm/v4/objects/contacts/${encodeURIComponent(contactId)}/associations/companies/${encodeURIComponent(companyId)}`, undefined, true);
    },
  };
}

export type HubSpot = ReturnType<typeof createHubSpot>;
