import { isIP } from 'node:net';
import { getCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../app.js';
import { HttpError } from '../http.js';
import { getSessionUser, SESSION_COOKIE } from './sessions.js';

export function requireUser(role?: 'owner') {
  return createMiddleware<AppEnv>(async (c, next) => {
    const user = getSessionUser(c.var.deps.db, getCookie(c, SESSION_COOKIE));
    if (!user) throw new HttpError(401, 'Please sign in');
    if (role === 'owner' && user.role !== 'owner') throw new HttpError(403, 'Only the owner can do this');
    c.set('user', user);
    await next();
  });
}

/**
 * Browsers send Origin on cross-site writes. Writes whose Origin is not this server are refused,
 * which together with SameSite=Lax cookies blocks cross-site request forgery.
 */
export const sameOrigin = createMiddleware<AppEnv>(async (c, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
    const origin = c.req.header('origin');
    if (origin) {
      const host = (c.var.deps.config.trustProxy ? c.req.header('x-forwarded-host') : undefined) ?? c.req.header('host') ?? new URL(c.req.url).host;
      let originHost = '';
      try {
        originHost = new URL(origin).host;
      } catch {
        // A malformed Origin is treated as foreign.
      }
      if (originHost !== host) throw new HttpError(403, 'Cross-site request refused');
    } else if (c.req.header('sec-fetch-site') === 'cross-site') {
      throw new HttpError(403, 'Cross-site request refused');
    }
  }
  await next();
});

/**
 * Only answers requests addressed to a name we expect. Without this, a website using DNS rebinding (its own
 * domain pointed at 127.0.0.1) could talk to Alliesense from your browser with a matching Origin, and on a
 * fresh install create the owner account. Rebinding needs a domain name, so IP addresses are always fine;
 * names are: localhost, the PUBLIC_URL host, and anything in ALLOWED_HOSTS.
 */
export function allowedHosts(names: string[]) {
  const allowed = new Set(['localhost', ...names.map((n) => n.toLowerCase())]);
  return createMiddleware<AppEnv>(async (c, next) => {
    const raw = c.req.header('host') ?? new URL(c.req.url).host;
    let hostname = '';
    try {
      hostname = new URL(`http://${raw}`).hostname.toLowerCase();
    } catch {
      // Unparseable Host: refused below.
    }
    const ip = isIP(hostname.replace(/^\[|\]$/g, '')) !== 0;
    if (!ip && !allowed.has(hostname) && !hostname.endsWith('.localhost')) {
      return c.json({ error: `Requests for "${hostname || raw}" are not accepted. Add it to ALLOWED_HOSTS if this is how you reach Alliesense.` }, 421);
    }
    await next();
  });
}
