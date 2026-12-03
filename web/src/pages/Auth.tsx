import { useEffect, useState, type FormEvent } from 'react';
import { get } from '../api';
import { api, ApiError } from '../api';

function AuthCard({ title, intro, children }: { title: string; intro: string; children: React.ReactNode }) {
  return (
    <div className="auth">
      <div className="auth-card">
        <div className="brand">
          <img src="/favicon.svg" alt="" width={28} height={28} />
          <span>Alliesense</span>
        </div>
        <h1>{title}</h1>
        <p className="muted">{intro}</p>
        {children}
      </div>
    </div>
  );
}

export function Setup({ onDone }: { onDone: () => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [needsCode, setNeedsCode] = useState(false);
  useEffect(() => {
    void get<{ needsCode?: boolean }>('/setup/status').then((s) => setNeedsCode(Boolean(s.needsCode))).catch(() => {});
  }, []);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api('POST', '/setup', { name: f.get('name'), email: f.get('email'), password: f.get('password'), setupCode: f.get('setupCode') ?? undefined });
      await onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Setup failed');
      setBusy(false);
    }
  };
  return (
    <AuthCard title="Create the owner account" intro="This is the first run. The owner manages memories, connected tools and other people.">
      <form onSubmit={submit} className="stack">
        <label>Your name<input name="name" required autoComplete="name" /></label>
        <label>Email<input name="email" type="email" required autoComplete="email" /></label>
        <label>Password<input name="password" type="password" required minLength={10} autoComplete="new-password" /><small className="muted">At least 10 characters.</small></label>
        {needsCode && (
          <label>
            Setup code
            <input name="setupCode" required autoComplete="off" spellCheck={false} />
            <small className="muted">Printed in Alliesense's log when it started (for Docker: docker compose logs). Needed because you are not on the computer it runs on.</small>
          </label>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>{busy ? 'Creating…' : 'Create account'}</button>
      </form>
    </AuthCard>
  );
}

export function Login({ onDone }: { onDone: () => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api('POST', '/login', { email: f.get('email'), password: f.get('password') });
      await onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Sign-in failed');
      setBusy(false);
    }
  };
  return (
    <AuthCard title="Sign in" intro="See whether AI assistants recommend your business.">
      <form onSubmit={submit} className="stack">
        <label>Email<input name="email" type="email" required autoComplete="username" autoFocus /></label>
        <label>Password<input name="password" type="password" required autoComplete="current-password" /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
    </AuthCard>
  );
}
