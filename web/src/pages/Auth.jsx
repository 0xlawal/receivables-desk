import { useState } from 'react';
import { api } from '../api.js';
import { ErrorBox } from '../components.jsx';

export function Login({ onDone }) {
  const [mode, setMode] = useState('login');
  const [form, setForm] = useState({ org_name: '', name: '', email: '', password: '' });
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const url = mode === 'login' ? '/api/auth/login' : '/api/auth/signup';
      const body = mode === 'login'
        ? { email: form.email, password: form.password }
        : form;
      const res = await api.post(url, body);
      onDone(res.user);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-wrap">
      <div className="card auth-card">
        <h1>{mode === 'login' ? 'Sign in' : 'Create your workspace'}</h1>
        <p className="small muted">
          Trade receivables operations: match bank transfers to invoices, track unapplied cash,
          own disputes and collections. Naira first. No bank logins — you import statements.
        </p>
        <ErrorBox message={error} />
        <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {mode === 'signup' && (
            <>
              <label className="field">Organisation name
                <input value={form.org_name} onChange={(e) => setForm({ ...form, org_name: e.target.value })} required />
              </label>
              <label className="field">Your name (becomes administrator)
                <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
              </label>
            </>
          )}
          <label className="field">Email
            <input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required />
          </label>
          <label className="field">Password {mode === 'signup' && <span className="muted small">(at least 10 characters)</span>}
            <input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required minLength={mode === 'signup' ? 10 : undefined} />
          </label>
          <button className="btn" disabled={busy}>
            {busy ? 'Working…' : mode === 'login' ? 'Sign in' : 'Create workspace'}
          </button>
        </form>
        <p className="small" style={{ marginTop: 14 }}>
          {mode === 'login' ? (
            <>First time here? <a href="#" onClick={(e) => { e.preventDefault(); setMode('signup'); }}>Create a workspace</a></>
          ) : (
            <>Already have a workspace? <a href="#" onClick={(e) => { e.preventDefault(); setMode('login'); }}>Sign in</a></>
          )}
        </p>
      </div>
    </div>
  );
}