import { Link } from 'react-router-dom';
import { useApi, Money, Pill, Empty, ErrorBox } from '../components.jsx';
import { naira, fmtDate } from '../format.js';

export function Home() {
  const { data, loading, error, reload } = useApi('/api/home');

  if (loading) return <p className="muted">Loading…</p>;
  if (error) return <ErrorBox message={error} />;
  const t = data.totals;

  const hasAnyData = data.last_import || t.open_invoice_count > 0;

  return (
    <>
      <div className="page-head">
        <h1>Finance home</h1>
        <span className="sub">
          As of {fmtDate(data.as_of)}
          {data.last_import?.committed_at && <> · last bank/ledger import: {data.last_import.filename} ({data.last_import.committed_at})</>}
        </span>
      </div>

      {!hasAnyData && (
        <Empty title="Nothing imported yet">
          Start by importing your customer master, then open invoices, then a bank statement.
          <div style={{ marginTop: 10 }}>
            <Link className="btn" to="/imports">Go to Import centre</Link>
          </div>
        </Empty>
      )}

      <div className="kpis">
        <div className="kpi">
          <div className="label">Open receivables</div>
          <div className="value"><Money kobo={t.open_kobo} className="" /></div>
          <div className="hint">{t.open_invoice_count} open invoice(s)</div>
        </div>
        <div className="kpi">
          <a href="/reports">
            <div className="label">Overdue balance</div>
            <div className="value" style={{ color: t.overdue_kobo > 0 ? 'var(--red)' : undefined }}>
              <Money kobo={t.overdue_kobo} className="" />
            </div>
            <div className="hint">past due date</div>
          </a>
        </div>
        <div className="kpi">
          <a href="/workbench">
            <div className="label">Unapplied cash</div>
            <div className="value"><Money kobo={t.unapplied_kobo} className="" /></div>
            <div className="hint">{t.unapplied_count} credit(s) not yet matched to invoices</div>
          </a>
        </div>
        <div className="kpi">
          <a href="/collections">
            <div className="label">Collection tasks due</div>
            <div className="value">{data.counts.tasks_due}</div>
            <div className="hint">open tasks due today or earlier</div>
          </a>
        </div>
      </div>

      <div className="card">
        <h2>Needs attention</h2>
        {data.attention.length === 0 ? (
          <Empty title="Nothing needs attention right now">
            Unapplied credits over one day old, pending approvals, overdue tasks and stale disputes appear here.
          </Empty>
        ) : (
          <table className="grid">
            <thead>
              <tr><th>Item</th><th>Detail</th><th>Type</th><th>Action</th></tr>
            </thead>
            <tbody>
              {data.attention.map((a, i) => (
                <tr key={i} className="clickable" onClick={() => (window.location.href = a.href)}>
                  <td>{a.label}</td>
                  <td className="muted small">{a.detail}</td>
                  <td>
                    {a.kind === 'unapplied_cash' && <Pill tone="amber">unapplied cash</Pill>}
                    {a.kind === 'pending_approval' && <Pill tone="blue">awaiting review</Pill>}
                    {a.kind === 'task_overdue' && <Pill tone="red">task overdue</Pill>}
                    {a.kind === 'dispute_overdue' && <Pill tone="red">dispute overdue</Pill>}
                  </td>
                  <td className="num small"><a href={a.href}>Open</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card small muted">
        Counts: {data.counts.pending_approvals} suggested allocation(s) awaiting review ·
        {' '}{data.counts.open_disputes} open dispute(s) worth {naira(data.counts.dispute_value_kobo)}.
        {' '}Every figure links through to its supporting records.
      </div>
    </>
  );
}