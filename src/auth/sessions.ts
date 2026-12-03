import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db/index.js';

export const SESSION_COOKIE = 'as_session';
export const SESSION_DAYS = 14;

export type SessionUser = { id: number; email: string; name: string; role: 'owner' | 'reviewer' };

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export function createSession(db: Db, userId: number): string {
  const token = randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(hashToken(token), userId, expires);
  return token;
}

export function getSessionUser(db: Db, token: string | undefined): SessionUser | null {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.id, u.email, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled_at IS NULL`,
    )
    .get(hashToken(token), new Date().toISOString()) as SessionUser | undefined;
  return row ? { ...row } : null;
}

export function deleteSession(db: Db, token: string | undefined): void {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
}

export function pruneSessions(db: Db): void {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date().toISOString());
  db.prepare('DELETE FROM login_attempts WHERE at <= ?').run(new Date(Date.now() - 86_400_000).toISOString());
}
