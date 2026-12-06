import { useState } from 'react';
import { downloadUrl } from '../api.js';
import { useApi, Pill, Empty, ErrorBox } from '../components.jsx';
import { api } from '../api.js';
import { fmtDate } from '../format.js';

const KINDS = [
  ['customers', 'Customer master', 'Start here: codes, names, payer aliases, terms.'],
  ['invoices', 'Open invoices', 'From your accounting/ERP export.'],
  ['bank', 'Bank statement', 'CSV/XLSX of credits for one account. No bank logins — ever.'],
  ['credit_notes', 'Credit notes', 'Notes already issued against invoices.'],
];

export function Imports({ user }) {
  const history = useApi('/api/imports');
  const [kind, setKind] = useState('customers');
  const [preview, setPreview] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const canWrite = !['sales_readonly', 'auditor'].includes(user.role);

  const upload = async (file) => {
    setErr(null); setBusy(true);
    try {
      const fd = new FormData();
      fd.set('file', file);
      fd.set('kind', kind);
      const res = await api.post('/api/imports/preview', fd);
      setPreview(res);
    } catch (e) { setErr(e.message); }
    finally { setBusy(false); }
  };

  const remap = async (mapping) => {
    setErr(null);
    try {
      const res = await api.post(`/api/imports/${preview.batch.id}/remap`, { mapping });
      setPreview({ ...preview, mapping, counts: res.counts, sample: res.sample, rejected_all: res.rejected_all });
    } catch (e) { setErr(e.message); }
  };

  const commit = async () => {
    setErr(null); setBusy(true);
    try {
      await api.post(`/api/imports/${preview.batch.id}/commit`, {});
      setPreview(null);
      history.reload();
    } catch (e) { setErr(e.message); }
    finally { setBusy(false); }
  };

  const voidBatch = async (id) => {
    if (!window.confirm('Undo this import? Source rows and unapproved suggestions from the batch are voided. Approved allocations block this.')) return;
    setErr(null);
    try { await api.post(`/api/imports/${id}/void`, {}); history.reload(); } catch (e) { setErr(e.message); }
  };

  return (
    <>
      <div className="page-head">
        <h1>Import centre</h1>
        <span className="sub">CSV or XLSX. Files are fingerprinted: importing the same file twice is rejected.</span>
      </div>
      <ErrorBox message={err} />

      {canWrite && (
        <div className="card">
          <h2>Upload</h2>
          <div className="form-row">
            <label className="field">Import type
              <select value={kind} onChange={(e) => setKind(e.target.value)}>
                {KINDS.map(([k, label, hint]) => <option key={k} value={k}>{label} — {hint}</option>)}
              </select>
            </label>
            <label className="field">File
              <input type="file" accept=".csv,.xlsx,.xls" onChange={(e) => e.target.files[0] && upload(e.target.files[0])} />
            </label>
          </div>
          <p className="small muted">Column names are mapped automatically; adjust the mapping below before committing. Nothing is posted until you commit.</p>
        </div>
      )}

      {preview && (
        <div className="card">
          <h2>Preview — {preview.batch.filename} (batch #{preview.batch.id})</h2>
          <div className="small" style={{ marginBottom: 8 }}>
            Rows: {preview.counts.total} · accepted: <strong>{preview.counts.accepted}</strong> · rejected: <strong style={{ color: preview.counts.rejected ? 'var(--red)' : undefined }}>{preview.counts.rejected}</strong>
          </div>

          <h3>Column mapping</h3>
          <div className="form-row">
            {Object.entries(preview.mapping).map(([field, header]) => (
              <label className="field" key={field}>
                {field}
                <select value={header} onChange={(e) => remap({ ...preview.mapping, [field]: e.target.value })}>
                  <option value="">(not mapped)</option>
                  {preview.headers.map((h) => <option key={h} value={h}>{h}</option>)}
                </select>
              </label>
            ))}
          </div>

          {preview.sample && preview.sample.length > 0 && (
            <>
              <h3 style={{ marginTop: 12 }}>Sample rows</h3>
              <div className="scroll-y" style={{ maxHeight: 240 }}>
                <table className="grid">
                  <thead><tr><th>Line</th><th>Status</th><th>Detail</th></tr></thead>
                  <tbody>
                    {preview.sample.map((r, i) => (
                      <tr key={i}>
                        <td>{r.line}</td>
                        <td>{r.status === 'ok' ? <Pill tone="green">ok</Pill> : <Pill tone="red">rejected</Pill>}</td>
                        <td className="small">{r.status === 'ok' ? JSON.stringify(r.data) : r.error}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {preview.rejected_all && preview.rejected_all.length > 0 && (
            <>
              <h3 style={{ marginTop: 12 }}>Rejected rows ({preview.rejected_all.length})</h3>
              <ul className="small" style={{ color: 'var(--red)' }}>
                {preview.rejected_all.slice(0, 20).map((r, i) => <li key={i}>Line {r.line}: {r.error}</li>)}
              </ul>
              <a className="btn small secondary" href={downloadUrl(`/api/imports/${preview.batch.id}/errors.csv`)}>Download full error report</a>
            </>
          )}

          <div style={{ marginTop: 12 }}>
            <button className="btn" onClick={commit} disabled={busy || preview.counts.accepted === 0}>Commit import</button>{' '}
            <button className="btn secondary" onClick={() => setPreview(null)}>Discard</button>
          </div>
        </div>
      )}

      <div className="card">
        <h2>Import history</h2>
        {history.loading && <p className="muted">Loading…</p>}
        {history.data && history.data.length === 0 && <Empty title="No imports yet" />}
        {history.data && history.data.length > 0 && (
          <table className="grid">
            <thead><tr><th>#</th><th>File</th><th>Kind</th><th>Status</th><th className="num">Accepted</th><th className="num">Rejected</th><th>Uploaded</th><th /></tr></thead>
            <tbody>
              {history.data.map((b) => (
                <tr key={b.id}>
                  <td>{b.id}</td>
                  <td>{b.filename}<div className="small muted">{b.sha256.slice(0, 12)}…</div></td>
                  <td>{b.kind}</td>
                  <td>
                    <Pill tone={b.status === 'committed' ? 'green' : b.status === 'voided' ? 'grey' : 'amber'}>{b.status}</Pill>
                  </td>
                  <td className="num">{b.rows_accepted}</td>
                  <td className="num" style={{ color: b.rows_rejected ? 'var(--red)' : undefined }}>{b.rows_rejected}</td>
                  <td className="small">{b.uploaded_by_name} · {b.committed_at || b.created_at}</td>
                  <td className="num">
                    {b.status === 'committed' && ['admin', 'finance_reviewer'].includes(user.role) && (
                      <button className="btn small secondary" onClick={() => voidBatch(b.id)}>Undo</button>
                    )}
                    {b.status === 'committed' && (
                      <a className="btn small secondary" style={{ marginLeft: 6 }} href={downloadUrl(`/api/imports/${b.id}/errors.csv`)}>Errors</a>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}