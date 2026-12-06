import { useState } from 'react';
import { downloadUrl } from '../api.js';
import { useApi, Money, Pill, Empty, ErrorBox } from '../components.jsx';
import { naira, fmtDate } from '../format.js';

export function Reports({ user }) {
  const aging = useApi('/api/reports/aging');
  const trend = useApi('/api/reports/cash-trend');
  const canReview = ['admin', 'finance_reviewer'].includes(user.role);

  const totals = aging.data?.rows?.reduce((acc, r) => {
    acc.current += r.current; acc.overdue = 0; acc.total += r.total_open;
    return acc;
  }, { current: 0, overdue: 0, total: 0 }) || { current: 0, overdue: 0, total: 0 };
  const overdueTotal = aging.data?.rows?.reduce((s, r) => s + r.total_open - r.current, 0) || 0;

  const bounds = aging.data?.buckets || [30, 60, 90];
  const maxBucket = Math.max(1, ...Object.values(aging.data?.rows || []).flatMap((r) => [r.current, ...bounds.map((_, i) => r[`b${i}`]), r.over_90]));
  const prevOf = (i) => (i === 0 ? 1 : bounds[i - 1] + 1);
  const labelOf = (i) => (bounds[i] === bounds[bounds.length - 1] ? `${prevOf(i)}+ days overdue` : `${prevOf(i)}–${bounds[i]} days overdue`);
  const buckets = [
    ['current', 'Current', aging.data?.rows.reduce((s, r) => s + r.current, 0) || 0],
    ...bounds.map((_, i) => [`b${i}`, labelOf(i), aging.data?.rows.reduce((s, r) => s + r[`b${i}`], 0) || 0]),
    ['over_90', `Over ${bounds[bounds.length - 1]}d`, aging.data?.rows.reduce((s, r) => s + r.over_90, 0) || 0],
  ];

  const trendMax = Math.max(1, ...(trend.data?.rows || []).map((r) => r.received_kobo));

  return (
    <>
      <div className="page-head">
        <h1>Reports</h1>
        <span className="sub">As of {fmtDate(aging.data?.as_of)}. Figures reconcile to approved allocations; exports cite source batches.</span>
      </div>
      {aging.error && <ErrorBox message={aging.error} />}

      <div className="split">
        <div className="card">
          <h2>Receivables aging</h2>
          {aging.data && aging.data.rows.length === 0 && <Empty title="No open receivables">Import invoices to build the aging picture.</Empty>}
          {aging.data && aging.data.rows.length > 0 && buckets.map(([key, label, value]) => (
            <div className="bar-row" key={key}>
              <div className="bar-label">{label}</div>
              <div className="bar-track"><div className="bar-fill" style={{ width: `${(value / maxBucket) * 100}%`, background: key === 'current' ? 'var(--blue)' : key === 'over_90' ? 'var(--red)' : 'var(--amber)' }} /></div>
              <div className="bar-value">{naira(value)}</div>
            </div>
          ))}
        </div>

        <div className="card">
          <h2>Cash received (last 30 days)</h2>
          {trend.data && trend.data.rows.length === 0 && <Empty title="No bank credits in this window">Import a bank statement to see collections.</Empty>}
          {trend.data && trend.data.rows.length > 0 && trend.data.rows.map((r) => (
            <div className="bar-row" key={r.txn_date}>
              <div className="bar-label">{fmtDate(r.txn_date).slice(5)}</div>
              <div className="bar-track"><div className="bar-fill" style={{ width: `${(r.received_kobo / trendMax) * 100}%` }} /></div>
              <div className="bar-value">{naira(r.received_kobo)}</div>
            </div>
          ))}
        </div>
      </div>

      <div className="card">
        <h2>Aging by customer</h2>
        {aging.data && aging.data.rows.length > 0 && (
          <div className="scroll-y">
            <table className="grid">
              <thead>
                <tr>
                  <th>Customer</th><th className="num">Current</th>
                  {bounds.map((b, i) => <th className="num" key={i}>{`${prevOf(i)}–${b}`}</th>)}
                  <th className="num">Over {bounds[bounds.length - 1]}</th><th className="num">Total open</th>
                </tr>
              </thead>
              <tbody>
                {aging.data.rows.map((r, i) => (
                  <tr key={i}>
                    <td>{r.customer_name} <span className="small muted">{r.customer_code}</span></td>
                    <td className="num"><Money kobo={r.current} /></td>
                    {bounds.map((_, bi) => <td className="num" key={bi}><Money kobo={r[`b${bi}`]} /></td>)}
                    <td className="num" style={{ color: r.over_90 > 0 ? 'var(--red)' : undefined }}><Money kobo={r.over_90} /></td>
                    <td className="num"><Money kobo={r.total_open} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {canReview && (
          <div style={{ marginTop: 12 }}>
            <a className="btn small secondary" href={downloadUrl("/api/exports/aging.csv")}>Export aging CSV</a>{' '}
            <a className="btn small secondary" href={downloadUrl("/api/exports/allocations.csv")}>Export allocation journal CSV</a>
          </div>
        )}
      </div>
    </>
  );
}