import { describe, it, expect } from 'vitest';
import { appWorld, testApp, testConfig, withOwner } from './helpers.js';
import { loadConfig } from '../src/config.js';

const json = async <T = Record<string, unknown>>(r: Response) => (await r.json()) as T;

describe('admin API', () => {
  it('status shows counts, pending changes and the last runs; sync now runs a pull', async () => {
    const w = await appWorld();
    w.ui.create('contacts', { email: 'ada@acme.com' });
    const ran = await w.call('POST', '/api/sync/pull');
    expect(ran.status).toBe(200);
    expect(await json(ran)).toMatchObject({ toPostgres: 1 });
    await w.q("insert into crm.contacts (email) values ('new@acme.com')");
    const s = await json<{ counts: { object: string; total: number; linked: number }[]; pending: number; hubspot: string; lastRuns: { kind: string }[] }>(await w.call('GET', '/api/status'));
    expect(s.hubspot).toBe('simulated');
    expect(s.counts.find((c) => c.object === 'contacts')).toMatchObject({ total: 2, linked: 1 });
    expect(s.pending).toBe(1);
    expect(s.lastRuns.map((r) => r.kind)).toEqual(['pull']);
  });

  it('reversing a conflict puts the other value back on both sides', async () => {
    const w = await appWorld();
    const id = w.ui.create('contacts', { email: 'ada@acme.com', jobtitle: 'Engineer' });
    await w.engine.pull();
    await w.q("update crm.contacts set job_title = 'Head of Engineering'");
    w.clock.advance(5 * 60_000);
    w.ui.update('contacts', id, { jobtitle: 'CTO' });
    await w.engine.push(); // HubSpot's newer value wins
    const { conflicts } = await json<{ conflicts: { id: number; winner: string }[] }>(await w.call('GET', '/api/conflicts'));
    expect(conflicts).toHaveLength(1);
    expect((await w.call('POST', `/api/conflicts/${conflicts[0]!.id}/review`, { action: 'reverse' })).status).toBe(200);
    await w.engine.push();
    expect(w.ui.get('contacts', id)!.properties.jobtitle).toBe('Head of Engineering');
    expect((await w.q<{ job_title: string }>('select job_title from crm.contacts'))[0]!.job_title).toBe('Head of Engineering');
    expect((await w.call('POST', `/api/conflicts/${conflicts[0]!.id}/review`, { action: 'keep' })).status).toBe(409);
  });

  it('a parked failure can be retried after the cause is fixed elsewhere', async () => {
    const w = await appWorld();
    await w.q("insert into crm.contacts (email) values ('not-an-email')");
    await w.engine.push();
    const { failures } = await json<{ failures: { id: number; status: string }[] }>(await w.call('GET', '/api/failures'));
    expect(failures[0]!.status).toBe('parked');
    await w.q("update alliesense.failures set error = error"); // nothing fixed: a retry fails again and parks
    expect((await w.call('POST', `/api/failures/${failures[0]!.id}/retry`)).status).toBe(200);
    w.clock.advance(2 * 60_000); // the test clock starts a minute behind the database's
    await w.engine.push();
    expect((await json<{ failures: { status: string }[] }>(await w.call('GET', '/api/failures'))).failures[0]!.status).toBe('parked');
  });

  it('a record deleted in Postgres can be brought back from HubSpot', async () => {
    const w = await appWorld();
    w.ui.create('contacts', { email: 'ada@acme.com' });
    await w.engine.pull();
    await w.q('delete from crm.contacts');
    await w.engine.push();
    const { deletions } = await json<{ deletions: { id: number; side: string }[] }>(await w.call('GET', '/api/deletions'));
    expect(deletions[0]).toMatchObject({ side: 'postgres' });
    expect((await w.call('POST', `/api/deletions/${deletions[0]!.id}/bring-back`)).status).toBe(200);
    await w.engine.pull();
    expect(await w.q('select email from crm.contacts')).toEqual([{ email: 'ada@acme.com' }]);
  });

  it('records can be searched, and search text is never SQL', async () => {
    const w = await appWorld();
    w.ui.create('companies', { name: 'Acme 100% Ltd', domain: 'acme.com' });
    w.ui.create('companies', { name: 'Other', domain: 'other.com' });
    await w.engine.pull();
    const r = await json<{ records: { name: string }[]; total: number }>(await w.call('GET', '/api/records/companies?q=100%25'));
    expect(r.records.map((x) => x.name)).toEqual(['Acme 100% Ltd']);
    expect((await w.call('GET', "/api/records/companies?q=%27%3B%20drop%20table%20crm.companies%3B--")).status).toBe(200);
    expect((await w.q<{ n: number }>('select count(*)::int n from crm.companies'))[0]!.n).toBe(2);
    expect((await w.call('GET', '/api/records/pg_shadow')).status).toBe(404);
  });

  it('the simulator page edits HubSpot records (demo only), and the change syncs', async () => {
    const w = await appWorld();
    const id = w.ui.create('contacts', { email: 'ada@acme.com', firstname: 'Ada' });
    await w.engine.pull();
    w.clock.advance(60_000);
    expect((await w.call('PATCH', `/api/simulator/contacts/${id}`, { properties: { firstname: 'Augusta' } })).status).toBe(200);
    await w.engine.pull();
    expect((await w.q<{ first_name: string }>('select first_name from crm.contacts'))[0]!.first_name).toBe('Augusta');
    expect((await w.call('PATCH', `/api/simulator/contacts/${id}`, { properties: { 'bad prop': 'x' } })).status).toBe(400);
    const plain = await withOwner(testApp());
    expect((await plain.call('GET', '/api/simulator/contacts')).status).toBe(404);
  });
});

describe('security', () => {
  it('refuses requests for unknown host names and needs sign-in for everything', async () => {
    const t = testApp();
    expect((await t.app.request('http://evil.example/api/status', { headers: { host: 'evil.example' } })).status).toBe(421);
    expect((await t.call('GET', '/api/status')).status).toBe(401);
    expect((await t.call('GET', '/api/conflicts')).status).toBe(401);
  });

  it('a first-run owner from another computer needs the setup code', async () => {
    const t = testApp({ setupCode: 'ABCDEFGHJKMN' });
    const owner = { email: 'owner@example.com', name: 'Owner', password: 'correct horse battery' };
    expect((await t.call('POST', '/api/setup', owner)).status).toBe(403);
    expect((await t.call('POST', '/api/setup', { ...owner, setupCode: 'abcdefghjkmn' })).status).toBe(201);
  });

  it('configuration errors name the setting, never its secret value', () => {
    try {
      loadConfig({ DATABASE_URL: 'mysql://user:supersecret@db/x' });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).toContain('DATABASE_URL');
      expect((e as Error).message).not.toContain('supersecret');
    }
    expect(testConfig().hubspot).toBeNull();
  });
});

describe('demo: editing Postgres from the page', () => {
  it('is an ordinary UPDATE, so the change trigger fires and the push carries it to HubSpot', async () => {
    const w = await appWorld();
    const hsId = w.ui.create('contacts', { email: 'ada@acme.com', jobtitle: 'Engineer' });
    await w.engine.pull();
    const [row] = await w.q<{ id: string }>('select id from crm.contacts');
    expect((await w.call('PATCH', `/api/demo/postgres/contacts/${row!.id}`, { values: { job_title: 'CTO' } })).status).toBe(200);
    await w.engine.push();
    expect(w.ui.get('contacts', hsId)!.properties.jobtitle).toBe('CTO');
    expect((await w.call('PATCH', `/api/demo/postgres/contacts/${row!.id}`, { values: { 'job_title = null; --': 'x' } })).status).toBe(400);
  });
});
