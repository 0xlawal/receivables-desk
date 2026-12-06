import { useState, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import './styles.css';
import { api } from './api.js';

// Apply saved theme before first paint to avoid a flash of the wrong theme.
(() => {
  const saved = localStorage.getItem('rd-theme');
  const theme = saved === 'dark' || saved === 'light'
    ? saved
    : (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme', theme);
})();
import { Shell } from './components.jsx';
import { Login } from './pages/Auth.jsx';
import { Home } from './pages/Home.jsx';
import { Workbench } from './pages/Workbench.jsx';
import { Customers, CustomerDetail } from './pages/Customers.jsx';
import { Collections } from './pages/Collections.jsx';
import { Disputes } from './pages/Disputes.jsx';
import { Imports } from './pages/Imports.jsx';
import { Reports } from './pages/Reports.jsx';
import { Audit } from './pages/Audit.jsx';
import { Settings } from './pages/Settings.jsx';

function App() {
  const [session, setSession] = useState({ status: 'loading' });

  useEffect(() => {
    api.get('/api/auth/me')
      .then((res) => setSession({ status: 'ok', user: res.user, org: res.org }))
      .catch(() => setSession({ status: 'anon' }));
  }, []);

  if (session.status === 'loading') return <div className="auth-wrap"><p className="muted">Loading…</p></div>;
  if (session.status === 'anon') {
    return <Login onDone={() => api.get('/api/auth/me').then((res) => setSession({ status: 'ok', user: res.user, org: res.org }))} />;
  }

  const { user, org } = session;
  return (
    <BrowserRouter>
      <Shell user={user} org={org}>
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/workbench" element={<Workbench user={user} />} />
          <Route path="/customers" element={<Customers />} />
          <Route path="/customers/:id" element={<CustomerDetail user={user} />} />
          <Route path="/collections" element={<Collections user={user} />} />
          <Route path="/disputes" element={<Disputes user={user} />} />
          <Route path="/imports" element={<Imports user={user} />} />
          <Route path="/reports" element={<Reports user={user} />} />
          <Route path="/audit" element={<Audit />} />
          <Route path="/settings" element={<Settings user={user} />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Shell>
    </BrowserRouter>
  );
}

createRoot(document.getElementById('root')).render(<App />);