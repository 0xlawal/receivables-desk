import { useState } from 'react';
import { useApi, ErrorBox, OkBox, Pill } from '../components.jsx';
import { api } from '../api.js';
import { naira, nairaInput, toKobo } from '../format.js';

export function Settings({ user }) {
  const isReviewer = ['admin', 'finance_reviewer'].includes(user.role);
  const settings = useApi('/api/settings');
  const branches = useApi('/api/branches');
  const accounts = useApi('/api/bank-accounts');
  const users = useApi('/api/users');
  const [threshold, setThreshold] = useState(null);
  const [branchName, setBranchName] = useState('');
  const [account, setAccount] = useState({ name: '', bank: '', account_masked: '' });
  const [newUser, setNewUser] = useState({ name: '', email: '', password: '', role: 'finance_operator' });
  const [msg, setMsg] = useState(null);
  const [err, setErr] = useState(null);

  const run = async (fn) => {
    setErr(null); setMsg(null);
    try { await fn(); setMsg('Saved.'); } catch (e) { setErr(e.message); }
  };

  return (
    <>
      <div className="page-head">
        <h1>Settings</h1>
        <span className="sub">Organisation setup: branches, bank accounts, staff and approval controls.</span>
      </div>
      <ErrorBox message={err} />
      <OkBox message={msg} />

      <div className="split">
        <div className="card">
          <h2>Branches</h2>
          {(branches.data || []).map((b) => <div key={b.id} style={{ padding: '4px 0' }}>{b.name}</div>)}
          {isReviewer && (
            <div className="form-row" style={{ marginTop: 8 }}>
              <input placeholder="New branch name" value={branchName} onChange={(e) => setBranchName(e.target.value)} />
              <button className="btn small" onClick={() => run(async () => { await api.post('/api/branches', { name: branchName }); setBranchName(''); branches.reload(); })}>Add</button>
            </div>
          )}
        </div>

        <div className="card">
          <h2>Bank accounts</h2>
          <p className="small muted">Name these exactly as they appear in your statement files. This product never asks for bank logins.</p>
          {(accounts.data || []).map((a) => (
            <div key={a.id} style={{ padding: '4px 0' }}>{a.name} {a.bank && <span className="small muted">· {a.bank} {a.account_masked}</span>}</div>
          ))}
          {isReviewer && (
            <div className="form-row" style={{ marginTop: 8 }}>
              <input placeholder="Account name" value={account.name} onChange={(e) => setAccount({ ...account, name: e.target.value })} />
              <input placeholder="Bank" value={account.bank} onChange={(e) => setAccount({ ...account, bank: e.target.value })} />
              <input placeholder="Masked no." value={account.account_masked} onChange={(e) => setAccount({ ...account, account_masked: e.target.value })} />
              <button className="btn small" onClick={() => run(async () => { await api.post('/api/bank-accounts', account); setAccount({ name: '', bank: '', account_masked: '' }); accounts.reload(); })}>Add</button>
            </div>
          )}
        </div>
      </div>

      {isReviewer && (
        <div className="card">
          <h2>Dual-approval control</h2>
          <p className="small muted">Allocations at or above this amount cannot be approved by the same person who prepared them.</p>
          <div className="form-row">
            <label className="field">Threshold (₦)
              <input type="number" step="0.01" defaultValue={settings.data ? nairaInput(settings.data.dual_approval_threshold_kobo) : ''}
                onChange={(e) => setThreshold(e.target.value)} />
            </label>
            <button className="btn small" onClick={() => run(async () => { await api.put('/api/settings', { dual_approval_threshold_kobo: toKobo(threshold) }); settings.reload(); })}>Save</button>
          </div>
        </div>
      )}

      {user.role === 'admin' && (
        <div className="card">
          <h2>Staff</h2>
          <table className="grid">
            <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Active</th></tr></thead>
            <tbody>
              {(users.data || []).map((u) => (
                <tr key={u.id}>
                  <td>{u.name}</td><td>{u.email}</td>
                  <td><Pill tone={u.role === 'admin' ? 'blue' : 'grey'}>{u.role.replace(/_/g, ' ')}</Pill></td>
                  <td>{u.active ? 'yes' : 'no'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="form-row" style={{ marginTop: 10 }}>
            <input placeholder="Name" value={newUser.name} onChange={(e) => setNewUser({ ...newUser, name: e.target.value })} />
            <input placeholder="Email" value={newUser.email} onChange={(e) => setNewUser({ ...newUser, email: e.target.value })} />
            <input placeholder="Temporary password (10+ chars)" type="password" value={newUser.password} onChange={(e) => setNewUser({ ...newUser, password: e.target.value })} />
            <select value={newUser.role} onChange={(e) => setNewUser({ ...newUser, role: e.target.value })}>
              <option value="finance_operator">Finance operator</option>
              <option value="finance_reviewer">Finance reviewer</option>
              <option value="sales_readonly">Sales read-only</option>
              <option value="auditor">Auditor</option>
              <option value="admin">Administrator</option>
            </select>
            <button className="btn small" onClick={() => run(async () => { await api.post('/api/users', newUser); setNewUser({ name: '', email: '', password: '', role: 'finance_operator' }); users.reload(); })}>Invite</button>
          </div>
        </div>
      )}

      {user.role === 'admin' && (
        <div className="card">
          <h2>Data handling</h2>
          <p className="small muted">
            Request to export or delete this organisation's data is handled per docs/DATA-HANDLING.md.
            Scheduling deletion marks the organisation for purge; an administrator confirms within 30 days.
          </p>
          <button className="btn small danger" onClick={() => {
            if (window.confirm('Schedule deletion of this organisation\'s data? This cannot be done from the interface once confirmed.')) {
              run(async () => { await api.post('/api/admin/schedule-deletion', {}); });
            }
          }}>Schedule data deletion</button>
        </div>
      )}
    </>
  );
}