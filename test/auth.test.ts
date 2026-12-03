import { describe, it, expect } from 'vitest';
import { testApp, withOwner } from './helpers.js';
import { hashPassword, verifyPassword } from '../src/auth/passwords.js';

describe('passwords', () => {
  it('verifies the right password and rejects a wrong one', async () => {
    const h = await hashPassword('s3cret-pass');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('s3cret-pass', h)).toBe(true);
    expect(await verifyPassword('s3cret-pasS', h)).toBe(false);
  });
});

describe('setup and sign-in', () => {
  it('reports needsOwner, allows setup once, then 409', async () => {
    const t = testApp();
    expect(await (await t.call('GET', '/api/setup/status')).json()).toEqual({ needsOwner: true, needsCode: false });
    await withOwner(t);
    const again = await t.call('POST', '/api/setup', { email: 'x@example.com', name: 'X', password: 'another long pass' });
    expect(again.status).toBe(409);
    expect(await (await t.call('GET', '/api/setup/status')).json()).toEqual({ needsOwner: false, needsCode: false });
  });

  it('rejects short passwords at setup', async () => {
    const t = testApp();
    const res = await t.call('POST', '/api/setup', { email: 'o@example.com', name: 'O', password: 'short' });
    expect(res.status).toBe(400);
  });

  it('signs in, shows /api/me, and logout ends the session', async () => {
    const t = await withOwner(testApp());
    const me = await t.call('GET', '/api/me');
    expect(await me.json()).toMatchObject({ email: 'owner@example.com', role: 'owner' });
    const cookie = t.getCookie();
    await t.call('POST', '/api/logout');
    t.setCookie(cookie);
    expect((await t.call('GET', '/api/me')).status).toBe(401);
  });

  it('gives the same message for unknown email and wrong password', async () => {
    const t = await withOwner(testApp());
    t.setCookie('');
    const a = await t.call('POST', '/api/login', { email: 'owner@example.com', password: 'wrong wrong wrong' });
    const b = await t.call('POST', '/api/login', { email: 'nobody@example.com', password: 'wrong wrong wrong' });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(await a.json()).toEqual(await b.json());
  });

  it('locks an email after 10 failed attempts in 15 minutes', async () => {
    const t = await withOwner(testApp());
    t.setCookie('');
    for (let i = 0; i < 10; i++) await t.call('POST', '/api/login', { email: 'owner@example.com', password: 'nope nope nope' });
    const res = await t.call('POST', '/api/login', { email: 'owner@example.com', password: 'correct horse battery' });
    expect(res.status).toBe(429);
  });

  it('lets the owner add a reviewer, but not a reviewer', async () => {
    const t = await withOwner(testApp());
    const add = await t.call('POST', '/api/users', { email: 'rev@example.com', name: 'Rev', password: 'reviewer password 1', role: 'reviewer' });
    expect(add.status).toBe(201);
    t.setCookie('');
    await t.call('POST', '/api/login', { email: 'rev@example.com', password: 'reviewer password 1' });
    const denied = await t.call('POST', '/api/users', { email: 'x@example.com', name: 'X', password: 'xxxxxxxxxxxx', role: 'reviewer' });
    expect(denied.status).toBe(403);
  });

  it('blocks cross-site POSTs (CSRF)', async () => {
    const t = await withOwner(testApp());
    const res = await t.call('POST', '/api/users', { email: 'e@example.com', name: 'E', password: 'xxxxxxxxxxxx', role: 'reviewer' }, { origin: 'https://evil.example' });
    expect(res.status).toBe(403);
  });

  it('records sign-ins in the audit log', async () => {
    const t = await withOwner(testApp());
    const rows = t.db.prepare("select action from audit_log").all() as { action: string }[];
    expect(rows.map((r) => r.action)).toContain('user.setup');
  });
});

describe('changing your password', () => {
  it('needs the current password, then signs out other sessions', async () => {
    const t = await withOwner(testApp());
    const first = t.getCookie();
    t.setCookie('');
    await t.call('POST', '/api/login', { email: 'owner@example.com', password: 'correct horse battery' });
    expect((await t.call('POST', '/api/me/password', { current: 'wrong password', next: 'a brand new password' })).status).toBe(400);
    expect((await t.call('POST', '/api/me/password', { current: 'correct horse battery', next: 'a brand new password' })).status).toBe(200);
    expect((await t.call('GET', '/api/me')).status).toBe(200);
    t.setCookie(first);
    expect((await t.call('GET', '/api/me')).status).toBe(401);
    t.setCookie('');
    expect((await t.call('POST', '/api/login', { email: 'owner@example.com', password: 'a brand new password' })).status).toBe(200);
  });
});

describe('lockout protection', () => {
  it('guessing from many addresses pauses sign-in for strangers, but not for the owner’s own browser', async () => {
    const t = await withOwner(testApp());
    const login = (cookie = '') =>
      t.app.request('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify({ email: 'owner@example.com', password: 'correct horse battery' }),
      });
    const first = await login();
    const device = first.headers.getSetCookie().find((c) => c.startsWith('as_device='))!.split(';')[0]!;
    expect(device).toBeTruthy();
    const insert = t.db.prepare("insert into login_attempts (email, ip) values ('owner@example.com', ?)");
    for (let i = 0; i < 30; i++) insert.run(`203.0.113.${i}`);
    expect((await login()).status).toBe(429);
    expect((await login(device)).status).toBe(200);
  });
});

describe('remembered browsers', () => {
  it('are forgotten when an owner changes the person', async () => {
    const t = await withOwner(testApp());
    await t.call('POST', '/api/users', { email: 'rev@example.com', name: 'Rev', password: 'reviewer password 1', role: 'reviewer' });
    await t.app.request('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'rev@example.com', password: 'reviewer password 1' }) });
    const rev = t.db.prepare("select id from users where email='rev@example.com'").get() as { id: number };
    expect((t.db.prepare('select count(*) n from known_devices where user_id=?').get(rev.id) as { n: number }).n).toBe(1);
    await t.call('PATCH', `/api/users/${rev.id}`, { password: 'another temp password' });
    expect((t.db.prepare('select count(*) n from known_devices where user_id=?').get(rev.id) as { n: number }).n).toBe(0);
  });
});

describe('stolen remembered browser', () => {
  it('is limited by its own failures, which strangers cannot add to', async () => {
    const t = await withOwner(testApp());
    const login = (password: string, cookie = '') =>
      t.app.request('/api/login', { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify({ email: 'owner@example.com', password }) });
    const device = (await login('correct horse battery')).headers.getSetCookie().find((c) => c.startsWith('as_device='))!.split(';')[0]!;
    const insert = t.db.prepare("insert into login_attempts (email, ip) values ('owner@example.com', ?)");
    for (let i = 0; i < 200; i++) insert.run(`198.51.100.${i % 250}`);
    expect((await login('correct horse battery', device)).status).toBe(200);
    t.db.prepare('delete from login_attempts').run();
    for (let i = 0; i < 10; i++) t.db.prepare("insert into login_attempts (email, ip, device) values ('owner@example.com', ?, ?)").run(`192.0.2.${i}`, (await import('../src/auth/sessions.js')).hashToken(device.split('=')[1]!));
    expect((await login('correct horse battery', device)).status).toBe(429);
  });
});

describe('address buckets for sign-in limits', () => {
  it('puts every address of one IPv6 /64 in one bucket, however it is written', async () => {
    const { addressBucket } = await import('../src/auth/routes.js');
    expect(addressBucket('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(addressBucket('2001:0db8:0000:0000:ffff:1:2:3')).toBe('2001:db8:0:0::/64');
    expect(addressBucket('2001:db8:0:0:1::')).toBe('2001:db8:0:0::/64');
    expect(addressBucket('::ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(addressBucket('203.0.113.5')).toBe('203.0.113.5');
  });

  it('counts simultaneous wrong guesses before any password check finishes', async () => {
    const t = await withOwner(testApp());
    t.setCookie('');
    const guesses = Array.from({ length: 15 }, () => t.app.request('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.com', password: 'wrong guess here' }) }));
    const statuses = (await Promise.all(guesses)).map((r) => r.status);
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(10);
    expect(statuses).toContain(429);
  });
});
