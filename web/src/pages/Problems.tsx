import { useState } from 'react';
import { api, ApiError } from '../api';
import { timeAgo, useApi } from '../hooks';
import { useSession } from '../session';
import { Empty, Notice } from '../components/ui';
import type { Deletion, Failure } from '../types';

export function Problems() {
  const { user } = useSession();
  const owner = user?.role === 'owner';
  const failures = useApi<{ failures: Failure[] }>('/failures', { pollMs: 10_000 });
  const deletions = useApi<{ deletions: Deletion[] }>('/deletions');
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const act = async (path: string, ok: string) => {
    setMsg(null);
    try {
      await api('POST', path);
      setMsg({ kind: 'success', text: ok });
      await Promise.all([failures.reload(), deletions.reload()]);
    } catch (e) {
      setMsg({ kind: 'error', text: e instanceof ApiError ? e.message : 'Something went wrong' });
    }
  };

  return (
    <div className="page narrow">
      <h1>Problems</h1>
      <p className="muted">Records that did not sync, and deletions. Temporary errors are retried on their own; records HubSpot rejected wait here until the row is fixed or you retry.</p>
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}

      <section className="card">
        <h2>Not synced</h2>
        {failures.data?.failures.length === 0 && <Empty title="Nothing failing" />}
        <ul className="problems">
          {failures.data?.failures.map((f) => (
            <li key={f.id}>
              <div>
                <span className={`badge ${f.status === 'parked' ? 'bad' : 'warn'}`}>{f.status === 'parked' ? 'Needs attention' : 'Retrying'}</span>{' '}
                <strong>{f.object.replace(/s$/, '')}</strong> <span className="muted small">{f.row_id ? f.row_id.slice(0, 8) : `HubSpot #${f.hubspot_id}`}</span>
                <p className="problem-error">{f.error}</p>
                <span className="muted small">
                  {f.attempts} {f.attempts === 1 ? 'attempt' : 'attempts'}, last {timeAgo(f.last_at)}
                  {f.status === 'retrying' && f.next_attempt_at ? `, next ${timeAgo(f.next_attempt_at).replace(' ago', '')}` : ''}
                </span>
              </div>
              {owner && (
                <div className="row">
                  <button onClick={() => void act(`/failures/${f.id}/retry`, 'Queued for another try.')}>Retry now</button>
                  <button onClick={() => void act(`/failures/${f.id}/dismiss`, 'Dismissed.')}>Dismiss</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>

      <section className="card">
        <h2>Deletions</h2>
        {deletions.data?.deletions.length === 0 && <Empty title="No deletions" />}
        <ul className="problems">
          {deletions.data?.deletions.map((d) => (
            <li key={d.id}>
              <div>
                <strong>{d.object.replace(/s$/, '')}</strong> deleted in {d.side === 'postgres' ? 'Postgres' : 'HubSpot'}{' '}
                <span className="muted small">{timeAgo(d.at)}</span>
                <p className="muted small">
                  {d.propagated ? 'Also deleted on the other side.' : d.side === 'postgres' ? 'Kept in HubSpot, and not imported again.' : 'Kept in Postgres, marked as archived in HubSpot.'}
                  {d.cleared_at ? ' Brought back.' : ''}
                </p>
              </div>
              {owner && d.side === 'postgres' && !d.propagated && !d.cleared_at && (
                <button onClick={() => void act(`/deletions/${d.id}/bring-back`, 'It will be imported from HubSpot on the next sync.')}>Bring back from HubSpot</button>
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
