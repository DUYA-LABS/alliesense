import { useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import { timeAgo, useApi } from '../hooks';
import { useSession } from '../session';
import { Notice } from '../components/ui';
import type { HsRecord } from '../types';

const EDITABLE: [string, string][] = [
  ['firstname', 'First name'],
  ['lastname', 'Last name'],
  ['jobtitle', 'Job title'],
  ['lifecyclestage', 'Lifecycle stage'],
  ['phone', 'Phone'],
];

/** Demo only: plays the part of a salesperson editing contacts in HubSpot. */
export function Simulator() {
  const { user } = useSession();
  const owner = user?.role === 'owner';
  const list = useApi<{ records: HsRecord[] }>('/simulator/contacts', { pollMs: 5000 });
  const [editing, setEditing] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const save = async (e: FormEvent<HTMLFormElement>, id: string) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    try {
      await api('PATCH', `/simulator/contacts/${id}`, { properties: Object.fromEntries(EDITABLE.map(([p]) => [p, String(f.get(p) ?? '').trim() || null])) });
      setMsg({ kind: 'success', text: 'Saved in HubSpot. Alliesense picks it up on its next check.' });
      setEditing(null);
      await list.reload();
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof ApiError ? err.message : 'Something went wrong' });
    }
  };

  if (list.error) return <div className="page narrow"><h1>HubSpot (demo)</h1><Notice kind="info">This page exists only in the demo, where HubSpot is simulated.</Notice></div>;

  return (
    <div className="page narrow">
      <h1>HubSpot (demo)</h1>
      <p className="muted">The simulated HubSpot's contacts. Edit one as a salesperson would; the change reaches <code>crm.contacts</code> on the next check.</p>
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      <ul className="hs-list">
        {list.data?.records.map((r) => (
          <li key={r.id} className="card">
            {editing === r.id ? (
              <form onSubmit={(e) => void save(e, r.id)} className="hs-edit">
                {EDITABLE.map(([p, label]) => <label key={p}>{label}<input name={p} defaultValue={r.properties[p] ?? ''} maxLength={200} /></label>)}
                <div className="row">
                  <button className="primary">Save in HubSpot</button>
                  <button type="button" onClick={() => setEditing(null)}>Cancel</button>
                </div>
              </form>
            ) : (
              <div className="hs-row">
                <div>
                  <strong>{[r.properties.firstname, r.properties.lastname].filter(Boolean).join(' ') || r.properties.email}</strong>
                  <div className="muted small">{r.properties.email} · {r.properties.jobtitle ?? 'no title'} · {r.properties.lifecyclestage ?? 'no stage'}</div>
                  <div className="muted small">HubSpot #{r.id}, changed {timeAgo(r.updatedAt)}</div>
                </div>
                {owner && <button onClick={() => setEditing(r.id)}>Edit</button>}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
