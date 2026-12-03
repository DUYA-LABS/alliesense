# Alliesense

**Two-way sync between HubSpot and Postgres, without losing anyone's edit.**

Sales works in HubSpot. Your app and your analysts work in Postgres (or Supabase). Alliesense keeps HubSpot
contacts and companies and two plain Postgres tables in step, both ways: a salesperson's change reaches your
database within a minute, and a change your app makes reaches HubSpot within seconds.

Open source, self-hosted, works with any Postgres including Supabase. Built by [Duya Labs](https://duyalabs.xyz). MIT licensed.

![Overview: sync health, pending changes, conflicts and problems](docs/screenshots/overview.png)

**[Watch the 24-second demo](docs/media/alliesense-demo.mp4)**

| A conflict, decided and reversible | A record HubSpot rejected, with its reason |
| --- | --- |
| ![Conflicts](docs/screenshots/conflicts.png) | ![Problems](docs/screenshots/problems.png) |

## What it does

- **Plain SQL tables.** `crm.companies` and `crm.contacts`, with a `company_id` foreign key, so you can join CRM
  data with your own. Your app reads and writes them like any other table. Extra HubSpot properties map to extra
  columns ([docs/mapping.md](docs/mapping.md)).
- **Both directions.**
  - Database triggers record every insert, update and delete your app makes, and the changes are sent to HubSpot.
  - HubSpot is checked every minute for changes.
  - A full comparison once an hour catches anything polling cannot see.
- **Field-level merge.** Each field is compared with the last value both sides agreed on. A salesperson changing
  a job title while your app changes the phone number is not a conflict: both edits survive.
- **Conflicts are decided, recorded and reversible.** When the same field changes on both sides, a policy decides
  (newest change wins by default), so sync never stops. Both values are kept, and one click puts the other value
  back on both sides.
- **No duplicates.**
  - A new contact is matched by email (companies by domain) before anything is created.
  - A create whose reply was lost is found, not repeated.
  - What Alliesense writes is never echoed back.
- **Deletes are safe.**
  - By default a delete on one side is recorded and shown, not copied: a dropped table never empties your CRM.
  - Set `PROPAGATE_DELETES=true` to copy them.
- **Visible problems.**
  - Records HubSpot rejects (an invalid email, say) are parked with HubSpot's own reason.
  - They are retried as soon as the row is fixed.
  - Temporary errors and rate limits are retried with backoff.

## Try it in one minute (no accounts)

You need Node.js 22.13 or newer.

```bash
git clone https://github.com/DUYA-LABS/alliesense.git
cd alliesense
npm install
npm run build
npm run demo          # prints a sign-in; open http://localhost:3940
```

The demo runs a simulated HubSpot (4 companies, 8 contacts) and an embedded Postgres, both inside the process.
Edit a contact on the **HubSpot (demo)** page and watch it arrive in **Records**. Edit a row there ("Edit in
Postgres" runs a plain SQL `UPDATE`, as your app would) and watch it arrive in HubSpot. Edit the same field on
both sides to see a conflict.

![Records in Postgres, each with its sync state](docs/screenshots/records.png)

## Use it with your HubSpot and your database

1. **Create a HubSpot private app** with these scopes:
   - `crm.objects.contacts.read`
   - `crm.objects.contacts.write`
   - `crm.objects.companies.read`
   - `crm.objects.companies.write`
2. **Copy `.env.example` to `.env`** and set:
   - `HUBSPOT_TOKEN`
   - `DATABASE_URL`: any Postgres. For Supabase, use the connection string from Project settings → Database.
3. **Run `npm start`** (or `docker compose up -d --build`).
   - On the first start it creates the tables and imports everything from HubSpot.
   - Rows you insert into `crm.contacts` are created in HubSpot.

Alliesense needs ordinary table privileges plus permission to create a schema, a few tables and triggers. It
does not need superuser rights or logical replication, so it runs on Supabase and other hosted Postgres plans.

## How it works

| Direction | How |
| --- | --- |
| Postgres → HubSpot | Triggers on `crm.*` add each change to `alliesense.outbox`. Every few seconds the outbox is drained: Alliesense reads the current HubSpot record, merges field by field, and writes only what changed. |
| HubSpot → Postgres | HubSpot's search API finds records modified since the last check (with a 2-minute overlap), and they go through the same merge. Archived records are noticed too. |
| Safety net | Once an hour every linked record is compared again. This catches changes HubSpot does not report as modifications, such as a contact moved to another company. |

All sync state lives in the `alliesense` schema, next to your data, so it commits in the same transactions:

- the last agreed values
- the outbox
- conflicts
- failures
- deletions

Only one Alliesense process syncs a database at a time; a second copy waits.

Design and decisions: [docs/superpowers/specs/2026-12-03-alliesense-v1-design.md](docs/superpowers/specs/2026-12-03-alliesense-v1-design.md).
Security: [docs/security.md](docs/security.md).

## Tested

- Unit and integration tests for:
  - the merge
  - conflicts
  - lost replies
  - rate limits
  - HubSpot's 10,000-result search ceiling
  - deletes
  - echo suppression
  - a malicious "Existing ID" in error text
- CI runs every test on an embedded Postgres and again on a real Postgres 17 server.
- A browser journey covers both directions, a conflict and its reversal, and a rejected record and its fix.

The HubSpot simulator implements the endpoints Alliesense uses, following HubSpot's documented request and
response shapes. Testing against a live HubSpot portal is the step left to you.

## Status

Version 0.1: contacts and companies.

Known limit: a company with no domain (or a contact with no email) whose create reply was lost cannot be
looked up afterwards. It is parked for you to check rather than created twice, but if HubSpot did create it, it
can appear as a second Postgres row until you delete one.

Not done yet:
- deals and custom objects
- HubSpot webhooks (polling covers it for now)
- syncing into tables you already have

## License

MIT. See [LICENSE](LICENSE).
