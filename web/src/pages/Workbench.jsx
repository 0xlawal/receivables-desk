import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useApi, Money, Pill, Empty, ErrorBox, OkBox } from '../components.jsx';
import { api } from '../api.js';
import { naira, nairaInput, toKobo, fmtDate, daysLate } from '../format.js';

const STATE_TABS = [
  { key: 'unapplied', label: 'Unapplied' },
  { key: 'allocated', label: 'Fully allocated' },
  { key: 'all', label: 'All credits' },
];

export function Workbench({ user }) {
  const [params, setParams] = useSearchParams();
  const [state, setState] = useState(params.get('state') || 'unapplied');
  const [selectedId, setSelectedId] = useState(params.get('credit') ? Number(params.get('credit')) : null);

  const credits = useApi(`/api/workbench/credits?state=${state}`);
  const creditApi = useApi(selectedId ? `/api/workbench/credits/${selectedId}/candidates` : null);
  const credit = selectedId ? creditApi : { data: null, loading: false, error: null, reload: () => {} };

  const [rows, setRows] = useState([]); // {invoice_id, invoice_no, customer_name, open_kobo, amount, note}
  const [msg, setMsg] = useState(null);
  const [err, setErr] = useState(null);

  useEffect(() => {
    const c = params.get('credit');
    if (c && !selectedId) setSelectedId(Number(c));
  }, [params]);

  useEffect(() => { setRows([]); setMsg(null); setErr(null); }, [selectedId]);

  const pick = (cand) => {
    setRows((rs) => {
      if (cand.type === 'subset') {
        // subset rows replace any rows on the same invoices
        const others = rs.filter((r) => !cand.invoice_ids.includes(r.invoice_id));
        return [
          ...others,
          ...cand.invoices.map((inv) => ({
            invoice_id: inv.invoice_id, invoice_no: inv.invoice_no, customer_name: cand.customer_name,
            open_kobo: inv.open_kobo, amount: nairaInput(inv.open_kobo), note: '',
          })),
        ];
      }
      // single-invoice pick replaces any existing row for the same invoice
      const others = rs.filter((r) => r.invoice_id !== cand.invoice_id);
      return [...others, {
        invoice_id: cand.invoice_id, invoice_no: cand.invoice_no, customer_name: cand.customer_name,
        open_kobo: cand.open_kobo, amount: nairaInput(cand.suggested_amount_kobo), note: '',
      }];
    });
  };

  const submit = async () => {
    setErr(null); setMsg(null);
    try {
      await api.post(`/api/workbench/credits/${selectedId}/allocate`, {
        items: rows.map((r) => ({ invoice_id: r.invoice_id, amount_kobo: toKobo(r.amount), note: r.note })),
      });
      setMsg('Suggestions created. A reviewer must approve them before balances change.');
      setRows([]);
      credit.reload();
      credits.reload();
    } catch (e) { setErr(e.message); }
  };

  const act = async (id, action) => {
    setErr(null); setMsg(null);
    try {
      let note = '';
      if (action === 'reject' || action === 'reverse') {
        note = window.prompt(action === 'reject' ? 'Why is this suggestion rejected?' : 'Why is this allocation reversed?') || '';
        if (!note) { setErr('A reason is required.'); return; }
      }
      await api.post(`/api/allocations/${id}/${action}`, { note });
      setMsg(action === 'approve' ? 'Allocation approved. Invoice balances updated.' : 'Done.');
      credit.reload();
      credits.reload();
    } catch (e) { setErr(e.message); }
  };

  const selected = credits.data?.find((t) => t.id === selectedId);
  const remaining = credit.data?.txn ? credit.data.txn.amount_kobo - (credit.data.txn.applied_kobo || 0) : null;
  const canWrite = !['sales_readonly', 'auditor'].includes(user.role);

  return (
    <>
      <div className="page-head">
        <h1>Bank allocation workbench</h1>
        <span className="sub">Match incoming bank credits to invoices. Suggestions never post — a reviewer approves.</span>
      </div>
      <ErrorBox message={err} />
      <OkBox message={msg} />

      <div className="split">
        <div className="card">
          <div className="form-row" style={{ marginBottom: 10 }}>
            {STATE_TABS.map((t) => (
              <button key={t.key} className={`btn small ${state === t.key ? '' : 'secondary'}`}
                onClick={() => { setState(t.key); credits.reload(); }}>
                {t.label}
              </button>
            ))}
          </div>
          {credits.loading && <p className="muted">Loading credits…</p>}
          {credits.error && <ErrorBox message={credits.error} />}
          {credits.data && credits.data.length === 0 && (
            <Empty title="No bank credits here">
              Import a bank statement in the <a href="/imports">Import centre</a> to populate this queue.
            </Empty>
          )}
          {credits.data && credits.data.length > 0 && (
            <div className="scroll-y">
              <table className="grid">
                <thead>
                  <tr><th>Date</th><th>Payer / reference</th><th className="num">Credit</th><th className="num">Remaining</th><th>Status</th></tr>
                </thead>
                <tbody>
                  {credits.data.map((t) => (
                    <tr key={t.id} className={`clickable ${t.id === selectedId ? 'active' : ''}`}
                      style={t.id === selectedId ? { background: 'var(--row-active)' } : undefined}
                      onClick={() => { setSelectedId(t.id); setParams({ credit: String(t.id) }); }}>
                      <td>{fmtDate(t.txn_date)}</td>
                      <td>
                        <div>{t.payer_name || <span className="muted">no payer name</span>}</div>
                        <div className="small muted">{t.reference || t.narration}</div>
                      </td>
                      <td className="num"><Money kobo={t.amount_kobo} /></td>
                      <td className="num"><Money kobo={t.remaining_kobo} /></td>
                      <td>
                        {t.remaining_kobo === 0 ? <Pill tone="green">allocated</Pill>
                          : t.suggested_count > 0 ? <Pill tone="blue">{t.suggested_count} pending</Pill>
                          : <Pill tone="amber">unapplied</Pill>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div>
          {!selectedId && (
            <div className="card"><Empty title="Select a bank credit">Pick a credit from the list to see invoice suggestions and allocation controls.</Empty></div>
          )}
          {selectedId && credit.loading && <div className="card"><p className="muted">Loading candidates…</p></div>}
          {selectedId && credit.error && <ErrorBox message={credit.error} />}
          {selectedId && credit.data && (
            <>
              <div className="card">
                <h2>Selected credit</h2>
                <div><strong>{credit.data.txn.payer_name || 'Unknown payer'}</strong></div>
                <div className="small muted">{credit.data.txn.reference || credit.data.txn.narration} · {credit.data.txn.account_name} · received {fmtDate(credit.data.txn.txn_date)}</div>
                <div style={{ marginTop: 8 }}>
                  Credit <Money kobo={credit.data.txn.amount_kobo} /> · unallocated <Money kobo={credit.data.txn.remaining_kobo} />
                </div>
              </div>

              <div className="card">
                <h2>Suggested matches</h2>
                {credit.data.candidates.length === 0 && (
                  <Empty title="No automatic suggestions">
                    No invoice reference, payer match or exact amount combination was found.
                    Check the customer's payer aliases in the customer master, or allocate manually below.
                  </Empty>
                )}
                {credit.data.candidates.map((c, i) => (
                  <div key={i} style={{ borderBottom: '1px solid var(--cell-line)', padding: '8px 0' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <div>
                        <strong>{c.type === 'subset'
                          ? `${c.invoices.length} invoice${c.invoices.length > 1 ? 's' : ''} of ${c.customer_name}`
                          : `${c.invoice_no} · ${c.customer_name}`}</strong>
                        {c.type !== 'subset' && (
                          <div className="small muted">open {naira(c.open_kobo)} · due {fmtDate(c.due_date)}{c.days_overdue > 0 ? ` · ${c.days_overdue} days overdue` : ''}</div>
                        )}
                        <ul className="reasons">{c.reasons.map((r, j) => <li key={j}>{r}</li>)}</ul>
                      </div>
                      {canWrite && <button className="btn small secondary" onClick={() => pick(c)}>Add</button>}
                    </div>
                  </div>
                ))}
                {credit.data.closest_names?.length > 0 && (
                  <div className="small muted" style={{ marginTop: 8 }}>
                    Closest customer names to the payer: {credit.data.closest_names.map((n) => `${n.customer_name} (${n.similarity}%)`).join(', ')}.
                    If this is your customer, add a payer alias to their record so future credits match.
                  </div>
                )}
              </div>

              <div className="card">
                <h2>Allocation</h2>
                {rows.length === 0 && <p className="muted small">Use "Add" on a suggestion, or add an invoice manually.</p>}
                {rows.map((r, i) => (
                  <div key={r.invoice_id} className="form-row" style={{ marginBottom: 8, alignItems: 'center' }}>
                    <div style={{ flex: 1 }}>
                      <div>{r.invoice_no} · {r.customer_name}</div>
                      <div className="small muted">open {naira(r.open_kobo)}</div>
                    </div>
                    <input type="number" step="0.01" min="0.01" style={{ width: 130 }} defaultValue={nairaInput(r.amount)}
                      onChange={(e) => setRows((rs) => rs.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} />
                    <button className="btn small secondary" onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}>Remove</button>
                  </div>
                ))}
                <div className="form-row" style={{ marginTop: 10 }}>
                  {canWrite && (
                    <>
                      <button className="btn" onClick={submit} disabled={rows.length === 0}>Create suggestions</button>
                      <ManualAdd selectedId={selectedId} onAdd={(r) => setRows((rs) => [...rs, r])} />
                    </>
                  )}
                </div>
              </div>

              {credit.data.pending_allocations.length > 0 && (
                <div className="card">
                  <h2>Pending review ({credit.data.pending_allocations.length})</h2>
                  {credit.data.pending_allocations.map((a) => (
                    <div key={a.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, borderBottom: '1px solid #f0ece4', padding: '8px 0' }}>
                      <div>
                        <div>{a.invoice_no} · {a.customer_name}</div>
                        <div className="small muted">prepared by {a.prepared_by_name || '—'}</div>
                      </div>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <Money kobo={a.amount_kobo} />
                        {canWrite && <button className="btn small secondary" onClick={() => act(a.id, 'reject')}>Reject</button>}
                        {canWrite && (
                          <button className="btn small" onClick={() => act(a.id, 'approve')}>Approve</button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <AllocationHistory txnId={selectedId} user={user} onChanged={() => { credit.reload(); credits.reload(); }} />
            </>
          )}
        </div>
      </div>
    </>
  );
}

function ManualAdd({ selectedId, onAdd }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [results, setResults] = useState([]);
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(async () => {
      const all = await api.get('/api/customers');
      // fetch open invoices per customer is heavy; use reports aging rows as index then customers/:id
      setResults(all.slice(0, 200));
    }, 0);
    return () => clearTimeout(t);
  }, [open, search]);
  const [custId, setCustId] = useState('');
  const [inv, setInv] = useState(null);
  const [amount, setAmount] = useState('');

  const loadInvoices = async (id) => {
    setCustId(id);
    const d = await api.get(`/api/customers/${id}`);
    const open = d.invoices;
    setInv(open.length ? { invoice_id: open[0].id, list: open } : []);
  };

  if (!open) {
    return <button className="btn secondary" onClick={() => setOpen(true)}>Add invoice manually</button>;
  }
  return (
    <div className="card" style={{ width: '100%' }}>
      <h3>Manual allocation</h3>
      <label className="field">Customer
        <select value={custId} onChange={(e) => loadInvoices(e.target.value)}>
          <option value="">Choose…</option>
          {results.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.code})</option>)}
        </select>
      </label>
      {Array.isArray(inv) && inv.list && (
        <>
          <label className="field">Invoice
            <select value={inv.invoice_id} onChange={(e) => setInv({ ...inv, invoice_id: Number(e.target.value) })}>
              {inv.list.map((i) => <option key={i.id} value={i.id}>{i.invoice_no} — open {naira(i.open_kobo)}</option>)}
            </select>
          </label>
          <label className="field">Amount (₦)
            <input type="number" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <button className="btn small" onClick={() => {
            const chosen = inv.list.find((i) => i.id === inv.invoice_id);
            if (chosen) onAdd({ invoice_id: chosen.id, invoice_no: chosen.invoice_no, customer_name: chosen.customer_name, open_kobo: chosen.open_kobo, amount: amount || nairaInput(chosen.open_kobo), note: 'manual' });
            setOpen(false);
          }}>Add</button>
        </>
      )}
      <button className="btn small secondary" onClick={() => setOpen(false)}>Close</button>
    </div>
  );
}

function AllocationHistory({ txnId, user, onChanged }) {
  const hist = useApi('/api/allocations');
  const [err, setErr] = useState(null);
  const rows = (hist.data || []).filter((a) => a.bank_txn_id === Number(txnId));
  const canReview = ['admin', 'finance_reviewer'].includes(user.role);
  if (!rows.length) return null;
  return (
    <div className="card">
      <h2>Allocation history for this credit</h2>
      <table className="grid">
        <thead><tr><th>Invoice</th><th className="num">Amount</th><th>Status</th><th>Prepared</th><th>Approved</th><th /></tr></thead>
        <tbody>
          {rows.map((a) => (
            <tr key={a.id}>
              <td>{a.invoice_no}</td>
              <td className="num"><Money kobo={a.amount_kobo} /></td>
              <td>
                {a.status === 'approved' && <Pill tone="green">approved</Pill>}
                {a.status === 'suggested' && <Pill tone="blue">suggested</Pill>}
                {a.status === 'rejected' && <Pill tone="grey">rejected</Pill>}
                {a.status === 'reversed' && <Pill tone="red">reversed</Pill>}
              </td>
              <td className="small">{a.prepared_by_name}</td>
              <td className="small">{a.approved_by_name || '—'}</td>
              <td className="num">
                {a.status === 'suggested' && (
                  <>
                    {canReview && <button className="btn small secondary" onClick={async () => { try { await api.post(`/api/allocations/${a.id}/reject`, { note: window.prompt('Reason?') || '' }); hist.reload(); onChanged(); } catch (e) { setErr(e.message); } }}>Reject</button>}
                  </>
                )}
                {a.status === 'approved' && canReview && (
                  <button className="btn small danger" onClick={async () => { try { await api.post(`/api/allocations/${a.id}/reverse`, { note: window.prompt('Reversal reason?') || '' }); hist.reload(); onChanged(); } catch (e) { setErr(e.message); } }}>Reverse</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {err && <ErrorBox message={err} />}
    </div>
  );
}