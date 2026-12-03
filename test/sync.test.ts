import { describe, it, expect } from 'vitest';
import { world } from './helpers.js';

type Contact = { id: string; hubspot_id: string | null; email: string; first_name: string | null; last_name: string | null; city?: string; company_id: string | null };

describe('HubSpot to Postgres', () => {
  it('imports companies and contacts, linking each contact to its company', async () => {
    const w = await world();
    const acme = w.ui.create('companies', { name: 'Acme', domain: 'acme.com', city: 'Kampala' });
    const ada = w.ui.create('contacts', { email: 'Ada@Acme.com', firstname: 'Ada', lastname: 'Lovelace' });
    w.ui.create('contacts', { email: 'bob@example.com', firstname: 'Bob' });
    w.ui.associate(ada, acme);
    await w.engine.pull();
    const contacts = await w.q<Contact>('select * from crm.contacts order by email');
    expect(contacts.map((c) => c.email)).toEqual(['ada@acme.com', 'bob@example.com']);
    const [company] = await w.q<{ id: string; name: string; hubspot_id: string }>('select * from crm.companies');
    expect(company).toMatchObject({ name: 'Acme', hubspot_id: acme });
    expect(contacts[0]!.company_id).toBe(company!.id);
  });

  it('what Alliesense writes is never sent back (no echo)', async () => {
    const w = await world();
    w.ui.create('contacts', { email: 'ada@acme.com', firstname: 'Ada' });
    await w.engine.pull();
    expect(await w.q('select * from alliesense.outbox')).toEqual([]);
    const calls = w.mock.chaos.calls;
    await w.engine.push();
    expect(w.mock.chaos.calls).toBe(calls); // nothing to push
  });

  it('picks up later changes only, and archived records', async () => {
    const w = await world();
    const id = w.ui.create('contacts', { email: 'ada@acme.com', firstname: 'Ada' });
    await w.engine.pull();
    w.clock.advance(60_000);
    w.ui.update('contacts', id, { jobtitle: 'Engineer' });
    await w.engine.pull();
    expect((await w.q<{ job_title: string }>('select job_title from crm.contacts'))[0]!.job_title).toBe('Engineer');
    w.clock.advance(60_000);
    w.ui.archive('contacts', id);
    await w.engine.sweep(); // archived records are found by the sweep (search does not return them)
    const [row] = await w.q<{ hubspot_archived_at: string | null }>('select hubspot_archived_at from crm.contacts');
    expect(row!.hubspot_archived_at).not.toBeNull(); // recorded, not deleted (deletes do not propagate by default)
    expect((await w.q('select side, propagated from alliesense.deletions'))).toEqual([{ side: 'hubspot', propagated: false }]);
  });

  it('keeps going past HubSpot\'s search ceiling by starting a new search from the newest change', async () => {
    const w = await world({ searchCap: 300 });
    for (let i = 0; i < 450; i++) {
      w.clock.advance(1000);
      w.ui.create('companies', { name: `Co ${i}`, domain: `co${i}.example` });
    }
    await w.engine.pull();
    expect((await w.q<{ n: number }>('select count(*)::int n from crm.companies'))[0]!.n).toBe(450);
  });
});

describe('Postgres to HubSpot', () => {
  it('creates a record once, links it, and never duplicates it on later pushes', async () => {
    const w = await world();
    await w.q("insert into crm.contacts (email, first_name) values ('new@acme.com', 'New')");
    await w.engine.push();
    await w.engine.push();
    const all = w.ui.all('contacts');
    expect(all).toHaveLength(1);
    expect(all[0]!.properties).toMatchObject({ email: 'new@acme.com', firstname: 'New' });
    expect((await w.q<Contact>('select hubspot_id from crm.contacts'))[0]!.hubspot_id).toBe(all[0]!.id);
    expect(await w.q('select * from alliesense.outbox')).toEqual([]);
  });

  it('links to an existing HubSpot contact with the same email instead of creating a second one', async () => {
    const w = await world();
    const existing = w.ui.create('contacts', { email: 'ada@acme.com', firstname: 'Ada', phone: '+256 700 000000' });
    await w.q("insert into crm.contacts (email, last_name) values ('ADA@acme.com', 'Lovelace')");
    await w.engine.push();
    expect(w.ui.all('contacts')).toHaveLength(1);
    expect(w.ui.get('contacts', existing)!.properties.lastname).toBe('Lovelace'); // empty side filled
    const [row] = await w.q<Contact & { phone: string }>('select * from crm.contacts');
    expect(row).toMatchObject({ hubspot_id: existing, first_name: 'Ada', phone: '+256 700 000000' });
  });

  it('a create whose reply was lost is found, not repeated', async () => {
    const w = await world();
    await w.q("insert into crm.contacts (email) values ('lost@acme.com')");
    w.mock.chaos.failAfterNext = 1; // HubSpot creates it, the reply never arrives
    await w.engine.push();
    expect(w.ui.all('contacts')).toHaveLength(1);
    expect((await w.q<Contact>('select hubspot_id from crm.contacts'))[0]!.hubspot_id).toBeNull();
    expect((await w.q('select status from alliesense.failures'))).toEqual([{ status: 'retrying' }]);
    w.clock.advance(3 * 60_000); // past the retry wait and HubSpot's search catch-up
    await w.engine.push();
    expect(w.ui.all('contacts')).toHaveLength(1);
    expect((await w.q<Contact>('select hubspot_id from crm.contacts'))[0]!.hubspot_id).toBe(w.ui.all('contacts')[0]!.id);
    expect((await w.q('select status from alliesense.failures'))).toEqual([{ status: 'resolved' }]);
  });

  it('a record HubSpot rejects is parked with its reason, and retried once the row is fixed', async () => {
    const w = await world();
    await w.q("insert into crm.contacts (email) values ('not-an-email')");
    await w.engine.push();
    const [f] = await w.q<{ status: string; error: string }>('select status, error from alliesense.failures');
    expect(f).toMatchObject({ status: 'parked' });
    expect(f!.error).toContain('INVALID_EMAIL');
    w.clock.advance(3 * 60_000);
    await w.engine.push(); // still parked: nothing changed
    expect(w.ui.all('contacts')).toHaveLength(0);
    await w.q("update crm.contacts set email = 'fixed@acme.com'");
    await w.engine.push();
    expect(w.ui.all('contacts').map((c) => c.properties.email)).toEqual(['fixed@acme.com']);
  });

  it('sends a contact\'s company as a HubSpot association', async () => {
    const w = await world();
    const acme = w.ui.create('companies', { name: 'Acme', domain: 'acme.com' });
    await w.engine.pull();
    await w.q("insert into crm.contacts (email, company_id) select 'ada@acme.com', id from crm.companies");
    await w.engine.push();
    const contact = w.ui.all('contacts')[0]!;
    expect([...(w.state.assoc.get(contact.id)?.keys() ?? [])]).toEqual([acme]);
    expect([...w.state.assoc.get(contact.id)!.get(acme)!]).toContain(1); // set as the primary company
  });

  it('a delete in Postgres is recorded but not copied by default, and the record is not imported again', async () => {
    const w = await world();
    const id = w.ui.create('contacts', { email: 'ada@acme.com' });
    await w.engine.pull();
    await w.q('delete from crm.contacts');
    await w.engine.push();
    expect(w.ui.get('contacts', id)!.archived).toBe(false);
    w.clock.advance(60_000);
    w.ui.update('contacts', id, { firstname: 'Ada' });
    await w.engine.pull();
    expect(await w.q('select * from crm.contacts')).toEqual([]);
  });

  it('with PROPAGATE_DELETES, a delete in Postgres archives the HubSpot record', async () => {
    const w = await world({ propagateDeletes: true });
    const id = w.ui.create('contacts', { email: 'ada@acme.com' });
    await w.engine.pull();
    await w.q('delete from crm.contacts');
    await w.engine.push();
    expect(w.ui.get('contacts', id)!.archived).toBe(true);
  });
});

describe('both sides changing', () => {
  it('independent edits to different fields both survive, with no conflict', async () => {
    const w = await world();
    const id = w.ui.create('contacts', { email: 'ada@acme.com', firstname: 'Ada', jobtitle: 'Engineer' });
    await w.engine.pull();
    w.clock.advance(120_000);
    w.ui.update('contacts', id, { jobtitle: 'CTO' });
    await w.q("update crm.contacts set phone = '+256 700 111222'");
    await w.engine.push();
    await w.engine.pull();
    expect(w.ui.get('contacts', id)!.properties).toMatchObject({ jobtitle: 'CTO', phone: '+256 700 111222' });
    expect((await w.q<{ job_title: string; phone: string }>('select job_title, phone from crm.contacts'))[0]).toEqual({ job_title: 'CTO', phone: '+256 700 111222' });
    expect(await w.q('select * from alliesense.conflicts')).toEqual([]);
  });

  it('the same field changed on both sides is a recorded conflict; the newest change wins', async () => {
    const w = await world();
    const id = w.ui.create('contacts', { email: 'ada@acme.com', jobtitle: 'Engineer' });
    await w.engine.pull();
    await w.q("update crm.contacts set job_title = 'Head of Engineering'");
    w.clock.advance(5 * 60_000); // HubSpot's edit comes later
    w.ui.update('contacts', id, { jobtitle: 'CTO' });
    await w.engine.push();
    expect(w.ui.get('contacts', id)!.properties.jobtitle).toBe('CTO');
    expect((await w.q<{ job_title: string }>('select job_title from crm.contacts'))[0]!.job_title).toBe('CTO');
    expect(await w.q('select field, base_value, postgres_value, hubspot_value, winner from alliesense.conflicts')).toEqual([
      { field: 'jobtitle', base_value: 'Engineer', postgres_value: 'Head of Engineering', hubspot_value: 'CTO', winner: 'hubspot' },
    ]);
  });

  it('a push reads HubSpot first, so a change made there since the last pull is not overwritten', async () => {
    const w = await world();
    const id = w.ui.create('contacts', { email: 'ada@acme.com', firstname: 'Ada', city: null } as never);
    await w.engine.pull();
    w.clock.advance(60_000);
    w.ui.update('contacts', id, { firstname: 'Augusta' }); // not pulled yet
    await w.q("update crm.contacts set last_name = 'King'");
    await w.engine.push();
    expect(w.ui.get('contacts', id)!.properties).toMatchObject({ firstname: 'Augusta', lastname: 'King' });
  });

  it('a company change made only as a HubSpot association is caught by the sweep', async () => {
    const w = await world();
    const a = w.ui.create('companies', { name: 'A', domain: 'a.com' });
    const b = w.ui.create('companies', { name: 'B', domain: 'b.com' });
    const c = w.ui.create('contacts', { email: 'x@a.com' });
    w.ui.associate(c, a);
    await w.engine.pull();
    w.clock.advance(10 * 60_000);
    w.ui.create('contacts', { email: 'later@b.com' }); // moves the contacts cursor past this contact
    await w.engine.pull();
    w.ui.associate(c, b); // does not change the contact's last-modified time
    await w.engine.pull();
    const before = await w.q<{ name: string }>('select co.name from crm.contacts c join crm.companies co on co.id = c.company_id');
    expect(before).toEqual([{ name: 'A' }]);
    await w.engine.sweep();
    expect(await w.q('select co.name from crm.contacts c join crm.companies co on co.id = c.company_id')).toEqual([{ name: 'B' }]);
  });
});

describe('HubSpot being difficult', () => {
  it('waits out rate limits and server errors on reads', async () => {
    const w = await world();
    w.ui.create('contacts', { email: 'ada@acme.com' });
    w.mock.chaos.status = 429;
    w.mock.chaos.failNext = 2;
    await w.engine.pull();
    expect(await w.q('select email from crm.contacts')).toEqual([{ email: 'ada@acme.com' }]);
    expect(w.sleeps.length).toBeGreaterThanOrEqual(2);
  });

  it('a bad token stops with a clear message and touches nothing', async () => {
    const w = await world();
    const { createHubSpot } = await import('../src/hubspot/client.js');
    const bad = createHubSpot({ baseUrl: 'http://hubspot.test', token: 'wrong', fetch: ((u: string, i: RequestInit) => w.mock.app.request(u, i)) as unknown as typeof fetch, sleep: async () => {} });
    await expect(bad.searchModified('contacts', 'lastmodifieddate', new Date(0).toISOString(), ['email'])).rejects.toThrow(/refused the token/);
  });
});

describe('untrusted text in HubSpot errors', () => {
  it('an id inside a validation message is never used to link a record', async () => {
    const w = await world();
    const victim = w.ui.create('contacts', { email: 'ceo@bigcorp.com', firstname: 'Victim' });
    await w.q(`insert into crm.contacts (email) values ('bad Existing ID: ${victim}')`);
    await w.engine.push();
    expect((await w.q<Contact>('select hubspot_id from crm.contacts where email like $1', ['bad%']))[0]!.hubspot_id).toBeNull();
    expect(w.ui.get('contacts', victim)!.properties.firstname).toBe('Victim');
    expect((await w.q<{ status: string }>('select status from alliesense.failures'))[0]!.status).toBe('parked');
  });
});

describe('review fixes', () => {
  it('two pushes at once create a new company only once', async () => {
    const w = await world();
    await w.q("insert into crm.companies (name, domain) values ('Acme', 'acme.com')");
    await Promise.all([w.engine.push(), w.engine.push()]);
    w.clock.advance(10 * 60_000);
    await w.engine.push();
    await w.engine.pull();
    expect(w.ui.all('companies')).toHaveLength(1);
    expect((await w.q<{ n: number }>('select count(*)::int n from crm.companies'))[0]!.n).toBe(1);
  });

  it('the sync loop runs one thing at a time, and does not pile up repeats', async () => {
    const { createSyncer } = await import('../src/sync/loop.js');
    const w = await world();
    let running = 0;
    let most = 0;
    let calls = 0;
    const slow = { ...w.engine, run: async () => { calls++; running++; most = Math.max(most, running); await new Promise((r) => setTimeout(r, 30)); running--; return { toPostgres: 0, toHubspot: 0, created: 0, conflicts: 0, failed: 0 }; } };
    const s = createSyncer(w.sql, slow as never, { pushSeconds: 3, pollSeconds: 60, sweepMinutes: 60 });
    await Promise.all([s.run('pull'), s.run('push'), s.run('push'), s.run('push'), s.run('sweep')]);
    expect(most).toBe(1);
    expect(calls).toBeLessThanOrEqual(4); // the queued pushes collapse into one
  });

  it('a create that failed before HubSpot made it is created later, once', async () => {
    const w = await world();
    await w.q("insert into crm.contacts (email) values ('late@acme.com')");
    w.mock.chaos.failCreates = 1; // a 500 on the create: the outcome is unknown, and here nothing was created
    await w.engine.push();
    expect(w.ui.all('contacts')).toHaveLength(0);
    w.clock.advance(70_000);
    await w.engine.push(); // too early to retry: stays queued, not silently dropped
    expect((await w.q('select 1 from alliesense.outbox')).length).toBeGreaterThan(0);
    w.clock.advance(5 * 60_000);
    await w.engine.push();
    expect(w.ui.all('contacts').map((c) => c.properties.email)).toEqual(['late@acme.com']);
    expect((await w.q<{ hubspot_id: string | null }>('select hubspot_id from crm.contacts'))[0]!.hubspot_id).not.toBeNull();
  });

  it('a pull imports every record even when its own updates reorder HubSpot\'s results', async () => {
    const w = await world();
    for (let i = 0; i < 250; i++) {
      w.clock.advance(1000);
      w.ui.create('contacts', { email: `p${i}@acme.com` });
    }
    // Unlinked Postgres twins for the first 60: linking fills their phone in HubSpot, moving them to the end.
    for (let i = 0; i < 60; i++) await w.q('insert into crm.contacts (email, phone) values ($1, $2)', [`p${i}@acme.com`, `+1 555 ${i}`]);
    await w.q('delete from alliesense.outbox');
    await w.engine.pull();
    expect((await w.q<{ n: number }>('select count(*)::int n from crm.contacts')).at(0)!.n).toBe(250);
    expect((await w.q<{ n: number }>('select count(*)::int n from crm.contacts where hubspot_id is null')).at(0)!.n).toBe(0);
  });

  it('a HubSpot record that failed to import is retried by a later pull', async () => {
    const w = await world();
    await w.q("alter table crm.contacts add constraint no_bad check (first_name is distinct from 'Bad')");
    w.ui.create('contacts', { email: 'bad@acme.com', firstname: 'Bad' });
    await w.engine.pull();
    expect(await w.q('select * from crm.contacts')).toEqual([]);
    expect((await w.q<{ status: string; hubspot_id: string }>('select status, hubspot_id from alliesense.failures'))[0]!.status).toBe('retrying');
    await w.q('alter table crm.contacts drop constraint no_bad');
    w.clock.advance(10 * 60_000);
    await w.engine.pull();
    expect((await w.q<{ email: string }>('select email from crm.contacts'))[0]!.email).toBe('bad@acme.com');
  });

  it('a conflict Postgres won is recorded even if the Postgres half of the round fails', async () => {
    const w = await world();
    const id = w.ui.create('contacts', { email: 'ada@acme.com', jobtitle: 'Engineer', firstname: 'Ada' });
    await w.engine.pull();
    w.ui.update('contacts', id, { jobtitle: 'CTO', firstname: 'Bad' }); // HubSpot's job title change is older...
    await w.q("update crm.contacts set job_title = 'Head of Engineering'"); // ...than this one
    await w.q("alter table crm.contacts add constraint no_bad check (first_name is distinct from 'Bad')");
    await w.engine.push();
    expect(w.ui.get('contacts', id)!.properties.jobtitle).toBe('Head of Engineering');
    expect(await w.q('select field, hubspot_value, winner from alliesense.conflicts')).toEqual([{ field: 'jobtitle', hubspot_value: 'CTO', winner: 'postgres' }]);
  });

  it('a contact with several companies keeps the company the app chose', async () => {
    const w = await world();
    const a = w.ui.create('companies', { name: 'A', domain: 'a.com' });
    const b = w.ui.create('companies', { name: 'B', domain: 'b.com' });
    const c = w.ui.create('companies', { name: 'C', domain: 'c.com' });
    const ct = w.ui.create('contacts', { email: 'x@a.com' });
    w.ui.associate(ct, a);
    w.ui.addCompany(ct, b);
    await w.engine.pull();
    expect(await w.q('select co.name from crm.contacts x join crm.companies co on co.id = x.company_id')).toEqual([{ name: 'A' }]);
    await w.q("update crm.contacts set company_id = (select id from crm.companies where name = 'C')");
    await w.engine.push();
    await w.engine.sweep();
    expect(await w.q('select co.name from crm.contacts x join crm.companies co on co.id = x.company_id')).toEqual([{ name: 'C' }]);
    expect([...w.state.assoc.get(ct)!.entries()].find(([, t]) => t.has(1))![0]).toBe(c);
    expect(await w.q('select * from alliesense.conflicts')).toEqual([]);
  });

  it('a row deleted in Postgres is not brought back by a pull that runs before the push', async () => {
    const w = await world();
    const id = w.ui.create('contacts', { email: 'ada@acme.com' });
    await w.engine.pull();
    await w.q('delete from crm.contacts');
    w.clock.advance(60_000);
    w.ui.update('contacts', id, { firstname: 'Ada' });
    await w.engine.pull(); // before any push
    expect(await w.q('select * from crm.contacts')).toEqual([]);
  });

  it('"newest wins" uses when the field changed in HubSpot, not when the record last changed', async () => {
    const w = await world();
    const id = w.ui.create('contacts', { email: 'ada@acme.com', jobtitle: 'Engineer' });
    await w.engine.pull();
    w.ui.update('contacts', id, { jobtitle: 'CTO' }); // older than the Postgres change below
    await w.q("update crm.contacts set job_title = 'Head of Engineering'");
    w.clock.advance(5 * 60_000);
    w.ui.update('contacts', id, { phone: '+1 555 0100' }); // makes the record newer, but not its job title
    await w.engine.push();
    expect(w.ui.get('contacts', id)!.properties.jobtitle).toBe('Head of Engineering');
    expect((await w.q<{ winner: string }>('select winner from alliesense.conflicts'))[0]!.winner).toBe('postgres');
  });

  it('follows a record HubSpot merged into another, without a duplicate row', async () => {
    const w = await world();
    const gone = w.ui.create('contacts', { email: 'ada@old.com', firstname: 'Ada' });
    await w.engine.pull();
    w.clock.advance(60_000);
    const keep = w.ui.create('contacts', { email: 'ada@new.com', firstname: 'Ada' });
    w.ui.merge('contacts', keep, gone);
    await w.engine.sweep();
    await w.engine.pull();
    const rows = await w.q<{ hubspot_id: string; email: string }>('select hubspot_id, email from crm.contacts');
    expect(rows).toEqual([{ hubspot_id: keep, email: 'ada@new.com' }]);
  });
});
