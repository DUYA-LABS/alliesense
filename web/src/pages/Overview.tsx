import { useState } from 'react';
import { api, ApiError } from '../api';
import { timeAgo, useApi } from '../hooks';
import { useSession } from '../session';
import { Link } from '../router';
import { Notice } from '../components/ui';
import type { RunInfo, Status } from '../types';

const RUN_LABEL: Record<string, string> = { pull: 'HubSpot → Postgres', push: 'Postgres → HubSpot', sweep: 'Full check' };

export function Overview() {
  const { user } = useSession();
  const owner = user?.role === 'owner';
  const status = useApi<Status>('/status', { pollMs: 5000 });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const s = status.data;

  const syncNow = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const pulled = await api<{ toPostgres: number; conflicts: number }>('POST', '/sync/pull');
      const pushed = await api<{ toHubspot: number; created: number }>('POST', '/sync/push');
      setMsg({ kind: 'success', text: `Synced: ${pulled.toPostgres} records updated in Postgres, ${pushed.toHubspot + pushed.created} in HubSpot${pulled.conflicts ? `, ${pulled.conflicts} conflicts` : ''}.` });
      await status.reload();
    } catch (e) {
      setMsg({ kind: 'error', text: e instanceof ApiError ? e.message : 'Sync failed' });
    } finally {
      setBusy(false);
    }
  };

  const health = !s ? null : s.hubspot === 'not configured' ? 'off' : s.lastError || s.openFailures ? 'attention' : 'ok';

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Overview</h1>
          <p className="muted">HubSpot and Postgres, kept in step both ways.</p>
        </div>
        {owner && s?.syncing && <button className="primary" onClick={() => void syncNow()} disabled={busy}>{busy ? 'Syncing…' : 'Sync now'}</button>}
      </div>

      {s?.simulated && (
        <Notice kind="info">
          This is the demo: HubSpot is simulated inside Alliesense and Postgres is embedded. Edit a contact on the <Link href="/hubspot">HubSpot (demo)</Link> page, or a row in <code>crm.contacts</code>, and watch it arrive on the other side.
        </Notice>
      )}
      {s?.hubspot === 'not configured' && <Notice kind="warning">HubSpot is not set up. Add a private-app token as HUBSPOT_TOKEN in .env and restart.</Notice>}
      {s?.lastError && <Notice kind="error">Last sync problem: {s.lastError}</Notice>}
      {s && !s.holdsLease && s.syncing && s.lastRuns.length > 0 && <Notice kind="warning">Another Alliesense process is syncing this database, so this one is waiting.</Notice>}
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}

      {s && (
        <>
          <div className="stats">
            <div className={`stat health-${health}`}>
              <span className="stat-label">Sync</span>
              <strong>{health === 'ok' ? 'Healthy' : health === 'attention' ? 'Needs attention' : 'Off'}</strong>
              <span className="muted small">HubSpot {s.hubspot}, Postgres {s.database}</span>
            </div>
            <div className="stat">
              <span className="stat-label">Waiting to send</span>
              <strong>{s.pending}</strong>
              <span className="muted small">changes made in Postgres</span>
            </div>
            <Link href="/conflicts" className={`stat link-card${s.conflictsToReview ? ' warn' : ''}`}>
              <span className="stat-label">Conflicts to review</span>
              <strong>{s.conflictsToReview}</strong>
              <span className="muted small">decided by "{s.policy}"</span>
            </Link>
            <Link href="/problems" className={`stat link-card${s.openFailures ? ' bad' : ''}`}>
              <span className="stat-label">Problems</span>
              <strong>{s.openFailures}</strong>
              <span className="muted small">records that did not sync</span>
            </Link>
          </div>

          <section className="card">
            <h2>Records</h2>
            <table className="simple">
              <thead><tr><th>Object</th><th>In Postgres</th><th>Linked to HubSpot</th><th>Archived in HubSpot</th></tr></thead>
              <tbody>
                {s.counts.map((c) => (
                  <tr key={c.object}>
                    <td><Link href={`/records?object=${c.object}`}>{c.object}</Link></td>
                    <td>{c.total}</td>
                    <td>{c.linked}</td>
                    <td>{c.archivedInHubspot}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="card">
            <h2>Last runs</h2>
            {s.lastRuns.length === 0 ? <p className="muted">No sync has run yet.</p> : (
              <ul className="runs">
                {(['pull', 'push', 'sweep'] as const).map((k) => s.lastRuns.find((r) => r.kind === k)).filter((r): r is RunInfo => Boolean(r)).map((r) => (
                  <li key={r.kind}>
                    <strong>{RUN_LABEL[r.kind]}</strong>
                    <span className="muted">{timeAgo(r.finished_at)}</span>
                    <span>{r.error ? <span className="error">{r.error}</span> : `${r.to_postgres} to Postgres, ${r.to_hubspot + r.created} to HubSpot${r.conflicts ? `, ${r.conflicts} conflicts` : ''}`}</span>
                  </li>
                ))}
              </ul>
            )}
            <p className="muted small">
              Postgres changes are sent every {s.every.pushSeconds} s, HubSpot is checked every {s.every.pollSeconds} s, and everything is compared once every {s.every.sweepMinutes} minutes.
              Deletes are {s.propagateDeletes ? 'copied to the other side' : 'recorded, not copied (PROPAGATE_DELETES is off)'}.
            </p>
          </section>
        </>
      )}
      {!s && status.loading && <div className="skeleton" aria-busy="true" />}
      {status.error && <Notice kind="error">{status.error}</Notice>}
    </div>
  );
}
