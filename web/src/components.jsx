import { useEffect, useRef, useState, useCallback } from 'react';
import { NavLink, Link, useNavigate } from 'react-router-dom';
import { api } from './api.js';
import { naira } from './format.js';

export function useApi(url, deps = []) {
  const [state, setState] = useState({ data: null, loading: true, error: null });
  const alive = useRef(true);
  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true }));
    try {
      const data = await api.get(url);
      if (alive.current) setState({ data, loading: false, error: null });
    } catch (e) {
      if (alive.current) setState({ data: null, loading: false, error: e.message });
    }
  }, [url, ...deps]);
  useEffect(() => {
    alive.current = true;
    load();
    return () => { alive.current = false; };
  }, [load]);
  return { ...state, reload: load };
}

export function Empty({ title, children }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {children}
    </div>
  );
}

export function ErrorBox({ message }) {
  if (!message) return null;
  return <div className="error-box">{message}</div>;
}

export function OkBox({ message }) {
  if (!message) return null;
  return <div className="ok-box">{message}</div>;
}

export function Pill({ tone, children }) {
  return <span className={`pill ${tone}`}>{children}</span>;
}

export function Money({ kobo, className = 'num' }) {
  return <span className={`money ${className}`}>{naira(kobo)}</span>;
}

const NAV = [
  { to: '/', label: 'Home', end: true },
  { to: '/workbench', label: 'Allocation workbench' },
  { to: '/customers', label: 'Customers' },
  { to: '/collections', label: 'Collections' },
  { to: '/disputes', label: 'Disputes' },
  { to: '/imports', label: 'Import centre' },
  { to: '/reports', label: 'Reports' },
  { to: '/audit', label: 'Audit log' },
  { to: '/settings', label: 'Settings' },
];

const READ_ONLY = new Set(['sales_readonly', 'auditor']);

export function Shell({ user, org, children }) {
  const navigate = useNavigate();
  const logout = async () => {
    await api.post('/api/auth/logout', {}).catch(() => {});
    navigate('/login');
  };
  return (
    <div className="app">
      <aside className="rail">
        <div className="brand">
          Receivables Desk
          <small>{org?.name || ''}</small>
        </div>
        <nav>
          {NAV.map((n) => (
            <NavLink key={n.to} to={n.to} end={n.end}
              className={({ isActive }) => (isActive ? 'active' : '')}>
              {n.label}
            </NavLink>
          ))}
        </nav>
        <div className="rail-foot">
          <div className="who">{user.name}</div>
          <div>{user.role.replace(/_/g, ' ')}</div>
          <button onClick={logout}>Sign out</button>
        </div>
      </aside>
      <main className="main">
        {READ_ONLY.has(user.role) && (
          <div className="card small muted">
            You have read-only access. Allocation, approval and task actions are disabled for your role.
          </div>
        )}
        {children}
      </main>
    </div>
  );
}