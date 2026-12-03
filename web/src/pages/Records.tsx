import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import { useSession } from '../session';
import { timeAgo, useApi } from '../hooks';
import { Empty, Notice } from '../components/ui';
import type { Field, RecordRow } from '../types';

function syncState(r: RecordRow): { label: string; cls: string } {
  if (r.failure) return { label: r.failure === 'parked' ? 'Needs attention' : 'Retrying', cls: 'bad' };
  if (r.hubspot_archived_at) return { label: 'Archived in HubSpot', cls: 'muted-badge' };
  if (!r.hubspot_id) return { label: 'Not in HubSpot yet', cls: 'warn' };
  if (r.pending) return { label: 'Sending…', cls: 'warn' };
  return { label: 'In sync', cls: 'ok' };
}

export function Records() {
  const initial = new URLSearchParams(window.location.search).get('object') === 'companies' ? 'companies' : 'contacts';
  const [object, setObject] = useState<'contacts' | 'companies'>(initial);
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => {
    const id = window.setTimeout(() => setQuery(q.trim()), 250);
    return () => window.clearTimeout(id);
  }, [q]);
  const list = useApi<{ fields: Field[]; records: RecordRow[]; total: number }>(`/records/${object}${query ? `?q=${encodeURIComponent(query)}` : ''}`, { pollMs: 5000 });
  const fields = list.data?.fields ?? [];
  // The columns people scan for; other mapped columns are in the table, just not shown here.
  const PREFERRED: Record<string, string[]> = { contacts: ['first_name', 'last_name', 'email', 'job_title', 'lifecycle_stage'], companies: ['name', 'domain', 'industry', 'city', 'country'] };
  const shown = PREFERRED[object]!.map((c) => fields.find((f) => f.column === c)).filter((f): f is Field => Boolean(f));
  const { user } = useSession();
  // Demo only: change a row the way your app would (a plain UPDATE), to watch it reach HubSpot.
  const demo = useApi<{ simulated: boolean }>('/status').data?.simulated && user?.role === 'owner';
  const [editing, setEditing] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const save = async (e: FormEvent<HTMLFormElement>, id: string) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    try {
      await api('PATCH', `/demo/postgres/${object}/${id}`, { values: Object.fromEntries(shown.map((x) => [x.column, String(f.get(x.column) ?? '')])) });
      setMsg({ kind: 'success', text: 'Updated in Postgres. The change is sent to HubSpot within seconds.' });
      setEditing(null);
      await list.reload();
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof ApiError ? err.message : 'Something went wrong' });
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Records</h1>
          <p className="muted">The rows in <code>crm.{object}</code>, and whether each one is in step with HubSpot.</p>
        </div>
      </div>
      <div className="filters">
        <div className="tabs" role="tablist" aria-label="Object">
          {(['contacts', 'companies'] as const).map((o) => (
            <button key={o} role="tab" aria-selected={o === object} className={o === object ? 'active' : ''} onClick={() => setObject(o)}>
              {o === 'contacts' ? 'Contacts' : 'Companies'}
            </button>
          ))}
        </div>
        <input type="search" aria-label="Search records" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {list.error && <Notice kind="error">{list.error}</Notice>}
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      {list.data?.records.length === 0 && <Empty title={query ? 'No records match' : 'No records yet'}>{query ? 'Try other words.' : 'They appear after the first sync.'}</Empty>}
      {list.data && list.data.records.length > 0 && (
        <>
          <p className="muted small">{list.data.total} {object}{list.data.total > 50 ? ', newest 50 shown' : ''}</p>
          <div className="table-wrap">
            <table className="records">
              <thead>
                <tr>
                  {shown.map((f) => <th key={f.column}>{f.column.replace(/_/g, ' ')}</th>)}
                  {object === 'contacts' && <th>company</th>}
                  <th>sync</th>
                  <th>changed</th>
                  {demo && <th aria-label="Actions" />}
                </tr>
              </thead>
              <tbody>
                {list.data.records.map((r) => {
                  const st = syncState(r);
                  if (editing === r.id) {
                    return (
                      <tr key={r.id}>
                        <td colSpan={shown.length + (object === 'contacts' ? 4 : 3)}>
                          <form className="hs-edit" onSubmit={(e) => void save(e, r.id)}>
                            {shown.map((x) => <label key={x.column}>{x.column.replace(/_/g, ' ')}<input name={x.column} defaultValue={(r[x.column] as string | null) ?? ''} maxLength={200} /></label>)}
                            <div className="row"><button className="primary">Save in Postgres</button><button type="button" onClick={() => setEditing(null)}>Cancel</button></div>
                          </form>
                        </td>
                      </tr>
                    );
                  }
                  return (
                    <tr key={r.id}>
                      {shown.map((f) => <td key={f.column} data-label={f.column.replace(/_/g, ' ')}>{(r[f.column] as string | null) ?? <span className="muted">-</span>}</td>)}
                      {object === 'contacts' && <td data-label="company">{(r.company_name as string | null) ?? <span className="muted">-</span>}</td>}
                      <td data-label="sync"><span className={`badge ${st.cls}`}>{st.label}</span></td>
                      <td data-label="changed" className="muted" title={new Date(r.updated_at).toLocaleString()}>{timeAgo(r.updated_at)}</td>
                      {demo && <td><button onClick={() => setEditing(r.id)}>Edit in Postgres</button></td>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
