import express from 'express';
import crypto from 'node:crypto';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { db, audit, nowIso } from './db.js';
import {
  ROLES, hashPassword, verifyPassword, createSession, requireAuth, requireWrite, requireReviewer, setSessionCookie,
} from './auth.js';
import { storeUpload, validateRows, existingDuplicateCheck, parseFile, autoMap, commitBatch, voidBatch, KINDS } from './importService.js';
import { suggestCandidates } from './matching.js';
import { openInvoices, creditRemaining, agingBuckets } from './ledger.js';
import { today, daysBetween, naira, normName, toKobo } from './util.js';

const upload = multer({ dest: path.join(os.tmpdir(), 'rd-uploads') });
const READ_ROLES = new Set(ROLES);

export function createApp() {
  const app = express();
  // Cross-origin frontend (e.g. Vercel SPA + Render API). CORS_ORIGIN accepts a
  // comma-separated list; unset falls back to same-origin only.
  // Normalise: trim, drop a trailing slash (a pasted "https://app.vercel.app/"
  // would otherwise never match the browser's Origin header), lowercase.
  const corsOrigins = (process.env.CORS_ORIGIN || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean);
  if (corsOrigins.length) {
    // Reject a disallowed browser origin outright (403) rather than letting the
    // request run and merely hiding the response — a blocked origin must not be
    // able to mutate data. Requests with no Origin (curl, health checks, the
    // same-origin SPA) are allowed through.
    app.use((req, res, next) => {
      const origin = req.headers.origin;
      if (origin && !corsOrigins.includes(origin.toLowerCase())) {
        return res.status(403).json({ error: 'This origin is not allowed to call the API.' });
      }
      next();
    });
    app.use(cors({ origin: true, credentials: true }));
  }
  app.use(express.json());
  app.use(cookieParser());

  // ---------- auth ----------
  app.post('/api/auth/signup', (req, res) => {
    const { org_name, name, email, password } = req.body || {};
    if (!org_name || !name || !email || !password) return res.status(400).json({ error: 'Organisation name, your name, email and password are all required.' });
    if (String(password).length < 10) return res.status(400).json({ error: 'Password must be at least 10 characters.' });
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(String(email).toLowerCase());
    if (existing) return res.status(409).json({ error: 'An account with this email already exists.' });
    const orgName = db.prepare('INSERT INTO orgs (name) VALUES (?)').run(String(org_name).trim()).lastInsertRowid;
    const userId = db.prepare(
      `INSERT INTO users (org_id, name, email, role, password_hash) VALUES (?,?,?,?,?)`
    ).run(orgName, String(name).trim(), String(email).toLowerCase(), 'admin', hashPassword(String(password))).lastInsertRowid;
    db.prepare('INSERT INTO settings (org_id) VALUES (?)').run(orgName);
    audit(orgName, userId, 'org.created', 'org', orgName, { name: org_name });
    setSessionCookie(res, createSession(userId));
    res.json({ ok: true, user: { id: userId, org_id: orgName, name, email, role: 'admin' } });
  });

  app.post('/api/auth/login', (req, res) => {
    const { email, password } = req.body || {};
    const user = db.prepare('SELECT * FROM users WHERE email = ? AND active = 1').get(String(email || '').toLowerCase());
    if (!user || !verifyPassword(String(password || ''), user.password_hash)) {
      audit(user ? user.org_id : null, user ? user.id : null, 'auth.failed', 'user', user ? user.id : '', { email });
      return res.status(401).json({ error: 'Email or password is incorrect.' });
    }
    audit(user.org_id, user.id, 'auth.login', 'user', user.id, {});
    setSessionCookie(res, createSession(user.id));
    res.json({ ok: true, user: publicUser(user) });
  });

  app.post('/api/auth/logout', requireAuth, (req, res) => {
    const token = req.cookies.rd_session;
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(crypto.createHash('sha256').update(token).digest('hex'));
    audit(req.orgId, req.user.id, 'auth.logout', 'user', req.user.id, {});
    res.clearCookie('rd_session');
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    const org = db.prepare('SELECT * FROM orgs WHERE id = ?').get(req.orgId);
    res.json({ user: publicUser(req.user), org });
  });

  function publicUser(u) {
    return { id: u.id, name: u.name, email: u.email, role: u.role, org_id: u.org_id };
  }

  // Unauthenticated liveness probe for the host's health check (Render etc.).
  // Confirms the process is up and the database answers a query.
  app.get('/api/health', (req, res) => {
    try {
      db.prepare('SELECT 1').get();
      res.json({ ok: true, uptime_s: Math.round(process.uptime()) });
    } catch (e) {
      res.status(503).json({ ok: false, error: 'Database unavailable.' });
    }
  });

  // everything below requires a session
  app.use('/api', requireAuth);

  // ---------- customers ----------
  app.get('/api/customers', (req, res) => {
    const search = String(req.query.search || '').toLowerCase();
    let rows = db.prepare(
      `SELECT c.*, b.name AS branch_name FROM customers c LEFT JOIN branches b ON b.id = c.branch_id
       WHERE c.org_id = ? AND c.active = 1 ORDER BY c.name`
    ).all(req.orgId);
    if (req.query.territory) rows = rows.filter((r) => r.territory === req.query.territory);
    if (search) rows = rows.filter((r) => r.name.toLowerCase().includes(search) || r.code.toLowerCase().includes(search));
    const withBalance = rows.map((c) => {
      const invs = openInvoices(req.orgId, c.id);
      const total = invs.reduce((s, i) => s + i.open_kobo, 0);
      const overdue = invs.filter((i) => i.days_overdue > 0).reduce((s, i) => s + i.open_kobo, 0);
      return { ...c, open_kobo: total, overdue_kobo: overdue, open_invoice_count: invs.length };
    });
    res.json(withBalance);
  });

  app.get('/api/customers/:id', (req, res) => {
    const cust = db.prepare(
      `SELECT c.*, b.name AS branch_name FROM customers c LEFT JOIN branches b ON b.id = c.branch_id
       WHERE c.id = ? AND c.org_id = ?`
    ).get(req.params.id, req.orgId);
    if (!cust) return res.status(404).json({ error: 'Customer not found.' });
    const invoices = openInvoices(req.orgId, cust.id);
    const allInvoices = db.prepare('SELECT * FROM invoices WHERE org_id = ? AND customer_id = ? AND voided = 0 ORDER BY invoice_date DESC LIMIT 200')
      .all(req.orgId, cust.id);
    const creditNotes = db.prepare('SELECT * FROM credit_notes WHERE org_id = ? AND customer_id = ? AND voided = 0 ORDER BY note_date DESC')
      .all(req.orgId, cust.id);
    const disputes = db.prepare('SELECT * FROM disputes WHERE org_id = ? AND customer_id = ? ORDER BY created_at DESC')
      .all(req.orgId, cust.id);
    const tasks = db.prepare('SELECT * FROM collection_tasks WHERE org_id = ? AND customer_id = ? ORDER BY due_date')
      .all(req.orgId, cust.id);
    const notes = db.prepare(
      `SELECT n.*, u.name AS author_name FROM notes n JOIN users u ON u.id = n.author_id
       WHERE n.org_id = ? AND n.customer_id = ? ORDER BY n.created_at DESC LIMIT 50`
    ).all(req.orgId, cust.id);
    // Payments touching THIS customer: approved/reversed allocations against their invoices,
    // plus credits whose payer matches the customer or a saved alias (unapplied money they sent).
    const payments = db.prepare(
      `SELECT t.id, t.txn_date, t.amount_kobo, t.payer_name, t.reference,
              (SELECT COALESCE(SUM(CASE a.status WHEN 'approved' THEN a.amount_kobo WHEN 'reversed' THEN -a.amount_kobo ELSE 0 END),0)
               FROM allocations a JOIN invoices i ON i.id = a.invoice_id
               WHERE a.bank_txn_id = t.id AND i.customer_id = ?) AS applied_kobo
       FROM bank_transactions t WHERE t.org_id = ? AND t.voided = 0
         AND (t.id IN (SELECT a.bank_txn_id FROM allocations a JOIN invoices i ON i.id = a.invoice_id
                       WHERE a.org_id = ? AND i.customer_id = ?)
              OR lower(t.payer_name) IN (SELECT lower(value) FROM json_each(?))
              OR lower(t.payer_name) = lower(?))
       ORDER BY t.txn_date DESC LIMIT 100`
    ).all(cust.id, req.orgId, req.orgId, cust.id,
      JSON.stringify((cust.payer_aliases || '').split(';').map((s) => s.trim()).filter(Boolean)), cust.name);
    res.json({ customer: cust, invoices, all_invoices: allInvoices, credit_notes: creditNotes, disputes, tasks, notes, payments });
  });

  app.post('/api/customers/:id/notes', requireWrite, (req, res) => {
    const body = String(req.body.body || '').trim();
    if (!body) return res.status(400).json({ error: 'Note cannot be empty.' });
    const cust = db.prepare('SELECT id FROM customers WHERE id = ? AND org_id = ?').get(req.params.id, req.orgId);
    if (!cust) return res.status(404).json({ error: 'Customer not found.' });
    const id = db.prepare('INSERT INTO notes (org_id, customer_id, body, author_id) VALUES (?,?,?,?)')
      .run(req.orgId, cust.id, body, req.user.id).lastInsertRowid;
    audit(req.orgId, req.user.id, 'note.created', 'customer', cust.id, { note_id: id });
    res.json({ ok: true, id });
  });

  app.post('/api/customers/:id/promises', requireWrite, (req, res) => {
    const { promised_date, promised_amount_kobo, note, owner } = req.body || {};
    const d = promised_date ? String(promised_date).slice(0, 10) : null;
    if (!d) return res.status(400).json({ error: 'A promised date is required.' });
    const cust = db.prepare('SELECT id FROM customers WHERE id = ? AND org_id = ?').get(req.params.id, req.orgId);
    if (!cust) return res.status(404).json({ error: 'Customer not found.' });
    const id = db.prepare(
      `INSERT INTO collection_tasks (org_id, customer_id, kind, owner, due_date, promised_amount_kobo, promised_date, note, created_by)
       VALUES (?,'promise',?,?,?,?,?,?)`
    ).run(req.orgId, cust.id, String(owner || req.user.name), d, toKobo(promised_amount_kobo) || 0, d, String(note || ''), req.user.id).lastInsertRowid;
    audit(req.orgId, req.user.id, 'promise.logged', 'customer', cust.id, { task_id: id, promised_date: d });
    res.json({ ok: true, id });
  });

  // ---------- setup: branches, bank accounts, users, settings ----------
  app.get('/api/branches', (req, res) => {
    res.json(db.prepare('SELECT * FROM branches WHERE org_id = ? ORDER BY name').all(req.orgId));
  });
  app.post('/api/branches', requireWrite, (req, res) => {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Branch name is required.' });
    try {
      const id = db.prepare('INSERT INTO branches (org_id, name) VALUES (?,?)').run(req.orgId, name).lastInsertRowid;
      audit(req.orgId, req.user.id, 'branch.created', 'branch', id, { name });
      res.json({ ok: true, id });
    } catch { res.status(409).json({ error: 'A branch with this name already exists.' }); }
  });

  app.get('/api/bank-accounts', (req, res) => {
    res.json(db.prepare('SELECT * FROM bank_accounts WHERE org_id = ? ORDER BY name').all(req.orgId));
  });
  app.post('/api/bank-accounts', requireWrite, (req, res) => {
    const { name, bank, account_masked } = req.body || {};
    if (!String(name || '').trim()) return res.status(400).json({ error: 'Account name is required.' });
    try {
      const id = db.prepare('INSERT INTO bank_accounts (org_id, name, bank, account_masked) VALUES (?,?,?,?)')
        .run(req.orgId, String(name).trim(), String(bank || ''), String(account_masked || '')).lastInsertRowid;
      audit(req.orgId, req.user.id, 'bank_account.created', 'bank_account', id, { name });
      res.json({ ok: true, id });
    } catch { res.status(409).json({ error: 'A bank account with this name already exists.' }); }
  });

  app.get('/api/users', requireReviewer, (req, res) => {
    res.json(db.prepare('SELECT id, name, email, role, active, created_at FROM users WHERE org_id = ? ORDER BY name').all(req.orgId));
  });
  app.post('/api/users', requireReviewer, (req, res) => {
    const { name, email, password, role } = req.body || {};
    if (!name || !email || !password || !ROLES.includes(role)) return res.status(400).json({ error: 'Name, email, password and a valid role are required.' });
    if (String(password).length < 10) return res.status(400).json({ error: 'Temporary password must be at least 10 characters.' });
    try {
      const id = db.prepare('INSERT INTO users (org_id, name, email, role, password_hash) VALUES (?,?,?,?,?)')
        .run(req.orgId, String(name).trim(), String(email).toLowerCase(), role, hashPassword(String(password))).lastInsertRowid;
      audit(req.orgId, req.user.id, 'user.created', 'user', id, { role });
      res.json({ ok: true, id });
    } catch { res.status(409).json({ error: 'A user with this email already exists.' }); }
  });
  app.patch('/api/users/:id', requireReviewer, (req, res) => {
    const user = db.prepare('SELECT * FROM users WHERE id = ? AND org_id = ?').get(req.params.id, req.orgId);
    if (!user) return res.status(404).json({ error: 'User not found.' });
    const { role, active } = req.body || {};
    if (role && !ROLES.includes(role)) return res.status(400).json({ error: 'Invalid role.' });
    if (user.role === 'admin' && role && role !== 'admin' && db.prepare(`SELECT COUNT(*) n FROM users WHERE org_id=? AND role='admin' AND active=1`).get(req.orgId).n <= 1) {
      return res.status(400).json({ error: 'At least one active administrator must remain.' });
    }
    db.prepare('UPDATE users SET role = ?, active = ? WHERE id = ?')
      .run(role || user.role, active === undefined ? user.active : (active ? 1 : 0), user.id);
    audit(req.orgId, req.user.id, 'user.updated', 'user', user.id, { role: role || user.role, active });
    res.json({ ok: true });
  });

  app.get('/api/settings', requireReviewer, (req, res) => {
    res.json(db.prepare('SELECT * FROM settings WHERE org_id = ?').get(req.orgId));
  });
  app.put('/api/settings', requireReviewer, (req, res) => {
    const cur = db.prepare('SELECT * FROM settings WHERE org_id = ?').get(req.orgId);
    const threshold = req.body.dual_approval_threshold_kobo !== undefined
      ? Math.round(Number(req.body.dual_approval_threshold_kobo)) : cur.dual_approval_threshold_kobo;
    if (threshold === null || threshold < 0) return res.status(400).json({ error: 'Invalid threshold.' });
    db.prepare(`UPDATE settings SET dual_approval_threshold_kobo = ?, updated_at = datetime('now') WHERE org_id = ?`)
      .run(threshold, req.orgId);
    audit(req.orgId, req.user.id, 'settings.updated', 'settings', req.orgId, { dual_approval_threshold_kobo: threshold });
    res.json({ ok: true });
  });

  // ---------- imports ----------
  app.post('/api/imports/preview', requireWrite, upload.single('file'), (req, res) => {
    const kind = req.body.kind;
    if (!KINDS.includes(kind)) return res.status(400).json({ error: 'Choose a valid import type.' });
    if (!req.file) return res.status(400).json({ error: 'Choose a CSV or XLSX file.' });
    const ext = path.extname(req.file.originalname).toLowerCase();
    if (!['.csv', '.xlsx', '.xls'].includes(ext)) {
      fs.unlinkSync(req.file.path);
      return res.status(400).json({ error: 'Only CSV and XLSX files are accepted.' });
    }
    let stored;
    try {
      stored = storeUpload(req.file.path, req.orgId, req.file.originalname, kind, req.user.id);
    } finally { fs.unlinkSync(req.file.path); }
    if (stored.error) return res.status(409).json({ error: stored.error });
    const { headers, rows } = parseFile(stored.filePath);
    const mapping = autoMap(kind, headers);
    db.prepare('UPDATE import_batches SET mapping_json = ? WHERE id = ?').run(JSON.stringify(mapping), stored.batchId);
    const { results } = validateRows(kind, rows, mapping, req.orgId);
    const counts = existingDuplicateCheck(kind, results, req.orgId);
    res.json({
      batch: db.prepare('SELECT id, kind, filename, sha256, status, created_at FROM import_batches WHERE id = ?').get(stored.batchId),
      headers, mapping, counts,
      sample: results.slice(0, 50),
      rejected_all: results.filter((r) => r.status === 'rejected').slice(0, 100),
    });
  });

  app.post('/api/imports/:id/remap', requireWrite, (req, res) => {
    const batch = db.prepare('SELECT * FROM import_batches WHERE id = ? AND org_id = ?').get(req.params.id, req.orgId);
    if (!batch) return res.status(404).json({ error: 'Batch not found.' });
    if (batch.status !== 'pending') return res.status(400).json({ error: 'Only a pending batch can be remapped.' });
    const mapping = req.body.mapping || {};
    db.prepare('UPDATE import_batches SET mapping_json = ? WHERE id = ?').run(JSON.stringify(mapping), batch.id);
    const { headers, rows } = parseFile(batch.file_path);
    const { results } = validateRows(batch.kind, rows, mapping, req.orgId);
    const counts = existingDuplicateCheck(batch.kind, results, req.orgId);
    res.json({ mapping, counts, sample: results.slice(0, 50), rejected_all: results.filter((r) => r.status === 'rejected').slice(0, 100) });
  });

  app.post('/api/imports/:id/commit', requireWrite, (req, res) => {
    const result = commitBatch(req.params.id, req.orgId, req.user.id);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  });

  app.post('/api/imports/:id/void', requireReviewer, (req, res) => {
    const result = voidBatch(req.params.id, req.orgId, req.user.id);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  });

  app.get('/api/imports', (req, res) => {
    res.json(db.prepare(
      `SELECT b.*, u.name AS uploaded_by_name FROM import_batches b JOIN users u ON u.id = b.uploaded_by
       WHERE b.org_id = ? ORDER BY b.id DESC LIMIT 200`
    ).all(req.orgId));
  });

  app.get('/api/imports/:id/errors.csv', (req, res) => {
    const batch = db.prepare('SELECT * FROM import_batches WHERE id = ? AND org_id = ?').get(req.params.id, req.orgId);
    if (!batch) return res.status(404).send('Not found');
    const mapping = JSON.parse(batch.mapping_json || '{}');
    const { rows } = parseFile(batch.file_path);
    const { results } = validateRows(batch.kind, rows, mapping, req.orgId);
    existingDuplicateCheck(batch.kind, results, req.orgId);
    const lines = ['line,error', ...results.filter((r) => r.status === 'rejected').map((r) => `${r.line},"${String(r.error).replace(/"/g, '""')}"`)];
    res.type('text/csv').send(lines.join('\n'));
  });

  // ---------- workbench ----------
  app.get('/api/workbench/credits', (req, res) => {
    const rows = db.prepare(
      `SELECT t.*, a.name AS account_name,
              (SELECT COALESCE(SUM(CASE x.status WHEN 'approved' THEN x.amount_kobo WHEN 'reversed' THEN -x.amount_kobo ELSE 0 END),0)
               FROM allocations x WHERE x.bank_txn_id = t.id) AS applied_kobo,
              (SELECT COUNT(*) FROM allocations x WHERE x.bank_txn_id = t.id AND x.status='suggested') AS suggested_count
       FROM bank_transactions t JOIN bank_accounts a ON a.id = t.bank_account_id
       WHERE t.org_id = ? AND t.voided = 0
       ORDER BY t.txn_date DESC, t.id DESC LIMIT 500`
    ).all(req.orgId);
    const out = rows.map((t) => ({ ...t, remaining_kobo: t.amount_kobo - t.applied_kobo }))
      .filter((t) => {
        if (req.query.state === 'unapplied') return t.remaining_kobo > 0 && t.suggested_count === 0;
        if (req.query.state === 'open') return t.remaining_kobo > 0;
        if (req.query.state === 'allocated') return t.remaining_kobo === 0;
        return true;
      });
    res.json(out);
  });

  app.get('/api/workbench/credits/:id/candidates', (req, res) => {
    const result = suggestCandidates(req.orgId, req.params.id);
    if (!result) return res.status(404).json({ error: 'Bank credit not found.' });
    const pending = db.prepare(
      `SELECT a.*, i.invoice_no, i.due_date, i.total_kobo, c.name AS customer_name
       FROM allocations a JOIN invoices i ON i.id = a.invoice_id JOIN customers c ON c.id = i.customer_id
       WHERE a.bank_txn_id = ? AND a.org_id = ? AND a.status = 'suggested' ORDER BY a.id`
    ).all(req.params.id, req.orgId);
    res.json({ ...result, pending_allocations: pending });
  });

  app.post('/api/workbench/credits/:id/allocate', requireWrite, (req, res) => {
    const txn = db.prepare('SELECT * FROM bank_transactions WHERE id = ? AND org_id = ? AND voided = 0').get(req.params.id, req.orgId);
    if (!txn) return res.status(404).json({ error: 'Bank credit not found.' });
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ error: 'Add at least one invoice allocation.' });
    const remaining = creditRemaining(txn.id);
    let total = 0;
    for (const it of items) {
      const amt = Math.round(Number(it.amount_kobo)); // API contract: kobo integers
      if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: 'Every allocation needs a positive amount.' });
      total += amt;
    }
    if (total > remaining) {
      return res.status(400).json({ error: `Allocated amount exceeds the unallocated balance of this credit (₦${naira(remaining)} left). Overpayments are handled as a deduction line, not by over-allocating.` });
    }
    const ids = [];
    const tx = db.transaction(() => {
      for (const it of items) {
        const inv = db.prepare('SELECT id FROM invoices WHERE id = ? AND org_id = ? AND voided = 0').get(it.invoice_id, req.orgId);
        if (!inv) throw new Error(`Invoice ${it.invoice_id} not found.`);
        // idempotent: replace an identical pending suggestion for the same invoice
        const prior = db.prepare(
          `SELECT id FROM allocations WHERE bank_txn_id = ? AND invoice_id = ? AND status = 'suggested' AND org_id = ?`
        ).get(txn.id, it.invoice_id, req.orgId);
        if (prior) db.prepare('DELETE FROM allocations WHERE id = ?').run(prior.id);
        ids.push(db.prepare(
          `INSERT INTO allocations (org_id, bank_txn_id, invoice_id, amount_kobo, status, note, prepared_by)
           VALUES (?,?,?,?,'suggested',?,?)`
        ).run(req.orgId, txn.id, it.invoice_id, Math.round(Number(it.amount_kobo)), String(it.note || ''), req.user.id).lastInsertRowid);
      }
      audit(req.orgId, req.user.id, 'allocation.suggested', 'bank_txn', txn.id, { allocation_ids: ids, total_kobo: total });
    });
    try { tx(); } catch (e) { return res.status(400).json({ error: e.message }); }
    res.json({ ok: true, ids });
  });

  app.post('/api/allocations/:id/approve', requireReviewer, (req, res) => {
    const alloc = db.prepare(
      `SELECT a.*, t.amount_kobo AS txn_amount, t.batch_id FROM allocations a
       JOIN bank_transactions t ON t.id = a.bank_txn_id WHERE a.id = ? AND a.org_id = ?`
    ).get(req.params.id, req.orgId);
    if (!alloc) return res.status(404).json({ error: 'Allocation not found.' });
    if (alloc.status !== 'suggested') return res.status(400).json({ error: `This allocation is already ${alloc.status}.` });
    const settings = db.prepare('SELECT * FROM settings WHERE org_id = ?').get(req.orgId);
    const overThreshold = alloc.amount_kobo >= settings.dual_approval_threshold_kobo;
    const preparer = db.prepare('SELECT name, role FROM users WHERE id = ?').get(alloc.prepared_by);
    if (overThreshold && alloc.prepared_by === req.user.id) {
      return res.status(403).json({
        error: `This allocation is at or above the dual-approval threshold (₦${naira(settings.dual_approval_threshold_kobo)}). A second authorised person must approve it.`,
      });
    }
    // guard: never over-apply a credit across net approved rows
    const approvedSum = db.prepare(
      `SELECT COALESCE(SUM(CASE status WHEN 'approved' THEN amount_kobo WHEN 'reversed' THEN -amount_kobo ELSE 0 END),0) s
       FROM allocations WHERE bank_txn_id = ?`
    ).get(alloc.bank_txn_id).s;
    if (approvedSum + alloc.amount_kobo > alloc.txn_amount) {
      return res.status(400).json({ error: 'Approving this allocation would over-apply the bank credit.' });
    }
    db.prepare(`UPDATE allocations SET status='approved', approved_by=?, approved_at=? WHERE id = ?`)
      .run(req.user.id, nowIso(), alloc.id);
    audit(req.orgId, req.user.id, 'allocation.approved', 'allocation', alloc.id, {
      bank_txn_id: alloc.bank_txn_id, invoice_id: alloc.invoice_id, amount_kobo: alloc.amount_kobo,
      prepared_by: preparer ? preparer.name : null, dual_required: overThreshold,
    });
    res.json({ ok: true });
  });

  app.post('/api/allocations/:id/reject', requireWrite, (req, res) => {
    const alloc = db.prepare('SELECT * FROM allocations WHERE id = ? AND org_id = ?').get(req.params.id, req.orgId);
    if (!alloc) return res.status(404).json({ error: 'Allocation not found.' });
    if (alloc.status !== 'suggested') return res.status(400).json({ error: `This allocation is already ${alloc.status}.` });
    db.prepare(`UPDATE allocations SET status='rejected', note = ? WHERE id = ?`)
      .run(`Rejected: ${String(req.body.note || 'no reason given')}`, alloc.id);
    audit(req.orgId, req.user.id, 'allocation.rejected', 'allocation', alloc.id, { note: req.body.note || '' });
    res.json({ ok: true });
  });

  app.post('/api/allocations/:id/reverse', requireReviewer, (req, res) => {
    const alloc = db.prepare('SELECT * FROM allocations WHERE id = ? AND org_id = ?').get(req.params.id, req.orgId);
    if (!alloc) return res.status(404).json({ error: 'Allocation not found.' });
    if (alloc.status !== 'approved') return res.status(400).json({ error: 'Only an approved allocation can be reversed.' });
    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO allocations (org_id, bank_txn_id, invoice_id, amount_kobo, status, note, prepared_by, reversal_of)
         VALUES (?,?,?,?,'reversed',?,?,?)`
      ).run(req.orgId, alloc.bank_txn_id, alloc.invoice_id, alloc.amount_kobo, `Reversal: ${String(req.body.note || 'no reason given')}`, req.user.id, alloc.id);
      audit(req.orgId, req.user.id, 'allocation.reversed', 'allocation', alloc.id, { note: req.body.note || '' });
    });
    tx();
    res.json({ ok: true });
  });

  app.get('/api/allocations', (req, res) => {
    let sql = `SELECT a.*, t.txn_date, t.amount_kobo AS credit_amount, t.payer_name, t.reference,
                      i.invoice_no, i.due_date, i.total_kobo, c.name AS customer_name, c.code AS customer_code,
                      p.name AS prepared_by_name, ap.name AS approved_by_name
               FROM allocations a
               JOIN bank_transactions t ON t.id = a.bank_txn_id
               JOIN invoices i ON i.id = a.invoice_id
               JOIN customers c ON c.id = i.customer_id
               LEFT JOIN users p ON p.id = a.prepared_by
               LEFT JOIN users ap ON ap.id = a.approved_by
               WHERE a.org_id = ?`;
    const params = [req.orgId];
    if (req.query.status) { sql += ' AND a.status = ?'; params.push(req.query.status); }
    sql += ' ORDER BY a.id DESC LIMIT 500';
    res.json(db.prepare(sql).all(...params));
  });

  // ---------- collections ----------
  app.get('/api/collections', (req, res) => {
    const tasks = db.prepare(
      `SELECT t.*, c.name AS customer_name, c.code AS customer_code,
              (SELECT COALESCE(SUM(i.open),0) FROM (
                 SELECT i2.id, (i2.total_kobo - COALESCE((SELECT SUM(CASE a.status WHEN 'approved' THEN a.amount_kobo WHEN 'reversed' THEN -a.amount_kobo ELSE 0 END)
                   FROM allocations a WHERE a.invoice_id=i2.id),0)) AS open
                 FROM invoices i2 WHERE i2.customer_id = c.id AND i2.voided = 0 AND i2.due_date < date('now')
               ) i) AS overdue_kobo
       FROM collection_tasks t JOIN customers c ON c.id = t.customer_id
       WHERE t.org_id = ? ORDER BY t.status = 'open' DESC, t.due_date`
    ).all(req.orgId);
    res.json(tasks);
  });

  app.post('/api/collections', requireWrite, (req, res) => {
    const { customer_id, kind, owner, due_date, note, promised_date, promised_amount_kobo } = req.body || {};
    const cust = db.prepare('SELECT id FROM customers WHERE id = ? AND org_id = ?').get(customer_id, req.orgId);
    if (!cust) return res.status(400).json({ error: 'Choose a customer.' });
    if (!due_date) return res.status(400).json({ error: 'A due date is required.' });
    const id = db.prepare(
      `INSERT INTO collection_tasks (org_id, customer_id, kind, owner, due_date, promised_amount_kobo, promised_date, note, created_by)
       VALUES (?,?,?,?,?,?,?,?,?)`
    ).run(req.orgId, cust.id, kind || 'follow_up', String(owner || req.user.name), String(due_date).slice(0, 10),
      toKobo(promised_amount_kobo) || 0, promised_date ? String(promised_date).slice(0, 10) : null, String(note || ''), req.user.id).lastInsertRowid;
    audit(req.orgId, req.user.id, 'task.created', 'collection_task', id, { customer_id, due_date });
    res.json({ ok: true, id });
  });

  app.patch('/api/collections/:id', requireWrite, (req, res) => {
    const task = db.prepare('SELECT * FROM collection_tasks WHERE id = ? AND org_id = ?').get(req.params.id, req.orgId);
    if (!task) return res.status(404).json({ error: 'Task not found.' });
    const { status, note, owner, due_date } = req.body || {};
    if (status && !['open', 'done', 'cancelled'].includes(status)) return res.status(400).json({ error: 'Invalid status.' });
    db.prepare('UPDATE collection_tasks SET status=?, note=COALESCE(?,note), owner=COALESCE(?,owner), due_date=COALESCE(?,due_date), updated_at=datetime(\'now\') WHERE id=?')
      .run(status || task.status, note ?? null, owner ?? null, due_date ? String(due_date).slice(0, 10) : null, task.id);
    audit(req.orgId, req.user.id, 'task.updated', 'collection_task', task.id, { status: status || task.status });
    res.json({ ok: true });
  });

  // ---------- disputes ----------
  app.get('/api/disputes', (req, res) => {
    let sql = `SELECT d.*, c.name AS customer_name, c.code AS customer_code, i.invoice_no,
                      u.name AS created_by_name
               FROM disputes d JOIN customers c ON c.id = d.customer_id
               LEFT JOIN invoices i ON i.id = d.invoice_id
               JOIN users u ON u.id = d.created_by
               WHERE d.org_id = ?`;
    const params = [req.orgId];
    if (req.query.status) { sql += ' AND d.status = ?'; params.push(req.query.status); }
    sql += ' ORDER BY d.status = \'open\' DESC, d.created_at DESC';
    res.json(db.prepare(sql).all(...params));
  });

  app.post('/api/disputes', requireWrite, (req, res) => {
    const { customer_id, invoice_id, amount, reason_code, description, owner, due_date, evidence_ref } = req.body || {};
    const cust = db.prepare('SELECT id FROM customers WHERE id = ? AND org_id = ?').get(customer_id, req.orgId);
    if (!cust) return res.status(400).json({ error: 'Choose a customer.' });
    const amt = toKobo(amount);
    if (amt === null || amt < 0) return res.status(400).json({ error: 'Enter the disputed amount.' });
    const id = db.prepare(
      `INSERT INTO disputes (org_id, customer_id, invoice_id, amount_kobo, reason_code, description, owner, due_date, evidence_ref, created_by)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run(req.orgId, cust.id, invoice_id || null, amt, reason_code || 'other', String(description || ''), String(owner || ''),
      due_date ? String(due_date).slice(0, 10) : null, String(evidence_ref || ''), req.user.id).lastInsertRowid;
    audit(req.orgId, req.user.id, 'dispute.created', 'dispute', id, { customer_id, amount_kobo: amt, reason_code });
    res.json({ ok: true, id });
  });

  app.patch('/api/disputes/:id', requireWrite, (req, res) => {
    const d = db.prepare('SELECT * FROM disputes WHERE id = ? AND org_id = ?').get(req.params.id, req.orgId);
    if (!d) return res.status(404).json({ error: 'Dispute not found.' });
    const { status, owner, description, due_date, amount } = req.body || {};
    if (status && !['open', 'resolved', 'escalated'].includes(status)) return res.status(400).json({ error: 'Invalid status.' });
    db.prepare(
      `UPDATE disputes SET status=COALESCE(?,status), owner=COALESCE(?,owner), description=COALESCE(?,description),
       due_date=COALESCE(?,due_date), amount_kobo=COALESCE(?,amount_kobo), updated_at=datetime('now') WHERE id=?`
    ).run(status ?? null, owner ?? null, description ?? null, due_date ? String(due_date).slice(0, 10) : null,
      amount !== undefined ? toKobo(amount) : null, d.id);
    audit(req.orgId, req.user.id, 'dispute.updated', 'dispute', d.id, { status: status || d.status });
    res.json({ ok: true });
  });

  // ---------- home / reports ----------
  app.get('/api/home', (req, res) => {
    const invs = openInvoices(req.orgId);
    const totalOpen = invs.reduce((s, i) => s + i.open_kobo, 0);
    const overdue = invs.filter((i) => i.days_overdue > 0).reduce((s, i) => s + i.open_kobo, 0);
    const credits = db.prepare(
      `SELECT t.id, t.txn_date, t.amount_kobo, t.payer_name, t.reference, t.narration,
              (SELECT COALESCE(SUM(CASE x.status WHEN 'approved' THEN x.amount_kobo WHEN 'reversed' THEN -x.amount_kobo ELSE 0 END),0)
               FROM allocations x WHERE x.bank_txn_id=t.id) AS applied
       FROM bank_transactions t WHERE t.org_id = ? AND t.voided = 0`
    ).all(req.orgId);
    const unapplied = credits.filter((t) => t.amount_kobo - t.applied > 0);
    const unappliedTotal = unapplied.reduce((s, t) => s + (t.amount_kobo - t.applied), 0);
    const unappliedOver1Day = unapplied.filter((t) => daysBetween(t.txn_date, today()) > 1);
    const pendingApprovals = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount_kobo),0) s FROM allocations WHERE org_id=? AND status='suggested'`).get(req.orgId);
    const tasksDue = db.prepare(`SELECT COUNT(*) n FROM collection_tasks WHERE org_id=? AND status='open' AND due_date <= ?`).get(req.orgId, today());
    const openDisputes = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount_kobo),0) s FROM disputes WHERE org_id=? AND status='open'`).get(req.orgId);

    const attention = [];
    for (const t of unappliedOver1Day.slice(0, 10)) {
      attention.push({ kind: 'unapplied_cash', id: t.id, label: `Unapplied credit ₦${naira(t.amount_kobo - t.applied)} from ${t.payer_name || 'unknown payer'}`, detail: `Received ${t.txn_date} · ${daysBetween(t.txn_date, today())} days old`, href: `/workbench?credit=${t.id}` });
    }
    if (pendingApprovals.n > 0) {
      attention.push({ kind: 'pending_approval', id: null, label: `${pendingApprovals.n} suggested allocation(s) awaiting review (₦${naira(pendingApprovals.s)})`, detail: 'Approve, correct or reject in the workbench', href: '/workbench' });
    }
    const overdueTasks = db.prepare(`SELECT t.*, c.name FROM collection_tasks t JOIN customers c ON c.id=t.customer_id WHERE t.org_id=? AND t.status='open' AND t.due_date < ? ORDER BY t.due_date LIMIT 5`).all(req.orgId, today());
    for (const t of overdueTasks) {
      attention.push({ kind: 'task_overdue', id: t.id, label: `Collection task for ${t.name} is overdue`, detail: `Due ${t.due_date} · owner ${t.owner || 'unassigned'}`, href: '/collections' });
    }
    const staleDisputes = db.prepare(`SELECT d.*, c.name FROM disputes d JOIN customers c ON c.id=d.customer_id WHERE d.org_id=? AND d.status='open' AND d.due_date IS NOT NULL AND d.due_date < ? ORDER BY d.due_date LIMIT 5`).all(req.orgId, today());
    for (const d of staleDisputes) {
      attention.push({ kind: 'dispute_overdue', id: d.id, label: `Dispute with ${d.name} past its review date`, detail: `₦${naira(d.amount_kobo)} · ${d.reason_code.replace(/_/g, ' ')}`, href: '/disputes' });
    }

    const lastImport = db.prepare(`SELECT filename, committed_at, kind FROM import_batches WHERE org_id=? AND status='committed' ORDER BY committed_at DESC LIMIT 1`).get(req.orgId) || null;
    res.json({
      totals: { open_kobo: totalOpen, overdue_kobo: overdue, unapplied_kobo: unappliedTotal, unapplied_count: unapplied.length, open_invoice_count: invs.length },
      counts: { pending_approvals: pendingApprovals.n, tasks_due: tasksDue.n, open_disputes: openDisputes.n, dispute_value_kobo: openDisputes.s },
      attention, last_import: lastImport, as_of: today(),
    });
  });

  app.get('/api/reports/aging', (req, res) => {
    const settings = db.prepare('SELECT * FROM settings WHERE org_id = ?').get(req.orgId);
    const buckets = JSON.parse(settings.aging_buckets || '[30,60,90]');
    const invs = openInvoices(req.orgId);
    const byCustomer = new Map();
    for (const i of invs) {
      if (!byCustomer.has(i.customer_id)) {
        byCustomer.set(i.customer_id, { customer_code: i.customer_code, customer_name: i.customer_name, current: 0, ...Object.fromEntries(buckets.map((b, idx) => [`b${idx}`, 0])), over_90: 0, total_open: 0, overdue_kobo: 0 });
      }
      const row = byCustomer.get(i.customer_id);
      const b = agingBuckets(i.open_kobo, i.due_date, buckets);
      row.current += b.current || 0;
      let prev = 0; let placed = false;
      buckets.forEach((limit, idx) => {
        const key = `b_${prev + 1}_${limit}`;
        if (!placed && b[key]) { row[`b${idx}`] += b[key]; placed = true; }
        prev = limit;
      });
      if (!placed && b.over_90) row.over_90 += b.over_90;
      row.total_open += i.open_kobo;
      if (i.days_overdue > 0) row.overdue_kobo += i.open_kobo;
    }
    const rows = [...byCustomer.values()].sort((a, b) => b.total_open - a.total_open);
    const creditTotals = rows.reduce((s, r) => s + r.total_open, 0);
    res.json({ rows, totals: { total_open_kobo: creditTotals }, as_of: today(), buckets });
  });

  app.get('/api/reports/cash-trend', (req, res) => {
    const from = req.query.from || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const to = req.query.to || today();
    const rows = db.prepare(
      `SELECT txn_date, SUM(amount_kobo) AS received_kobo, COUNT(*) AS credits
       FROM bank_transactions WHERE org_id = ? AND voided = 0 AND txn_date BETWEEN ? AND ?
       GROUP BY txn_date ORDER BY txn_date`
    ).all(req.orgId, from, to);
    res.json({ from, to, rows });
  });

  // ---------- exports ----------
  app.get('/api/exports/allocations.csv', requireReviewer, (req, res) => {
    const from = req.query.from || '0000-01-01';
    const to = req.query.to || today();
    const rows = db.prepare(
      `SELECT a.*, t.txn_date, t.reference, t.payer_name, t.narration, ba.name AS account_name,
              i.invoice_no, i.invoice_date, c.code AS customer_code, c.name AS customer_name,
              p.name AS prepared_by_name, ap.name AS approved_by_name, t.batch_id
       FROM allocations a
       JOIN bank_transactions t ON t.id = a.bank_txn_id
       JOIN bank_accounts ba ON ba.id = t.bank_account_id
       JOIN invoices i ON i.id = a.invoice_id
       JOIN customers c ON c.id = i.customer_id
       LEFT JOIN users p ON p.id = a.prepared_by
       LEFT JOIN users ap ON ap.id = a.approved_by
       WHERE a.org_id = ? AND a.status IN ('approved','reversed') AND t.txn_date BETWEEN ? AND ?
       ORDER BY t.txn_date, a.id`
    ).all(req.orgId, from, to);
    const batches = [...new Set(rows.map((r) => r.batch_id))];
    const lines = [
      `# Allocation journal — generated ${nowIso()} — window ${from} to ${to} — source import batches: ${batches.join(', ') || 'none'}`,
      `# Reversed rows are negative and carry the reversal note in the payer_name column suffix [REVERSAL]`,
      'journal_date,bank_account,customer_code,customer_name,invoice_no,invoice_date,amount_naira,status,bank_reference,payer_name,prepared_by,approved_by,batch_id',
      ...rows.map((r) => [
        r.txn_date, csvq(r.account_name), r.customer_code, csvq(r.customer_name), r.invoice_no, r.invoice_date,
        ((r.status === 'reversed' ? -r.amount_kobo : r.amount_kobo) / 100).toFixed(2), r.status,
        csvq(r.reference || r.narration), csvq(r.status === 'reversed' ? `${r.payer_name} [REVERSAL] ${r.note}` : r.payer_name),
        csvq(r.prepared_by_name || ''), csvq(r.approved_by_name || ''), r.batch_id,
      ].join(',')),
    ];
    audit(req.orgId, req.user.id, 'export.generated', 'export', '', { kind: 'allocations', from, to, rows: rows.length });
    res.type('text/csv').set('Content-Disposition', 'attachment; filename="allocation-journal.csv"').send(lines.join('\n'));
  });

  app.get('/api/exports/aging.csv', requireReviewer, (req, res) => {
    const settings = db.prepare('SELECT * FROM settings WHERE org_id = ?').get(req.orgId);
    const buckets = JSON.parse(settings.aging_buckets || '[30,60,90]');
    const invs = openInvoices(req.orgId);
    const byCustomer = new Map();
    for (const i of invs) {
      if (!byCustomer.has(i.customer_id)) byCustomer.set(i.customer_id, { customer_code: i.customer_code, customer_name: i.customer_name, current: 0, buckets: buckets.map(() => 0), over_90: 0, total_open: 0 });
      const row = byCustomer.get(i.customer_id);
      const b = agingBuckets(i.open_kobo, i.due_date, buckets);
      row.current += b.current || 0;
      let prev = 0; let placed = false;
      buckets.forEach((limit, idx) => {
        const key = `b_${prev + 1}_${limit}`;
        if (!placed && b[key]) { row.buckets[idx] += b[key]; placed = true; }
        prev = limit;
      });
      if (!placed && b.over_90) row.over_90 += b.over_90;
      row.total_open += i.open_kobo;
    }
    const prevs = [0, ...buckets.slice(0, -1)];
    const headerCols = ['current', ...buckets.map((b, i) => `days_${prevs[i] + 1}_to_${b}`), 'over_90', 'total_open'];
    const lines = [
      `# Receivables aging — as of ${today()} — amounts in naira — source: open invoices after approved allocations`,
      `customer_code,customer_name,${headerCols.join(',')}`,
      ...[...byCustomer.values()].sort((a, b) => b.total_open - a.total_open).map((r) =>
        [r.customer_code, csvq(r.customer_name), (r.current / 100).toFixed(2), ...r.buckets.map((v) => (v / 100).toFixed(2)), (r.over_90 / 100).toFixed(2), (r.total_open / 100).toFixed(2)].join(',')),
    ];
    audit(req.orgId, req.user.id, 'export.generated', 'export', '', { kind: 'aging', customers: byCustomer.size });
    res.type('text/csv').set('Content-Disposition', 'attachment; filename="receivables-aging.csv"').send(lines.join('\n'));
  });

  app.get('/api/exports/customers/:id/statement.csv', (req, res) => {
    const cust = db.prepare('SELECT * FROM customers WHERE id = ? AND org_id = ?').get(req.params.id, req.orgId);
    if (!cust) return res.status(404).send('Not found');
    const invs = db.prepare('SELECT * FROM invoices WHERE org_id=? AND customer_id=? AND voided=0 ORDER BY invoice_date').all(req.orgId, cust.id);
    const lines = [
      `# Customer statement — ${cust.name} (${cust.code}) — as of ${today()}`,
      'date,type,reference,description,charge_naira,allocated_naira,open_naira',
    ];
    for (const i of invs) {
      const applied = db.prepare(
        `SELECT COALESCE(SUM(CASE status WHEN 'approved' THEN amount_kobo WHEN 'reversed' THEN -amount_kobo ELSE 0 END),0) s
         FROM allocations WHERE invoice_id=?`
      ).get(i.id).s;
      lines.push([i.invoice_date, 'invoice', i.invoice_no, `Order ${i.order_ref || '-'}`, (i.total_kobo / 100).toFixed(2), (applied / 100).toFixed(2), ((i.total_kobo - applied) / 100).toFixed(2)].join(','));
    }
    audit(req.orgId, req.user.id, 'export.generated', 'export', '', { kind: 'statement', customer: cust.code });
    res.type('text/csv').set('Content-Disposition', `attachment; filename="statement-${cust.code}.csv"`).send(lines.join('\n'));
  });

  // ---------- audit ----------
  app.get('/api/audit', requireReviewer, (req, res) => {
    const limit = Math.min(parseInt(req.query.limit, 10) || 200, 1000);
    res.json(db.prepare(
      `SELECT a.*, u.name AS actor_name FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
       WHERE a.org_id = ? ORDER BY a.id DESC LIMIT ?`
    ).all(req.orgId, limit));
  });

  // ---------- data handling ----------
  app.post('/api/admin/schedule-deletion', (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Only an administrator can schedule deletion.' });
    db.prepare(`UPDATE orgs SET deletion_scheduled_at = ? WHERE id = ?`).run(nowIso(), req.orgId);
    audit(req.orgId, req.user.id, 'org.deletion_scheduled', 'org', req.orgId, {});
    res.json({ ok: true });
  });

  app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on the server. The incident has been logged.' });
  });

  return app;
}

function csvq(s) {
  const str = String(s ?? '');
  return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}