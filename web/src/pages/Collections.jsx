import { useState } from 'react';
import { useApi, Money, Pill, Empty, ErrorBox } from '../components.jsx';
import { api } from '../api.js';
import { naira, nairaInput, fmtDate, daysLate } from '../format.js';

export function Collections({ user }) {
  const { data, loading, error, reload } = useApi('/api/collections');
  const customers = useApi('/api/customers');
  const [form, setForm] = useState({ customer_id: '', kind: 'follow_up', owner: '', due_date: '', note: '' });
  const [err, setErr] = useState(null);
  const canWrite = !['sales_readonly', 'auditor'].includes(user.role);

  const add = async () => {
    setErr(null);
    try {
      await api.post('/api/collections', form);
      setForm({ customer_id: '', kind: 'follow_up', owner: '', due_date: '', note: '' });
      reload();
    } catch (e) { setErr(e.message); }
  };

  const setStatus = async (id, status) => {
    setErr(null);
    try { await api.patch(`/api/collections/${id}`, { status }); reload(); } catch (e) { setErr(e.message); }
  };

  const open = (data || []).filter((t) => t.status === 'open');
  const done = (data || []).filter((t) => t.status !== 'open');

  return (
    <>
      <div className="page-head">
        <h1>Collections worklist</h1>
        <span className="sub">Who owes what, who follows up, and what was promised. Assigning a task never edits the ledger.</span>
      </div>
      <ErrorBox message={err} />

      {canWrite && (
        <div className="card">
          <h2>New task</h2>
          <div className="form-row">
            <label className="field">Customer
              <select value={form.customer_id} onChange={(e) => setForm({ ...form, customer_id: e.target.value })}>
                <option value="">Choose…</option>
                {(customers.data || []).map((c) => <option key={c.id} value={c.id}>{c.name} ({c.code})</option>)}
              </select>
            </label>
            <label className="field">Kind
              <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                <option value="follow_up">Follow-up</option><option value="call">Call</option><option value="visit">Visit</option><option value="promise">Promise</option>
              </select>
            </label>
            <label className="field">Owner<input value={form.owner} onChange={(e) => setForm({ ...form, owner: e.target.value })} placeholder={user.name} /></label>
            <label className="field">Due<input type="date" value={form.due_date} onChange={(e) => setForm({ ...form, due_date: e.target.value })} /></label>
            <label className="field" style={{ flex: 1 }}>Note<input value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} /></label>
            <button className="btn" onClick={add} disabled={!form.customer_id || !form.due_date}>Add</button>
          </div>
        </div>
      )}

      {loading && <p className="muted">Loading…</p>}
      {error && <ErrorBox message={error} />}
      {data && open.length === 0 && done.length === 0 && (
        <Empty title="No collection tasks">
          Create tasks from this page or from a customer account. Tasks track follow-up work only —
          reminder wording should be reviewed by staff before sharing through your usual channels.
        </Empty>
      )}

      <div className="card">
        <h2>Open ({open.length})</h2>
        {open.length === 0 ? <p className="muted small">Nothing open.</p> : (
          <table className="grid">
            <thead><tr><th>Customer</th><th>Kind</th><th>Owner</th><th>Due</th><th className="num">Overdue balance</th><th>Note</th><th /></tr></thead>
            <tbody>
              {open.sort((a, b) => (a.due_date < b.due_date ? -1 : 1)).map((t) => {
                const late = daysLate(t.due_date);
                return (
                  <tr key={t.id}>
                    <td><a href={`/customers/${t.customer_id}`}>{t.customer_name}</a></td>
                    <td>{t.kind.replace(/_/g, ' ')}{t.promised_date && <div className="small muted">promised {fmtDate(t.promised_date)} {t.promised_amount_kobo > 0 && naira(t.promised_amount_kobo)}</div>}</td>
                    <td>{t.owner || '—'}</td>
                    <td>{fmtDate(t.due_date)}{late > 0 && <> <Pill tone="red">{late}d late</Pill></>}</td>
                    <td className="num"><Money kobo={t.overdue_kobo} /></td>
                    <td className="small">{t.note}</td>
                    <td className="num">
                      {canWrite && <button className="btn small secondary" onClick={() => setStatus(t.id, 'done')}>Mark done</button>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {done.length > 0 && (
        <div className="card">
          <h2>Recently closed ({done.length})</h2>
          <table className="grid">
            <thead><tr><th>Customer</th><th>Kind</th><th>Due</th><th>Status</th></tr></thead>
            <tbody>
              {done.slice(0, 20).map((t) => (
                <tr key={t.id}>
                  <td>{t.customer_name}</td><td>{t.kind.replace(/_/g, ' ')}</td>
                  <td>{fmtDate(t.due_date)}</td>
                  <td><Pill tone="grey">{t.status}</Pill></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}