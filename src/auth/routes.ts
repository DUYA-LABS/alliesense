import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { getConnInfo } from '@hono/node-server/conninfo';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';
import type { AppEnv } from '../app.js';
import { tx } from '../db/index.js';
import { audit } from '../audit.js';
import { body, HttpError, idParam } from '../http.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { createSession, deleteSession, hashToken, SESSION_COOKIE, SESSION_DAYS } from './sessions.js';
import { requireUser } from './middleware.js';

const email = z.string().trim().toLowerCase().email().max(200);
const password = z.string().min(10, 'Password must be at least 10 characters').max(200);
const name = z.string().trim().min(1).max(100);

// Per email from one address (or one remembered browser): stops guessing. Per email from anywhere: a
// higher limit that remembered browsers are exempt from, so a stranger cannot lock the owner out.
const MAX_FAILED = 10;
const MAX_FAILED_ANY_ADDRESS = 30;
// Distinct emails tried from one address: spraying a few passwords across many accounts. Counting distinct
// emails (not attempts) means people behind a shared proxy mistyping their own password never trip it, and
// browsers that signed in before stay exempt, so a deliberate trip only pauses new-browser sign-ins.
const MAX_EMAILS_PER_ADDRESS = 10;
// And a cap on all failed attempts from one address, so the distinct-email rule never raises the number of guesses.
const MAX_FAILED_PER_ADDRESS = 50;
const WINDOW_MS = 15 * 60_000;

// Checked against when the email is unknown, so "no such user" takes as long as "wrong password".
let dummyHash: Promise<string> | null = null;
const getDummyHash = () => (dummyHash ??= hashPassword('placeholder-password-for-timing'));

export const authRoutes = new Hono<AppEnv>();

/**
 * On a fresh install anyone who can reach the page could create the owner, so creating it from another
 * computer (or through a proxy, or from Docker's network) needs the one-time code printed in the log.
 * Setting up from this computer itself does not.
 */
function needsSetupCode(c: Context<AppEnv>): boolean {
  if (!c.var.deps.setupCode) return false;
  if (c.var.deps.config.trustProxy) return true; // the proxy's own connection looks local
  // A reverse proxy on this computer also connects from 127.0.0.1, so the exemption needs a direct request:
  // no forwarding headers, addressed to localhost.
  if (['x-forwarded-for', 'forwarded', 'x-real-ip', 'x-forwarded-host'].some((h) => c.req.header(h))) return true;
  const host = (c.req.header('host') ?? '').replace(/:\d+$/, '').toLowerCase();
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return true;
  let peer = '';
  try {
    peer = getConnInfo(c).remote.address ?? '';
  } catch {
    return true;
  }
  return !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer);
}

// Wrong setup codes per address in the last 15 minutes (per running app). An address that gets 10 wrong is paused;
// the right code keeps working from everywhere else, so a stranger cannot block the real owner. With 12 random
// characters (about 60 bits), guessing from many addresses is hopeless anyway.
const setupCodeFailures = new WeakMap<object, Map<string, { n: number; since: number }>>();
const MAX_SETUP_CODE_FAILURES = 10;
const SETUP_WINDOW_MS = 15 * 60_000;

const sameCode = (a: string, b: string) => {
  const x = Buffer.from(a.trim().toUpperCase());
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

authRoutes.get('/setup/status', (c) => {
  const n = c.var.deps.db.prepare('SELECT count(*) AS n FROM users').get() as { n: number };
  return c.json({ needsOwner: n.n === 0, needsCode: n.n === 0 && needsSetupCode(c) });
});

authRoutes.post('/setup', async (c) => {
  const { db } = c.var.deps;
  const input = await body(c, z.object({ email, name, password, setupCode: z.string().max(40).optional() }));
  if (needsSetupCode(c)) {
    const byAddress = setupCodeFailures.get(c.var.deps) ?? new Map<string, { n: number; since: number }>();
    setupCodeFailures.set(c.var.deps, byAddress);
    const ip = clientIp(c);
    const seen = byAddress.get(ip);
    const entry = seen && Date.now() - seen.since < SETUP_WINDOW_MS ? seen : { n: 0, since: Date.now() };
    if (entry.n >= MAX_SETUP_CODE_FAILURES) throw new HttpError(429, 'Too many wrong setup codes from here. Try again in 15 minutes.');
    if (!sameCode(input.setupCode ?? '', c.var.deps.setupCode!)) {
      entry.n++;
      byAddress.set(ip, entry);
      throw new HttpError(403, 'Enter the setup code printed in Alliesense\'s log when it started.');
    }
  }
  const hash = await hashPassword(input.password);
  // Count and insert in one transaction so two simultaneous setups cannot both create an owner.
  const id = tx(db, () => {
    const n = db.prepare('SELECT count(*) AS n FROM users').get() as { n: number };
    if (n.n > 0) throw new HttpError(409, 'Setup is already complete');
    const r = db.prepare("INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, 'owner')").run(input.email, input.name, hash);
    return Number(r.lastInsertRowid);
  });
  audit(db, id, 'user.setup', 'user', id);
  startSession(c, id);
  return c.json({ id }, 201);
});

authRoutes.post('/login', async (c) => {
  const { db } = c.var.deps;
  const input = await body(c, z.object({ email, password: z.string().max(200) }));
  const since = new Date(Date.now() - WINDOW_MS).toISOString();
  const ip = clientIp(c);
  const fromHere = db.prepare('SELECT count(*) AS n FROM login_attempts WHERE email = ? AND ip = ? AND at > ?').get(input.email, ip, since) as { n: number };
  const fromAnywhere = db.prepare('SELECT count(*) AS n FROM login_attempts WHERE email = ? AND at > ?').get(input.email, since) as { n: number };
  const fromAddress = db.prepare('SELECT count(DISTINCT email) AS emails, count(*) AS n FROM login_attempts WHERE ip = ? AND at > ?').get(ip, since) as { emails: number; n: number };
  const user = db.prepare('SELECT id, password_hash, disabled_at FROM users WHERE email = ?').get(input.email) as
    | { id: number; password_hash: string; disabled_at: string | null }
    | undefined;
  // The shared limit stops guessing spread across many addresses. A browser that signed in to this
  // account before is exempt from it, so a stranger cannot lock the real person out.
  const deviceToken = getCookie(c, DEVICE_COOKIE);
  const knownDevice = user ? isKnownDevice(db, user.id, deviceToken) : false;
  const deviceHash = knownDevice && deviceToken ? hashToken(deviceToken) : null;
  const fromDevice = deviceHash ? (db.prepare('SELECT count(*) AS n FROM login_attempts WHERE device = ? AND at > ?').get(deviceHash, since) as { n: number }).n : 0;
  if (fromHere.n >= MAX_FAILED || fromDevice >= MAX_FAILED || (!knownDevice && (fromAnywhere.n >= MAX_FAILED_ANY_ADDRESS || fromAddress.emails >= MAX_EMAILS_PER_ADDRESS || fromAddress.n >= MAX_FAILED_PER_ADDRESS))) {
    throw new HttpError(429, 'Too many failed sign-in attempts. Try again in 15 minutes.');
  }

  // Count this attempt before the (slow) password check, in the same synchronous step as the limit check
  // above, so many simultaneous guesses cannot all slip under the limit. It is removed again on success.
  const attemptId = Number(db.prepare('INSERT INTO login_attempts (email, ip, device) VALUES (?, ?, ?)').run(input.email, ip, deviceHash).lastInsertRowid);
  const ok = await verifyPassword(input.password, user?.password_hash ?? (await getDummyHash()));
  if (!user || !ok || user.disabled_at) throw new HttpError(401, 'Email or password is incorrect');
  db.prepare('DELETE FROM login_attempts WHERE id = ? OR (email = ? AND ip = ?)').run(attemptId, input.email, ip);
  audit(db, user.id, 'user.login', 'user', user.id);
  startSession(c, user.id);
  if (!knownDevice) rememberDevice(c, user.id);
  return c.json({ ok: true });
});

authRoutes.post('/logout', (c) => {
  deleteSession(c.var.deps.db, getCookie(c, SESSION_COOKIE));
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
  return c.json({ ok: true });
});

authRoutes.get('/me', requireUser(), (c) => c.json(c.var.user));

authRoutes.post('/me/password', requireUser(), async (c) => {
  const { db } = c.var.deps;
  const input = await body(c, z.object({ current: z.string().max(200), next: password }));
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(c.var.user.id) as { password_hash: string };
  if (!(await verifyPassword(input.current, row.password_hash))) throw new HttpError(400, 'Your current password is not correct');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(input.next), c.var.user.id);
  // Sign out every other session for this account; keep the one making the change.
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(c.var.user.id, hashToken(getCookie(c, SESSION_COOKIE) ?? ''));
  // Remembered browsers are forgotten too; this one is remembered again at its next sign-in.
  db.prepare('DELETE FROM known_devices WHERE user_id = ?').run(c.var.user.id);
  audit(db, c.var.user.id, 'user.password_change', 'user', c.var.user.id);
  return c.json({ ok: true });
});

authRoutes.get('/users', requireUser('owner'), (c) =>
  c.json(c.var.deps.db.prepare('SELECT id, email, name, role, created_at, disabled_at FROM users ORDER BY id').all()),
);

/** Owner changes another person's role, turns their access off or on, or sets a new password. Every
 * change signs that person out everywhere. */
authRoutes.patch('/users/:id', requireUser('owner'), async (c) => {
  const { db } = c.var.deps;
  const id = idParam(c.req.param('id'));
  const input = await body(c, z.object({ role: z.enum(['owner', 'reviewer']).optional(), disabled: z.boolean().optional(), password: password.optional() }));
  if (id === c.var.user.id) throw new HttpError(409, 'Change your own password under "Your password"; your own role and access cannot be changed here');
  const hash = input.password ? await hashPassword(input.password) : null;
  tx(db, () => {
    const target = db.prepare('SELECT role, disabled_at FROM users WHERE id = ?').get(id) as { role: string; disabled_at: string | null } | undefined;
    if (!target) throw new HttpError(404, 'User not found');
    const losingOwner = target.role === 'owner' && !target.disabled_at && (input.role === 'reviewer' || input.disabled === true);
    if (losingOwner) {
      const owners = db.prepare("SELECT count(*) AS n FROM users WHERE role = 'owner' AND disabled_at IS NULL").get() as { n: number };
      if (owners.n <= 1) throw new HttpError(409, 'There must always be at least one active owner');
    }
    if (input.role) db.prepare('UPDATE users SET role = ? WHERE id = ?').run(input.role, id);
    if (input.disabled !== undefined) db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(input.disabled ? new Date().toISOString() : null, id);
    if (hash) db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM known_devices WHERE user_id = ?').run(id);
  });
  audit(db, c.var.user.id, 'user.update', 'user', id, { role: input.role, disabled: input.disabled, passwordReset: Boolean(input.password) });
  return c.json({ ok: true });
});

authRoutes.post('/users', requireUser('owner'), async (c) => {
  const { db } = c.var.deps;
  const input = await body(c, z.object({ email, name, password, role: z.enum(['owner', 'reviewer']) }));
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(input.email)) throw new HttpError(409, 'A user with that email already exists');
  const r = db
    .prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, ?)')
    .run(input.email, input.name, await hashPassword(input.password), input.role);
  const id = Number(r.lastInsertRowid);
  audit(db, c.var.user.id, 'user.create', 'user', id, { email: input.email, role: input.role });
  return c.json({ id }, 201);
});

function startSession(c: Context<AppEnv>, userId: number): void {
  const token = createSession(c.var.deps.db, userId);
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_DAYS * 86_400,
    secure: c.var.deps.config.publicUrl?.startsWith('https:') ?? false,
  });
}

/**
 * The client's address. With TRUST_PROXY=true (behind your own reverse proxy) it is the last X-Forwarded-For
 * entry, the one your proxy added, which a client cannot forge. Otherwise the connecting address: never a
 * header, because anyone can send one.
 */
function clientIp(c: Context<AppEnv>): string {
  if (c.var.deps.config.trustProxy) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',').map((s) => s.trim()).filter(Boolean).at(-1);
    if (forwarded && isIP(forwarded)) return addressBucket(forwarded);
  }
  try {
    return addressBucket(getConnInfo(c).remote.address ?? 'unknown');
  } catch {
    return 'unknown';
  }
}

const DEVICE_COOKIE = 'as_device';

function isKnownDevice(db: AppEnv['Variables']['deps']['db'], userId: number, token: string | undefined): boolean {
  if (!token) return false;
  return Boolean(db.prepare('SELECT 1 FROM known_devices WHERE token_hash = ? AND user_id = ?').get(hashToken(token), userId));
}

function rememberDevice(c: Context<AppEnv>, userId: number): void {
  const token = randomBytes(32).toString('base64url');
  c.var.deps.db.prepare('INSERT INTO known_devices (token_hash, user_id) VALUES (?, ?)').run(hashToken(token), userId);
  setCookie(c, DEVICE_COOKIE, token, {
    httpOnly: true,
    sameSite: 'Lax',
    path: '/api/login',
    maxAge: 365 * 86_400,
    secure: c.var.deps.config.publicUrl?.startsWith('https:') ?? false,
  });
}

/**
 * The address sign-in attempts are counted against. One IPv6 user controls a whole /64 network, so IPv6
 * is bucketed by its first 64 bits, after expanding shortened forms ("2001:db8::1") to all 8 groups.
 */
export function addressBucket(address: string): string {
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return mapped[1]!;
  if (!isIP(address) || isIP(address) === 4) return address;
  const [head, tail = ''] = address.split('%')[0]!.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = address.includes('::') ? (tail ? tail.split(':') : []) : [];
  const groups = address.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}
