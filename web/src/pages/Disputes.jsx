import { useState } from 'react';
import { useApi, Money, Pill, Empty, ErrorBox } from '../components.jsx';
import { api } from '../api.js';
import { naira, nairaInput, fmtDate, daysLate } from '../format.js';

const REASONS = [
  ['short_delivery', 'Short delivery'],
  ['price_promo', 'Price / promotion difference'],
  ['returns', 'Returns'],
  ['missing_po', 'Missing purchase-order reference'],
  ['pending_credit_note', 'Pending credit note'],
  ['invoice_discrepancy', 'Invoice discrepancy'],
  ['wrong_payer', 'Wrong payer'],
  ['other', 'Other'],
];

export function Disputes({ user }) {
  const [status, setStatus] = useState('open');
  const { data, loading, error, reload } = useApi(`/api/disputes?status=${status}`);
  const customers = useApi('/api/customers');
  const [form, setForm] = useState({ customer_id: '', amount: '', reason_code: 'short_delivery', description: '', owner: '', due_date: '', evidence_ref: '' });
  const [err, setErr] = useState(null);
  const canWrite = !['sales_readonly', 'auditor'].includes(user.role);

  const add = async () => {
    setErr(null);
    try {
      await api.post('/api/disputes', form);
      setForm({ customer_id: '', amount: '', reason_code: 'short_delivery', description: '', owner: '', due_date: '', evidence_ref: '' });
      reload();
    } catch (e) { setErr(e.message); }
  };

  const setStatusFor = async (id, s) => {
    setErr(null);
    try { await api.patch(`/api/disputes/${id}`, { status: s }); reload(); } catch (e) { setErr(e.message); }
  };

  return (
    <>
      <div className="page-head">
        <h1>Disputes and deductions</h1>
        <span className="sub">Every issue has an owner, a reason, an amount and a review date. Status changes are recorded.</span>
      </div>
      <ErrorBox message={err} />

      {canWrite && (
        <div className="card">
          <h2>New dispute</h2>
          <div className="form-row">
            <label className="field">Customer
              <select value={form.customer_id} onChange={(e) => setForm({ ...form, customer_id: e.target.value })}>
                <option value="">Choose…</option>
                {(customers.data || []).map((c) => <option key={c.id} value={c.id}>{c.name} ({c.code})</option>)}
              </select>
            </label>
            <label className="field">Disputed amount (₦)<input type="number" step="0.01" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></label>
            <label className="field">Reason
              <select value={form.reason_code} onChange={(e) => setForm({ ...form, reason_code: e.target.value })}>
                {REASONS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            </label>
            <label className="field">Owner<input value={form.owner} onChange={(e) => setForm({ ...form, owner: e.target.value })} placeholder={user.name} /></label>
            <label className="field">Review by<input type="date" value={form.due_date} onChange={(e) => setForm({ ...form, due_date: e.target.value })} /></label>
          </div>
          <div className="form-row" style={{ marginTop: 8 }}>
            <label className="field" style={{ flex: 1 }}>Description<input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
            <label className="field">Evidence reference (delivery note, email, waybill)<input value={form.evidence_ref} onChange={(e) => setForm({ ...form, evidence_ref: e.target.value })} /></label>
            <button className="btn" onClick={add} disabled={!form.customer_id}>Record dispute</button>
          </div>
        </div>
      )}

      <div className="card">
        <div className="form-row" style={{ marginBottom: 10 }}>
          {['open', 'resolved', ''].map((s) => (
            <button key={s} className={`btn small ${status === s ? '' : 'secondary'}`} onClick={() => { setStatus(s); reload(); }}>
              {s === '' ? 'All' : s}
            </button>
          ))}
        </div>
        {loading && <p className="muted">Loading…</p>}
        {error && <ErrorBox message={error} />}
        {data && data.length === 0 && <Empty title="No disputes here">Recorded disputes with reason, owner and evidence reference appear in this queue.</Empty>}
        {data && data.length > 0 && (
          <table className="grid">
            <thead><tr><th>Customer</th><th>Invoice</th><th className="num">Amount</th><th>Reason</th><th>Owner</th><th>Review by</th><th>Status</th><th /></tr></thead>
            <tbody>
              {data.map((d) => {
                const late = d.due_date ? daysLate(d.due_date) : 0;
                return (
                  <tr key={d.id}>
                    <td><a href={`/customers/${d.customer_id}`}>{d.customer_name}</a></td>
                    <td>{d.invoice_no || '—'}</td>
                    <td className="num"><Money kobo={d.amount_kobo} /></td>
                    <td>
                      {REASONS.find(([k]) => k === d.reason_code)?.[1] || d.reason_code}
                      {d.evidence_ref && <div className="small muted">{d.evidence_ref}</div>}
                    </td>
                    <td>{d.owner || '—'}</td>
                    <td>{fmtDate(d.due_date)}{late > 0 && d.status === 'open' && <> <Pill tone="red">{late}d</Pill></>}</td>
                    <td><Pill tone={d.status === 'open' ? 'amber' : d.status === 'escalated' ? 'red' : 'green'}>{d.status}</Pill></td>
                    <td className="num">
                      {canWrite && d.status === 'open' && (
                        <>
                          <button className="btn small secondary" onClick={() => setStatusFor(d.id, 'resolved')}>Resolve</button>{' '}
                          <button className="btn small secondary" onClick={() => setStatusFor(d.id, 'escalated')}>Escalate</button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}