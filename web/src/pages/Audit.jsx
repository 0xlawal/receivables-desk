import { useApi, ErrorBox } from '../components.jsx';

export function Audit() {
  const { data, loading, error } = useApi('/api/audit?limit=300');
  if (loading) return <p className="muted">Loading…</p>;
  if (error) return <ErrorBox message={error} />;
  return (
    <>
      <div className="page-head">
        <h1>Audit log</h1>
        <span className="sub">Append-only record of imports, matching, approvals, reversals, exports and access changes.</span>
      </div>
      <div className="card">
        <div className="scroll-y">
          <table className="grid">
            <thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Entity</th><th>Detail</th></tr></thead>
            <tbody>
              {(data || []).map((a) => (
                <tr key={a.id}>
                  <td className="small muted">{a.created_at}</td>
                  <td>{a.actor_name || 'system'}</td>
                  <td><strong>{a.action}</strong></td>
                  <td className="small">{a.entity_type}{a.entity_id ? ` #${a.entity_id}` : ''}</td>
                  <td className="small muted" style={{ maxWidth: 420, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.meta}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}