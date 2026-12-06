import { useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import { useApi, Money, Pill, Empty, ErrorBox } from '../components.jsx';
import { api } from '../api.js';
import { downloadUrl } from '../api.js';
import { naira, fmtDate, daysLate } from '../format.js';

export function Customers() {
  const [search, setSearch] = useState('');
  const { data, loading, error } = useApi(`/api/customers?search=${encodeURIComponent(search)}`);

  return (
    <>
      <div className="page-head">
        <h1>Customers</h1>
        <span className="sub">Open exposure per customer, derived from approved allocations.</span>
      </div>
      <div className="card">
        <input placeholder="Search name or code…" value={search} onChange={(e) => setSearch(e.target.value)} style={{ width: 260 }} />
      </div>
      {loading && <p className="muted">Loading…</p>}
      {error && <ErrorBox message={error} />}
      {data && data.length === 0 && (
        <Empty title="No customers yet">
          Import your customer master in the <Link to="/imports">Import centre</Link> (kind: Customers),
          or wait for the next import. Until then there is nothing to show.
        </Empty>
      )}
      {data && data.length > 0 && (
        <div className="card">
          <table className="grid">
            <thead>
              <tr>
                <th>Code</th><th>Customer</th><th>Territory</th><th>Owner</th>
                <th className="num">Open</th><th className="num">Overdue</th><th>Invoices</th>
              </tr>
            </thead>
            <tbody>
              {data.map((c) => (
                <tr key={c.id} className="clickable" onClick={() => (window.location.href = `/customers/${c.id}`)}>
                  <td>{c.code}</td>
                  <td>{c.name}{c.payer_aliases && <div className="small muted">aliases: {c.payer_aliases}</div>}</td>
                  <td>{c.territory || '—'}</td>
                  <td>{c.sales_owner || '—'}</td>
                  <td className="num"><Money kobo={c.open_kobo} /></td>
                  <td className="num" style={{ color: c.overdue_kobo > 0 ? 'var(--red)' : undefined }}><Money kobo={c.overdue_kobo} /></td>
                  <td>{c.open_invoice_count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

export function CustomerDetail({ user }) {
  const { id } = useParams();
  const { data, loading, error, reload } = useApi(`/api/customers/${id}`);
  const [note, setNote] = useState('');
  const [promise, setPromise] = useState({ promised_date: '', promised_amount_kobo: '', note: '' });
  const [task, setTask] = useState({ kind: 'follow_up', owner: '', due_date: '', note: '' });
  const [err, setErr] = useState(null);
  const canWrite = !['sales_readonly', 'auditor'].includes(user.role);

  if (loading) return <p className="muted">Loading…</p>;
  if (error) return <ErrorBox message={error} />;
  const c = data.customer;

  const timeline = [
    ...data.invoices.map((i) => ({ date: i.invoice_date, type: 'invoice', item: i })),
    ...data.payments.map((p) => ({ date: p.txn_date, type: 'payment', item: p })),
    ...data.credit_notes.map((cn) => ({ date: cn.note_date, type: 'credit', item: cn })),
    ...data.disputes.map((d) => ({ date: d.created_at.slice(0, 10), type: 'dispute', item: d })),
    ...data.tasks.map((t) => ({ date: t.created_at.slice(0, 10), type: 'task', item: t })),
  ].sort((a, b) => (a.date < b.date ? 1 : -1));

  return (
    <>
      <div className="page-head">
        <h1>{c.name}</h1>
        <span className="sub">{c.code} · {c.territory || 'no territory'} · owner: {c.sales_owner || 'unassigned'} · branch: {c.branch_name || '—'} · terms: {c.terms_days} days</span>
      </div>
      <ErrorBox message={err} />

      <div className="kpis">
        <div className="kpi"><div className="label">Open exposure</div><div className="value"><Money kobo={data.invoices.reduce((s, i) => s + i.open_kobo, 0)} className="" /></div></div>
        <div className="kpi"><div className="label">Overdue</div><div className="value"><Money kobo={data.invoices.filter((i) => i.days_overdue > 0).reduce((s, i) => s + i.open_kobo, 0)} className="" /></div></div>
        <div className="kpi"><div className="label">Open disputes</div><div className="value">{data.disputes.filter((d) => d.status === 'open').length}</div></div>
      </div>

      <div className="split">
        <div className="card">
          <h2>Open invoices</h2>
          {data.invoices.length === 0 ? <Empty title="No open invoices" /> : (
            <table className="grid">
              <thead><tr><th>Invoice</th><th>Due</th><th>Order ref</th><th className="num">Open</th></tr></thead>
              <tbody>
                {data.invoices.map((i) => (
                  <tr key={i.id}>
                    <td>{i.invoice_no}{i.days_overdue > 0 && <> <Pill tone="red">{i.days_overdue}d late</Pill></>}</td>
                    <td>{fmtDate(i.due_date)}</td>
                    <td className="small">{i.order_ref || '—'}</td>
                    <td className="num"><Money kobo={i.open_kobo} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div style={{ marginTop: 10 }}>
            <a className="btn small secondary" href={downloadUrl(`/api/exports/customers/${c.id}/statement.csv`)}>Download statement (CSV)</a>
          </div>
        </div>

        <div>
          <div className="card">
            <h2>Activity</h2>
            {timeline.length === 0 && <Empty title="No activity recorded yet" />}
            <div className="scroll-y" style={{ maxHeight: 320 }}>
              {timeline.map((t, i) => (
                <div key={i} className="timeline-item">
                  <div className="small muted">{fmtDate(t.date)} · {t.type}</div>
                  {t.type === 'invoice' && <div>{t.item.invoice_no} — {naira(t.item.total_kobo)}{t.item.applied_kobo > 0 && <> · applied {naira(t.item.applied_kobo)}</>}</div>}
                  {t.type === 'payment' && <div>Payment {naira(t.item.amount_kobo)} from {t.item.payer_name || 'unknown'}{t.item.applied_kobo < t.item.amount_kobo && <span className="muted"> ({naira(t.item.amount_kobo - t.item.applied_kobo)} unapplied)</span>}</div>}
                  {t.type === 'credit' && <div>Credit note {t.item.credit_note_no} — {naira(t.item.amount_kobo)} ({t.item.reason || 'no reason'})</div>}
                  {t.type === 'dispute' && <div>Dispute {naira(t.item.amount_kobo)} — {t.item.reason_code.replace(/_/g, ' ')} <Pill tone={t.item.status === 'open' ? 'amber' : 'green'}>{t.item.status}</Pill></div>}
                  {t.type === 'task' && <div>Task: {t.item.note || t.item.kind} — due {fmtDate(t.item.due_date)} <Pill tone={t.item.status === 'open' ? 'blue' : 'grey'}>{t.item.status}</Pill></div>}
                </div>
              ))}
            </div>
          </div>

          {canWrite && (
            <>
              <div className="card">
                <h3>Record a promise to pay</h3>
                <div className="form-row">
                  <label className="field">Date<input type="date" value={promise.promised_date} onChange={(e) => setPromise({ ...promise, promised_date: e.target.value })} /></label>
                  <label className="field">Amount (₦)<input type="number" step="0.01" value={promise.promised_amount_kobo} onChange={(e) => setPromise({ ...promise, promised_amount_kobo: e.target.value })} /></label>
                </div>
                <label className="field">Note<input value={promise.note} onChange={(e) => setPromise({ ...promise, note: e.target.value })} placeholder="What did the customer say?" /></label>
                <button className="btn small" style={{ marginTop: 8 }} onClick={async () => {
                  setErr(null);
                  try {
                    await api.post(`/api/customers/${c.id}/promises`, promise);
                    setPromise({ promised_date: '', promised_amount_kobo: '', note: '' });
                    reload();
                  } catch (e) { setErr(e.message); }
                }}>Log promise</button>
              </div>

              <div className="card">
                <h3>Add collection task</h3>
                <div className="form-row">
                  <label className="field">Kind
                    <select value={task.kind} onChange={(e) => setTask({ ...task, kind: e.target.value })}>
                      <option value="follow_up">Follow-up</option><option value="call">Call</option><option value="visit">Visit</option>
                    </select>
                  </label>
                  <label className="field">Owner<input value={task.owner} onChange={(e) => setTask({ ...task, owner: e.target.value })} placeholder={user.name} /></label>
                  <label className="field">Due<input type="date" value={task.due_date} onChange={(e) => setTask({ ...task, due_date: e.target.value })} /></label>
                </div>
                <label className="field">Note<input value={task.note} onChange={(e) => setTask({ ...task, note: e.target.value })} /></label>
                <button className="btn small" style={{ marginTop: 8 }} onClick={async () => {
                  setErr(null);
                  try {
                    await api.post('/api/collections', { customer_id: c.id, ...task });
                    setTask({ kind: 'follow_up', owner: '', due_date: '', note: '' });
                    reload();
                  } catch (e) { setErr(e.message); }
                }}>Add task</button>
              </div>

              <div className="card">
                <h3>Add note</h3>
                <textarea rows={2} style={{ width: '100%' }} value={note} onChange={(e) => setNote(e.target.value)} />
                <button className="btn small" style={{ marginTop: 8 }} onClick={async () => {
                  setErr(null);
                  try {
                    await api.post(`/api/customers/${c.id}/notes`, { body: note });
                    setNote(''); reload();
                  } catch (e) { setErr(e.message); }
                }}>Save note</button>
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}