# Alliesense v1 design

**Status:** design calls made by Claude on Arthur's instruction ("I make the design calls and record them"), 2026-12-03.
No HubSpot account and no Supabase project were approved, so HubSpot is simulated and Postgres runs in-process
(PGlite) for tests and the demo; CI also runs against a real Postgres server.

## Intent

Teams keep customer data in HubSpot and in their own Postgres database (often Supabase). Engineers want to query
and join CRM data with SQL; sales wants changes made in the app to show up in HubSpot. Today that means brittle
one-way exports or a paid sync service.

Alliesense keeps HubSpot contacts and companies and a set of Postgres tables in step, both ways, without losing
anyone's edit. Open source (MIT), self-hosted, a Duya Labs showcase.

## Goals
1. **Two-way, near real time.**
   - HubSpot changes land in Postgres within a minute (incremental polling).
   - Inserts, updates and optional deletes in the Postgres tables reach HubSpot within seconds (database triggers feed an outbox).
2. **No silent overwrites.**
   - Changes are merged field by field against the last value both sides agreed on.
   - A field changed differently on both sides is a recorded conflict, decided by a policy. You can review it and reverse the decision.
3. **No duplicates and no lost changes.**
   - Every step is safe to repeat after a crash or retry.
   - Creates are matched before they are made: contacts by email, companies by domain.
4. **Plain SQL on the database side.** Ordinary tables (`crm.contacts`, `crm.companies`) that apps read and write
   like any others. Extra HubSpot properties map to columns through a config file.
5. **Visible health.** A web page shows the sync state, pending changes, conflicts and failures, with retry and resolve.

## Non-goals (v1)
- **Other objects** (deals, tickets, custom objects). Their mapping is the same, so they are later work.
- **Other CRMs.**
- **Webhooks from HubSpot.** They need a public URL; polling covers v1, and webhooks can wake the poller later.
- **Syncing into tables the user already has.** Alliesense owns its tables; views or triggers can bridge.

## Anti-goals
1. **One side silently overwrites a field the other side just changed.**
2. **Duplicate contacts in HubSpot** after a retry or restart.
3. **A delete in one system wiping records in the other without being asked.** Deletes propagate only when
   `PROPAGATE_DELETES=true`; otherwise they are recorded and shown.
4. **An echo loop.** A change Alliesense itself applied must never be sent back.

## Approaches considered
- **A. Polling + database triggers + outbox, three-way field merge (chosen).**
  - Works with any Postgres, Supabase included: triggers are plain PL/pgSQL, with no logical replication slot or superuser.
  - Polling HubSpot's search API by `lastmodifieddate` is reliable and needs no public URL.
- **B. Logical replication (wal2json) + HubSpot webhooks.** Lower latency, but it needs replication privileges
  (not on many hosted plans) and a public HTTPS endpoint. Too much setup for v1.
- **C. Periodic full compare.** Simple, but costs O(records) API calls per run, hits HubSpot rate limits, and
  cannot tell who changed what, so it cannot merge safely.

## How it works
- **Postgres schemas.**
  - `crm` holds the data tables: a uuid `id`, a unique `hubspot_id`, the mapped columns and `updated_at`.
  - `alliesense` holds sync state: `outbox` (row changes captured by triggers), `base` (the last agreed value of each field per record), `cursors`, `conflicts`, `failures`, `runs`.
- **Echo suppression.** When Alliesense applies a HubSpot change it sets `SET LOCAL alliesense.origin = 'hubspot'` inside the transaction, and the triggers skip those rows.
- **HubSpot → Postgres.**
  - Search for objects with `lastmodifieddate` at or after the cursor, minus a 2-minute overlap. Sort ascending, 100 per page.
  - When HubSpot's 10,000-result search limit is reached, restart from the last timestamp seen.
  - Each record is merged per field: changed in HubSpot only, apply; changed in Postgres only, keep (the outbox sends it); changed in both, a conflict.
- **Postgres → HubSpot.**
  - The outbox is drained in order per record, in batches of up to 100.
  - Updates send only the changed fields.
  - Creates search by email or domain first and link an existing record instead of creating a second one. HubSpot's own duplicate-email error is treated the same way.
- **Conflict policy:** `newest-wins` (default; compares HubSpot's property timestamp with the time of the Postgres change), `hubspot-wins` or `postgres-wins`. Every conflict is stored with both values, and the UI can flip the decision.
- **Rate limits.** Requests are paced to stay under the private-app limit (100 per 10 seconds); 429s wait for `Retry-After`. Failed items are retried with backoff, then parked as failures for the UI.
- **Simulated HubSpot.**
  - `alliesense mock-hubspot` serves the subset of the HubSpot CRM v3 API that Alliesense uses: search, batch read/create/update/archive, list archived, and associations.
  - It follows the documented request and response shapes and error formats (`VALIDATION_ERROR`, 409 conflict with the existing id, 429 with `Retry-After`) and the 10,000-result search limit.
  - The real adapter talks to it through `HUBSPOT_BASE_URL`, so the code under test is the code that runs against HubSpot.
- **Admin web page.** Hono + React, with the auth used by PromptOrders, AskMinds and Omnibride (setup code, host allowlist, sign-in limits). Its own small SQLite file holds users and sessions; all sync state lives in Postgres, next to the data, so it commits atomically with the data.

## Constraints
- Node 22+, MIT, no paid service needed to try it.
- The HubSpot token is a private-app token with CRM read/write scopes for contacts and companies. It never reaches the browser or the logs.

## Left to the builder
- Default field set: contacts get email, firstname, lastname, phone, jobtitle, lifecyclestage and company; companies get name, domain, industry, city and country.
- Page layout, in the shared house style with its own accent colour.
