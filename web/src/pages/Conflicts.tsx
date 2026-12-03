import { useState } from 'react';
import { api, ApiError } from '../api';
import { timeAgo, useApi } from '../hooks';
import { useSession } from '../session';
import { Empty, Notice } from '../components/ui';
import type { Conflict } from '../types';

const show = (v: string | null) => (v === null ? <span className="muted">(empty)</span> : v);
const fieldName = (f: string) => (f === '_company' ? 'company' : f);

export function Conflicts() {
  const { user } = useSession();
  const owner = user?.role === 'owner';
  const [reviewed, setReviewed] = useState(false);
  const list = useApi<{ conflicts: Conflict[] }>(`/conflicts${reviewed ? '?reviewed=1' : ''}`, { pollMs: 10_000 });
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const review = async (c: Conflict, action: 'keep' | 'reverse') => {
    setMsg(null);
    try {
      await api('POST', `/conflicts/${c.id}/review`, { action });
      setMsg({ kind: 'success', text: action === 'keep' ? 'Kept.' : 'Reversed: the other value is being sent to both sides.' });
      await list.reload();
    } catch (e) {
      setMsg({ kind: 'error', text: e instanceof ApiError ? e.message : 'Something went wrong' });
    }
  };

  return (
    <div className="page narrow">
      <div className="page-head">
        <div>
          <h1>Conflicts</h1>
          <p className="muted">The same field changed differently in HubSpot and Postgres. Alliesense decided by your policy so sync never stops; check the decision here.</p>
        </div>
        <label className="check"><input type="checkbox" checked={reviewed} onChange={(e) => setReviewed(e.target.checked)} /> Show reviewed</label>
      </div>
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      {list.error && <Notice kind="error">{list.error}</Notice>}
      {list.data?.conflicts.length === 0 && <Empty title={reviewed ? 'Nothing reviewed yet' : 'No conflicts to review'}>Edits to different fields merge on their own; only the same field changed on both sides comes here.</Empty>}
      <ul className="conflicts">
        {list.data?.conflicts.map((c) => (
          <li key={c.id} className="card">
            <div className="conflict-head">
              <strong>{c.object.replace(/s$/, '')} · {fieldName(c.field)}</strong>
              <span className="muted small">{timeAgo(c.at)}{c.hubspot_id ? ` · HubSpot #${c.hubspot_id}` : ''}</span>
            </div>
            <dl className="sides">
              <div className={c.winner === 'postgres' ? 'won' : ''}><dt>Postgres</dt><dd>{show(c.postgres_value)}</dd></div>
              <div className={c.winner === 'hubspot' ? 'won' : ''}><dt>HubSpot</dt><dd>{show(c.hubspot_value)}</dd></div>
              <div><dt>Before</dt><dd>{show(c.base_value)}</dd></div>
            </dl>
            <p className="small muted">{c.winner === 'hubspot' ? 'HubSpot' : 'Postgres'} won ({c.policy}).{c.reviewed_at ? ` ${c.decision === 'reversed' ? 'Reversed' : 'Kept'} by ${c.reviewed_by}.` : ''}</p>
            {owner && !c.reviewed_at && (
              <div className="row">
                <button className="primary" onClick={() => void review(c, 'keep')}>Keep {c.winner === 'hubspot' ? 'HubSpot' : 'Postgres'}'s value</button>
                <button onClick={() => void review(c, 'reverse')}>Use {c.winner === 'hubspot' ? 'Postgres' : 'HubSpot'}'s value</button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
