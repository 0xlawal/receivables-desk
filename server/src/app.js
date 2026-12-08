import express from 'express';
import crypto from 'node:crypto';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getDb, audit, nowIso } from './db.js';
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
  app.post('/api/auth/signup', async (req, res) => {
    const db = await getDb();
    const { org_name, name, email, password } = req.body || {};
    if (!org_name || !name || !email || !password) return res.status(400).json({ error: 'Organisation name, your name, email and password are all required.' });
    if (String(password).length < 10) return res.status(400).json({ error: 'Password must be at least 10 characters.' });
    const existing = await db.get('SELECT id FROM users WHERE email = ?', [String(email).toLowerCase()]);
    if (existing) return res.status(409).json({ error: 'An account with this email already exists.' });
    const orgName = (await db.run('INSERT INTO orgs (name) VALUES (?)' + ' RETURNING id', [String(org_name).trim()])).id;
    const userId = (await db.run(`INSERT INTO users (org_id, name, email, role, password_hash) VALUES (?,?,?,?,?)` + ' RETURNING id', [orgName, String(name).trim(), String(email).toLowerCase(), 'admin', hashPassword(String(password))])).id;
    await db.run('INSERT INTO settings (org_id) VALUES (?)', [orgName]);
    await audit(orgName, userId, 'org.created', 'org', orgName, { name: org_name });
    setSessionCookie(res, await createSession(userId));
    res.json({ ok: true, user: { id: userId, org_id: orgName, name, email, role: 'admin' } });
  });

  app.post('/api/auth/login', async (req, res) => {
    const db = await getDb();
    const { email, password } = req.body || {};
    const user = await db.get('SELECT * FROM users WHERE email = ? AND active = 1', [String(email || '').toLowerCase()]);
    if (!user || !verifyPassword(String(password || ''), user.password_hash)) {
      await audit(user ? user.org_id : null, user ? user.id : null, 'auth.failed', 'user', user ? user.id : '', { email });
      return res.status(401).json({ error: 'Email or password is incorrect.' });
    }
    await audit(user.org_id, user.id, 'auth.login', 'user', user.id, {});
    setSessionCookie(res, await createSession(user.id));
    res.json({ ok: true, user: publicUser(user) });
  });

  app.post('/api/auth/logout', requireAuth, async (req, res) => {
    const db = await getDb();
    const token = req.cookies.rd_session;
    await db.run('DELETE FROM sessions WHERE token_hash = ?', [crypto.createHash('sha256').update(token).digest('hex')]);
    await audit(req.orgId, req.user.id, 'auth.logout', 'user', req.user.id, {});
    res.clearCookie('rd_session');
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, async (req, res) => {
    const db = await getDb();
    const org = await db.get('SELECT * FROM orgs WHERE id = ?', [req.orgId]);
    res.json({ user: publicUser(req.user), org });
  });

  function publicUser(u) {
    return { id: u.id, name: u.name, email: u.email, role: u.role, org_id: u.org_id };
  }

  // Unauthenticated liveness probe for the host's health check (Render etc.).
  // Confirms the process is up and the database answers a query.
  app.get('/api/health', async (req, res) => {
    const db = await getDb();
    try {
      await db.get('SELECT 1', []);
      res.json({ ok: true, uptime_s: Math.round(process.uptime()) });
    } catch (e) {
      res.status(503).json({ ok: false, error: 'Database unavailable.' });
    }
  });

  // everything below requires a session
  app.use('/api', requireAuth);

  // ---------- customers ----------
  app.get('/api/customers', async (req, res) => {
    const db = await getDb();
    const search = String(req.query.search || '').toLowerCase();
    let rows = await db.all(`SELECT c.*, b.name AS branch_name FROM customers c LEFT JOIN branches b ON b.id = c.branch_id
       WHERE c.org_id = ? AND c.active = 1 ORDER BY c.name`, [req.orgId]);
    if (req.query.territory) rows = rows.filter((r) => r.territory === req.query.territory);
    if (search) rows = rows.filter((r) => r.name.toLowerCase().includes(search) || r.code.toLowerCase().includes(search));
    const withBalance = [];
    for (const c of rows) {
      const invs = await openInvoices(req.orgId, c.id);
      const total = invs.reduce((s, i) => s + i.open_kobo, 0);
      const overdue = invs.filter((i) => i.days_overdue > 0).reduce((s, i) => s + i.open_kobo, 0);
      withBalance.push({ ...c, open_kobo: total, overdue_kobo: overdue, open_invoice_count: invs.length });
    }
    res.json(withBalance);
  });

  app.get('/api/customers/:id', async (req, res) => {
    const db = await getDb();
    const cust = await db.get(`SELECT c.*, b.name AS branch_name FROM customers c LEFT JOIN branches b ON b.id = c.branch_id
       WHERE c.id = ? AND c.org_id = ?`, [req.params.id, req.orgId]);
    if (!cust) return res.status(404).json({ error: 'Customer not found.' });
    const invoices = await openInvoices(req.orgId, cust.id);
    const allInvoices = await db.all('SELECT * FROM invoices WHERE org_id = ? AND customer_id = ? AND voided = 0 ORDER BY invoice_date DESC LIMIT 200', [req.orgId, cust.id]);
    const creditNotes = await db.all('SELECT * FROM credit_notes WHERE org_id = ? AND customer_id = ? AND voided = 0 ORDER BY note_date DESC', [req.orgId, cust.id]);
    const disputes = await db.all('SELECT * FROM disputes WHERE org_id = ? AND customer_id = ? ORDER BY created_at DESC', [req.orgId, cust.id]);
    const tasks = await db.all('SELECT * FROM collection_tasks WHERE org_id = ? AND customer_id = ? ORDER BY due_date', [req.orgId, cust.id]);
    const notes = await db.all(`SELECT n.*, u.name AS author_name FROM notes n JOIN users u ON u.id = n.author_id
       WHERE n.org_id = ? AND n.customer_id = ? ORDER BY n.created_at DESC LIMIT 50`, [req.orgId, cust.id]);
    // Payments touching THIS customer: approved/reversed allocations against their invoices,
    // plus credits whose payer matches the customer or a saved alias (unapplied money they sent).
    const payments = await db.all(`SELECT t.id, t.txn_date, t.amount_kobo, t.payer_name, t.reference,
              (SELECT COALESCE(SUM(CASE a.status WHEN 'approved' THEN a.amount_kobo WHEN 'reversed' THEN -a.amount_kobo ELSE 0 END),0)
               FROM allocations a JOIN invoices i ON i.id = a.invoice_id
               WHERE a.bank_txn_id = t.id AND i.customer_id = ?) AS applied_kobo
       FROM bank_transactions t WHERE t.org_id = ? AND t.voided = 0
         AND (t.id IN (SELECT a.bank_txn_id FROM allocations a JOIN invoices i ON i.id = a.invoice_id
                       WHERE a.org_id = ? AND i.customer_id = ?)
              OR lower(t.payer_name) IN (SELECT lower(value) FROM json_each(?))
              OR lower(t.payer_name) = lower(?))
       ORDER BY t.txn_date DESC LIMIT 100`, [cust.id, req.orgId, req.orgId, cust.id,
      JSON.stringify((cust.payer_aliases || '').split(';').map((s) => s.trim()).filter(Boolean)), cust.name]);
    res.json({ customer: cust, invoices, all_invoices: allInvoices, credit_notes: creditNotes, disputes, tasks, notes, payments });
  });

  app.post('/api/customers/:id/notes', requireWrite, async (req, res) => {
    const db = await getDb();
    const body = String(req.body.body || '').trim();
    if (!body) return res.status(400).json({ error: 'Note cannot be empty.' });
    const cust = await db.get('SELECT id FROM customers WHERE id = ? AND org_id = ?', [req.params.id, req.orgId]);
    if (!cust) return res.status(404).json({ error: 'Customer not found.' });
    const id = (await db.run('INSERT INTO notes (org_id, customer_id, body, author_id) VALUES (?,?,?,?)' + ' RETURNING id', [req.orgId, cust.id, body, req.user.id])).id;
    await audit(req.orgId, req.user.id, 'note.created', 'customer', cust.id, { note_id: id });
    res.json({ ok: true, id });
  });

  app.post('/api/customers/:id/promises', requireWrite, async (req, res) => {
    const db = await getDb();
    const { promised_date, promised_amount_kobo, note, owner } = req.body || {};
    const d = promised_date ? String(promised_date).slice(0, 10) : null;
    if (!d) return res.status(400).json({ error: 'A promised date is required.' });
    const cust = await db.get('SELECT id FROM customers WHERE id = ? AND org_id = ?', [req.params.id, req.orgId]);
    if (!cust) return res.status(404).json({ error: 'Customer not found.' });
    const id = (await db.run(`INSERT INTO collection_tasks (org_id, customer_id, kind, owner, due_date, promised_amount_kobo, promised_date, note, created_by)
       VALUES (?,'promise',?,?,?,?,?,?)` + ' RETURNING id', [req.orgId, cust.id, String(owner || req.user.name), d, toKobo(promised_amount_kobo) || 0, d, String(note || ''), req.user.id])).id;
    await audit(req.orgId, req.user.id, 'promise.logged', 'customer', cust.id, { task_id: id, promised_date: d });
    res.json({ ok: true, id });
  });

  // ---------- setup: branches, bank accounts, users, settings ----------
  app.get('/api/branches', async (req, res) => {
    const db = await getDb();
    res.json(await db.all('SELECT * FROM branches WHERE org_id = ? ORDER BY name', [req.orgId]));
  });
  app.post('/api/branches', requireWrite, async (req, res) => {
    const db = await getDb();
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Branch name is required.' });
    try {
      const id = (await db.run('INSERT INTO branches (org_id, name) VALUES (?,?)' + ' RETURNING id', [req.orgId, name])).id;
      await audit(req.orgId, req.user.id, 'branch.created', 'branch', id, { name });
      res.json({ ok: true, id });
    } catch { res.status(409).json({ error: 'A branch with this name already exists.' }); }
  });

  app.get('/api/bank-accounts', async (req, res) => {
    const db = await getDb();
    res.json(await db.all('SELECT * FROM bank_accounts WHERE org_id = ? ORDER BY name', [req.orgId]));
  });
  app.post('/api/bank-accounts', requireWrite, async (req, res) => {
    const db = await getDb();
    const { name, bank, account_masked } = req.body || {};
    if (!String(name || '').trim()) return res.status(400).json({ error: 'Account name is required.' });
    try {
      const id = (await db.run('INSERT INTO bank_accounts (org_id, name, bank, account_masked) VALUES (?,?,?,?)' + ' RETURNING id', [req.orgId, String(name).trim(), String(bank || ''), String(account_masked || '')])).id;
      await audit(req.orgId, req.user.id, 'bank_account.created', 'bank_account', id, { name });
      res.json({ ok: true, id });
    } catch { res.status(409).json({ error: 'A bank account with this name already exists.' }); }
  });

  app.get('/api/users', requireReviewer, async (req, res) => {
    const db = await getDb();
    res.json(await db.all('SELECT id, name, email, role, active, created_at FROM users WHERE org_id = ? ORDER BY name', [req.orgId]));
  });
  app.post('/api/users', requireReviewer, async (req, res) => {
    const db = await getDb();
    const { name, email, password, role } = req.body || {};
    if (!name || !email || !password || !ROLES.includes(role)) return res.status(400).json({ error: 'Name, email, password and a valid role are required.' });
    if (String(password).length < 10) return res.status(400).json({ error: 'Temporary password must be at least 10 characters.' });
    try {
      const id = (await db.run('INSERT INTO users (org_id, name, email, role, password_hash) VALUES (?,?,?,?,?)' + ' RETURNING id', [req.orgId, String(name).trim(), String(email).toLowerCase(), role, hashPassword(String(password))])).id;
      await audit(req.orgId, req.user.id, 'user.created', 'user', id, { role });
      res.json({ ok: true, id });
    } catch { res.status(409).json({ error: 'A user with this email already exists.' }); }
  });
  app.patch('/api/users/:id', requireReviewer, async (req, res) => {
    const db = await getDb();
    const user = await db.get('SELECT * FROM users WHERE id = ? AND org_id = ?', [req.params.id, req.orgId]);
    if (!user) return res.status(404).json({ error: 'User not found.' });
    const { role, active } = req.body || {};
    if (role && !ROLES.includes(role)) return res.status(400).json({ error: 'Invalid role.' });
    if (user.role === 'admin' && role && role !== 'admin' && await db.get(`SELECT COUNT(*) n FROM users WHERE org_id=? AND role='admin' AND active=1`, [req.orgId]).n <= 1) {
      return res.status(400).json({ error: 'At least one active administrator must remain.' });
    }
    await db.run('UPDATE users SET role = ?, active = ? WHERE id = ?', [role || user.role, active === undefined ? user.active : (active ? 1 : 0), user.id]);
    await audit(req.orgId, req.user.id, 'user.updated', 'user', user.id, { role: role || user.role, active });
    res.json({ ok: true });
  });

  app.get('/api/settings', requireReviewer, async (req, res) => {
    const db = await getDb();
    res.json(await db.get('SELECT * FROM settings WHERE org_id = ?', [req.orgId]));
  });
  app.put('/api/settings', requireReviewer, async (req, res) => {
    const db = await getDb();
    const cur = await db.get('SELECT * FROM settings WHERE org_id = ?', [req.orgId]);
    const threshold = req.body.dual_approval_threshold_kobo !== undefined
      ? Math.round(Number(req.body.dual_approval_threshold_kobo)) : cur.dual_approval_threshold_kobo;
    if (threshold === null || threshold < 0) return res.status(400).json({ error: 'Invalid threshold.' });
    await db.run(`UPDATE settings SET dual_approval_threshold_kobo = ?, updated_at = datetime('now') WHERE org_id = ?`, [threshold, req.orgId]);
    await audit(req.orgId, req.user.id, 'settings.updated', 'settings', req.orgId, { dual_approval_threshold_kobo: threshold });
    res.json({ ok: true });
  });

  // ---------- imports ----------
  app.post('/api/imports/preview', requireWrite, upload.single('file'), async (req, res) => {
    const db = await getDb();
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
      stored = await storeUpload(req.file.path, req.orgId, req.file.originalname, kind, req.user.id);
    } finally { fs.unlinkSync(req.file.path); }
    if (stored.error) return res.status(409).json({ error: stored.error });
    const { headers, rows } = parseFile(stored.filePath);
    const mapping = autoMap(kind, headers);
    await db.run('UPDATE import_batches SET mapping_json = ? WHERE id = ?', [JSON.stringify(mapping), stored.batchId]);
    const { results } = await validateRows(kind, rows, mapping, req.orgId);
    const counts = await existingDuplicateCheck(kind, results, req.orgId);
    res.json({
      batch: await db.get('SELECT id, kind, filename, sha256, status, created_at FROM import_batches WHERE id = ?', [stored.batchId]),
      headers, mapping, counts,
      sample: results.slice(0, 50),
      rejected_all: results.filter((r) => r.status === 'rejected').slice(0, 100),
    });
  });

  app.post('/api/imports/:id/remap', requireWrite, async (req, res) => {
    const db = await getDb();
    const batch = await db.get('SELECT * FROM import_batches WHERE id = ? AND org_id = ?', [req.params.id, req.orgId]);
    if (!batch) return res.status(404).json({ error: 'Batch not found.' });
    if (batch.status !== 'pending') return res.status(400).json({ error: 'Only a pending batch can be remapped.' });
    const mapping = req.body.mapping || {};
    await db.run('UPDATE import_batches SET mapping_json = ? WHERE id = ?', [JSON.stringify(mapping), batch.id]);
    const { headers, rows } = parseFile(batch.file_path);
    const { results } = await validateRows(batch.kind, rows, mapping, req.orgId);
    const counts = await existingDuplicateCheck(batch.kind, results, req.orgId);
    res.json({ mapping, counts, sample: results.slice(0, 50), rejected_all: results.filter((r) => r.status === 'rejected').slice(0, 100) });
  });

  app.post('/api/imports/:id/commit', requireWrite, async (req, res) => {
    const db = await getDb();
    const result = await commitBatch(req.params.id, req.orgId, req.user.id);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  });

  app.post('/api/imports/:id/void', requireReviewer, async (req, res) => {
    const db = await getDb();
    const result = await voidBatch(req.params.id, req.orgId, req.user.id);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  });

  app.get('/api/imports', async (req, res) => {
    const db = await getDb();
    res.json(await db.all(`SELECT b.*, u.name AS uploaded_by_name FROM import_batches b JOIN users u ON u.id = b.uploaded_by
       WHERE b.org_id = ? ORDER BY b.id DESC LIMIT 200`, [req.orgId]));
  });

  app.get('/api/imports/:id/errors.csv', async (req, res) => {
    const db = await getDb();
    const batch = await db.get('SELECT * FROM import_batches WHERE id = ? AND org_id = ?', [req.params.id, req.orgId]);
    if (!batch) return res.status(404).send('Not found');
    const mapping = JSON.parse(batch.mapping_json || '{}');
    const { rows } = parseFile(batch.file_path);
    const { results } = await validateRows(batch.kind, rows, mapping, req.orgId);
    await existingDuplicateCheck(batch.kind, results, req.orgId);
    const lines = ['line,error', ...results.filter((r) => r.status === 'rejected').map((r) => `${r.line},"${String(r.error).replace(/"/g, '""')}"`)];
    res.type('text/csv').send(lines.join('\n'));
  });

  // ---------- workbench ----------
  app.get('/api/workbench/credits', async (req, res) => {
    const db = await getDb();
    const rows = await db.all(`SELECT t.*, a.name AS account_name,
              (SELECT COALESCE(SUM(CASE x.status WHEN 'approved' THEN x.amount_kobo WHEN 'reversed' THEN -x.amount_kobo ELSE 0 END),0)
               FROM allocations x WHERE x.bank_txn_id = t.id) AS applied_kobo,
              (SELECT COUNT(*) FROM allocations x WHERE x.bank_txn_id = t.id AND x.status='suggested') AS suggested_count
       FROM bank_transactions t JOIN bank_accounts a ON a.id = t.bank_account_id
       WHERE t.org_id = ? AND t.voided = 0
       ORDER BY t.txn_date DESC, t.id DESC LIMIT 500`, [req.orgId]);
    const out = rows.map((t) => ({ ...t, remaining_kobo: t.amount_kobo - t.applied_kobo }))
      .filter((t) => {
        if (req.query.state === 'unapplied') return t.remaining_kobo > 0 && t.suggested_count === 0;
        if (req.query.state === 'open') return t.remaining_kobo > 0;
        if (req.query.state === 'allocated') return t.remaining_kobo === 0;
        return true;
      });
    res.json(out);
  });

  app.get('/api/workbench/credits/:id/candidates', async (req, res) => {
    const db = await getDb();
    const result = await suggestCandidates(req.orgId, req.params.id);
    if (!result) return res.status(404).json({ error: 'Bank credit not found.' });
    const pending = await db.all(`SELECT a.*, i.invoice_no, i.due_date, i.total_kobo, c.name AS customer_name
       FROM allocations a JOIN invoices i ON i.id = a.invoice_id JOIN customers c ON c.id = i.customer_id
       WHERE a.bank_txn_id = ? AND a.org_id = ? AND a.status = 'suggested' ORDER BY a.id`, [req.params.id, req.orgId]);
    res.json({ ...result, pending_allocations: pending });
  });

  app.post('/api/workbench/credits/:id/allocate', requireWrite, async (req, res) => {
    const db = await getDb();
    const txn = await db.get('SELECT * FROM bank_transactions WHERE id = ? AND org_id = ? AND voided = 0', [req.params.id, req.orgId]);
    if (!txn) return res.status(404).json({ error: 'Bank credit not found.' });
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ error: 'Add at least one invoice allocation.' });
    const remaining = await creditRemaining(txn.id);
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
    await db.tx(async (t) => {
      for (const it of items) {
        const inv = await t.get('SELECT id FROM invoices WHERE id = ? AND org_id = ? AND voided = 0', [it.invoice_id, req.orgId]);
        if (!inv) throw new Error(`Invoice ${it.invoice_id} not found.`);
        // idempotent: replace an identical pending suggestion for the same invoice
        const prior = await t.get(`SELECT id FROM allocations WHERE bank_txn_id = ? AND invoice_id = ? AND status = 'suggested' AND org_id = ?`, [txn.id, it.invoice_id, req.orgId]);
        if (prior) await t.run('DELETE FROM allocations WHERE id = ?', [prior.id]);
        ids.push((await t.run(`INSERT INTO allocations (org_id, bank_txn_id, invoice_id, amount_kobo, status, note, prepared_by)
           VALUES (?,?,?,?,'suggested',?,?)` + ' RETURNING id', [req.orgId, txn.id, it.invoice_id, Math.round(Number(it.amount_kobo)), String(it.note || ''), req.user.id])).id);
      }
      await audit(req.orgId, req.user.id, 'allocation.suggested', 'bank_txn', txn.id, { allocation_ids: ids, total_kobo: total });
    });
    res.json({ ok: true, ids });
  });

  app.post('/api/allocations/:id/approve', requireReviewer, async (req, res) => {
    const db = await getDb();
    const alloc = await db.get(`SELECT a.*, t.amount_kobo AS txn_amount, t.batch_id FROM allocations a
       JOIN bank_transactions t ON t.id = a.bank_txn_id WHERE a.id = ? AND a.org_id = ?`, [req.params.id, req.orgId]);
    if (!alloc) return res.status(404).json({ error: 'Allocation not found.' });
    if (alloc.status !== 'suggested') return res.status(400).json({ error: `This allocation is already ${alloc.status}.` });
    const settings = await db.get('SELECT * FROM settings WHERE org_id = ?', [req.orgId]);
    const overThreshold = alloc.amount_kobo >= settings.dual_approval_threshold_kobo;
    const preparer = await db.get('SELECT name, role FROM users WHERE id = ?', [alloc.prepared_by]);
    if (overThreshold && alloc.prepared_by === req.user.id) {
      return res.status(403).json({
        error: `This allocation is at or above the dual-approval threshold (₦${naira(settings.dual_approval_threshold_kobo)}). A second authorised person must approve it.`,
      });
    }
    // guard: never over-apply a credit across net approved rows
    const approvedSum = await db.get(`SELECT COALESCE(SUM(CASE status WHEN 'approved' THEN amount_kobo WHEN 'reversed' THEN -amount_kobo ELSE 0 END),0) s
       FROM allocations WHERE bank_txn_id = ?`, [alloc.bank_txn_id]).s;
    if (approvedSum + alloc.amount_kobo > alloc.txn_amount) {
      return res.status(400).json({ error: 'Approving this allocation would over-apply the bank credit.' });
    }
    await db.run(`UPDATE allocations SET status='approved', approved_by=?, approved_at=? WHERE id = ?`, [req.user.id, nowIso(), alloc.id]);
    await audit(req.orgId, req.user.id, 'allocation.approved', 'allocation', alloc.id, {
      bank_txn_id: alloc.bank_txn_id, invoice_id: alloc.invoice_id, amount_kobo: alloc.amount_kobo,
      prepared_by: preparer ? preparer.name : null, dual_required: overThreshold,
    });
    res.json({ ok: true });
  });

  app.post('/api/allocations/:id/reject', requireWrite, async (req, res) => {
    const db = await getDb();
    const alloc = await db.get('SELECT * FROM allocations WHERE id = ? AND org_id = ?', [req.params.id, req.orgId]);
    if (!alloc) return res.status(404).json({ error: 'Allocation not found.' });
    if (alloc.status !== 'suggested') return res.status(400).json({ error: `This allocation is already ${alloc.status}.` });
    await db.run(`UPDATE allocations SET status='rejected', note = ? WHERE id = ?`, [`Rejected: ${String(req.body.note || 'no reason given')}`, alloc.id]);
    await audit(req.orgId, req.user.id, 'allocation.rejected', 'allocation', alloc.id, { note: req.body.note || '' });
    res.json({ ok: true });
  });

  app.post('/api/allocations/:id/reverse', requireReviewer, async (req, res) => {
    const db = await getDb();
    const alloc = await db.get('SELECT * FROM allocations WHERE id = ? AND org_id = ?', [req.params.id, req.orgId]);
    if (!alloc) return res.status(404).json({ error: 'Allocation not found.' });
    if (alloc.status !== 'approved') return res.status(400).json({ error: 'Only an approved allocation can be reversed.' });
    await db.tx(async (t) => {
      await t.run(`INSERT INTO allocations (org_id, bank_txn_id, invoice_id, amount_kobo, status, note, prepared_by, reversal_of)
         VALUES (?,?,?,?,'reversed',?,?,?)`, [req.orgId, alloc.bank_txn_id, alloc.invoice_id, alloc.amount_kobo, `Reversal: ${String(req.body.note || 'no reason given')}`, req.user.id, alloc.id]);
      await audit(req.orgId, req.user.id, 'allocation.reversed', 'allocation', alloc.id, { note: req.body.note || '' });
    });
    res.json({ ok: true });
  });

  app.get('/api/allocations', async (req, res) => {
    const db = await getDb();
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
    res.json(await db.all(sql, [...params]));
  });

  // ---------- collections ----------
  app.get('/api/collections', async (req, res) => {
    const db = await getDb();
    const tasks = await db.all(`SELECT t.*, c.name AS customer_name, c.code AS customer_code,
              (SELECT COALESCE(SUM(i.open),0) FROM (
                 SELECT i2.id, (i2.total_kobo - COALESCE((SELECT SUM(CASE a.status WHEN 'approved' THEN a.amount_kobo WHEN 'reversed' THEN -a.amount_kobo ELSE 0 END)
                   FROM allocations a WHERE a.invoice_id=i2.id),0)) AS open
                 FROM invoices i2 WHERE i2.customer_id = c.id AND i2.voided = 0 AND i2.due_date < date('now')
               ) i) AS overdue_kobo
       FROM collection_tasks t JOIN customers c ON c.id = t.customer_id
       WHERE t.org_id = ? ORDER BY t.status = 'open' DESC, t.due_date`, [req.orgId]);
    res.json(tasks);
  });

  app.post('/api/collections', requireWrite, async (req, res) => {
    const db = await getDb();
    const { customer_id, kind, owner, due_date, note, promised_date, promised_amount_kobo } = req.body || {};
    const cust = await db.get('SELECT id FROM customers WHERE id = ? AND org_id = ?', [customer_id, req.orgId]);
    if (!cust) return res.status(400).json({ error: 'Choose a customer.' });
    if (!due_date) return res.status(400).json({ error: 'A due date is required.' });
    const id = (await db.run(`INSERT INTO collection_tasks (org_id, customer_id, kind, owner, due_date, promised_amount_kobo, promised_date, note, created_by)
       VALUES (?,?,?,?,?,?,?,?,?)` + ' RETURNING id', [req.orgId, cust.id, kind || 'follow_up', String(owner || req.user.name), String(due_date).slice(0, 10),
      toKobo(promised_amount_kobo) || 0, promised_date ? String(promised_date).slice(0, 10) : null, String(note || ''), req.user.id])).id;
    await audit(req.orgId, req.user.id, 'task.created', 'collection_task', id, { customer_id, due_date });
    res.json({ ok: true, id });
  });

  app.patch('/api/collections/:id', requireWrite, async (req, res) => {
    const db = await getDb();
    const task = await db.get('SELECT * FROM collection_tasks WHERE id = ? AND org_id = ?', [req.params.id, req.orgId]);
    if (!task) return res.status(404).json({ error: 'Task not found.' });
    const { status, note, owner, due_date } = req.body || {};
    if (status && !['open', 'done', 'cancelled'].includes(status)) return res.status(400).json({ error: 'Invalid status.' });
    await db.run('UPDATE collection_tasks SET status=?, note=COALESCE(?,note), owner=COALESCE(?,owner), due_date=COALESCE(?,due_date), updated_at=datetime(\'now\') WHERE id=?', [status || task.status, note ?? null, owner ?? null, due_date ? String(due_date).slice(0, 10) : null, task.id]);
    await audit(req.orgId, req.user.id, 'task.updated', 'collection_task', task.id, { status: status || task.status });
    res.json({ ok: true });
  });

  // ---------- disputes ----------
  app.get('/api/disputes', async (req, res) => {
    const db = await getDb();
    let sql = `SELECT d.*, c.name AS customer_name, c.code AS customer_code, i.invoice_no,
                      u.name AS created_by_name
               FROM disputes d JOIN customers c ON c.id = d.customer_id
               LEFT JOIN invoices i ON i.id = d.invoice_id
               JOIN users u ON u.id = d.created_by
               WHERE d.org_id = ?`;
    const params = [req.orgId];
    if (req.query.status) { sql += ' AND d.status = ?'; params.push(req.query.status); }
    sql += ' ORDER BY d.status = \'open\' DESC, d.created_at DESC';
    res.json(await db.all(sql, [...params]));
  });

  app.post('/api/disputes', requireWrite, async (req, res) => {
    const db = await getDb();
    const { customer_id, invoice_id, amount, reason_code, description, owner, due_date, evidence_ref } = req.body || {};
    const cust = await db.get('SELECT id FROM customers WHERE id = ? AND org_id = ?', [customer_id, req.orgId]);
    if (!cust) return res.status(400).json({ error: 'Choose a customer.' });
    const amt = toKobo(amount);
    if (amt === null || amt < 0) return res.status(400).json({ error: 'Enter the disputed amount.' });
    const id = (await db.run(`INSERT INTO disputes (org_id, customer_id, invoice_id, amount_kobo, reason_code, description, owner, due_date, evidence_ref, created_by)
       VALUES (?,?,?,?,?,?,?,?,?,?)` + ' RETURNING id', [req.orgId, cust.id, invoice_id || null, amt, reason_code || 'other', String(description || ''), String(owner || ''),
      due_date ? String(due_date).slice(0, 10) : null, String(evidence_ref || ''), req.user.id])).id;
    await audit(req.orgId, req.user.id, 'dispute.created', 'dispute', id, { customer_id, amount_kobo: amt, reason_code });
    res.json({ ok: true, id });
  });

  app.patch('/api/disputes/:id', requireWrite, async (req, res) => {
    const db = await getDb();
    const d = await db.get('SELECT * FROM disputes WHERE id = ? AND org_id = ?', [req.params.id, req.orgId]);
    if (!d) return res.status(404).json({ error: 'Dispute not found.' });
    const { status, owner, description, due_date, amount } = req.body || {};
    if (status && !['open', 'resolved', 'escalated'].includes(status)) return res.status(400).json({ error: 'Invalid status.' });
    await db.run(`UPDATE disputes SET status=COALESCE(?,status), owner=COALESCE(?,owner), description=COALESCE(?,description),
       due_date=COALESCE(?,due_date), amount_kobo=COALESCE(?,amount_kobo), updated_at=datetime('now') WHERE id=?`, [status ?? null, owner ?? null, description ?? null, due_date ? String(due_date).slice(0, 10) : null,
      amount !== undefined ? toKobo(amount) : null, d.id]);
    await audit(req.orgId, req.user.id, 'dispute.updated', 'dispute', d.id, { status: status || d.status });
    res.json({ ok: true });
  });

  // ---------- home / reports ----------
  app.get('/api/home', async (req, res) => {
    const db = await getDb();
    const invs = await openInvoices(req.orgId);
    const totalOpen = invs.reduce((s, i) => s + i.open_kobo, 0);
    const overdue = invs.filter((i) => i.days_overdue > 0).reduce((s, i) => s + i.open_kobo, 0);
    const credits = await db.all(`SELECT t.id, t.txn_date, t.amount_kobo, t.payer_name, t.reference, t.narration,
              (SELECT COALESCE(SUM(CASE x.status WHEN 'approved' THEN x.amount_kobo WHEN 'reversed' THEN -x.amount_kobo ELSE 0 END),0)
               FROM allocations x WHERE x.bank_txn_id=t.id) AS applied
       FROM bank_transactions t WHERE t.org_id = ? AND t.voided = 0`, [req.orgId]);
    const unapplied = credits.filter((t) => t.amount_kobo - t.applied > 0);
    const unappliedTotal = unapplied.reduce((s, t) => s + (t.amount_kobo - t.applied), 0);
    const unappliedOver1Day = unapplied.filter((t) => daysBetween(t.txn_date, today()) > 1);
    const pendingApprovals = await db.get(`SELECT COUNT(*) n, COALESCE(SUM(amount_kobo),0) s FROM allocations WHERE org_id=? AND status='suggested'`, [req.orgId]);
    const tasksDue = await db.get(`SELECT COUNT(*) n FROM collection_tasks WHERE org_id=? AND status='open' AND due_date <= ?`, [req.orgId, today()]);
    const openDisputes = await db.get(`SELECT COUNT(*) n, COALESCE(SUM(amount_kobo),0) s FROM disputes WHERE org_id=? AND status='open'`, [req.orgId]);

    const attention = [];
    for (const t of unappliedOver1Day.slice(0, 10)) {
      attention.push({ kind: 'unapplied_cash', id: t.id, label: `Unapplied credit ₦${naira(t.amount_kobo - t.applied)} from ${t.payer_name || 'unknown payer'}`, detail: `Received ${t.txn_date} · ${daysBetween(t.txn_date, today())} days old`, href: `/workbench?credit=${t.id}` });
    }
    if (pendingApprovals.n > 0) {
      attention.push({ kind: 'pending_approval', id: null, label: `${pendingApprovals.n} suggested allocation(s) awaiting review (₦${naira(pendingApprovals.s)})`, detail: 'Approve, correct or reject in the workbench', href: '/workbench' });
    }
    const overdueTasks = await db.all(`SELECT t.*, c.name FROM collection_tasks t JOIN customers c ON c.id=t.customer_id WHERE t.org_id=? AND t.status='open' AND t.due_date < ? ORDER BY t.due_date LIMIT 5`, [req.orgId, today()]);
    for (const t of overdueTasks) {
      attention.push({ kind: 'task_overdue', id: t.id, label: `Collection task for ${t.name} is overdue`, detail: `Due ${t.due_date} · owner ${t.owner || 'unassigned'}`, href: '/collections' });
    }
    const staleDisputes = await db.all(`SELECT d.*, c.name FROM disputes d JOIN customers c ON c.id=d.customer_id WHERE d.org_id=? AND d.status='open' AND d.due_date IS NOT NULL AND d.due_date < ? ORDER BY d.due_date LIMIT 5`, [req.orgId, today()]);
    for (const d of staleDisputes) {
      attention.push({ kind: 'dispute_overdue', id: d.id, label: `Dispute with ${d.name} past its review date`, detail: `₦${naira(d.amount_kobo)} · ${d.reason_code.replace(/_/g, ' ')}`, href: '/disputes' });
    }

    const lastImport = await db.get(`SELECT filename, committed_at, kind FROM import_batches WHERE org_id=? AND status='committed' ORDER BY committed_at DESC LIMIT 1`, [req.orgId]) || null;
    res.json({
      totals: { open_kobo: totalOpen, overdue_kobo: overdue, unapplied_kobo: unappliedTotal, unapplied_count: unapplied.length, open_invoice_count: invs.length },
      counts: { pending_approvals: pendingApprovals.n, tasks_due: tasksDue.n, open_disputes: openDisputes.n, dispute_value_kobo: openDisputes.s },
      attention, last_import: lastImport, as_of: today(),
    });
  });

  app.get('/api/reports/aging', async (req, res) => {
    const db = await getDb();
    const settings = await db.get('SELECT * FROM settings WHERE org_id = ?', [req.orgId]);
    const buckets = JSON.parse(settings.aging_buckets || '[30,60,90]');
    const invs = await openInvoices(req.orgId);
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

  app.get('/api/reports/cash-trend', async (req, res) => {
    const db = await getDb();
    const from = req.query.from || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const to = req.query.to || today();
    const rows = await db.all(`SELECT txn_date, SUM(amount_kobo) AS received_kobo, COUNT(*) AS credits
       FROM bank_transactions WHERE org_id = ? AND voided = 0 AND txn_date BETWEEN ? AND ?
       GROUP BY txn_date ORDER BY txn_date`, [req.orgId, from, to]);
    res.json({ from, to, rows });
  });

  // ---------- exports ----------
  app.get('/api/exports/allocations.csv', requireReviewer, async (req, res) => {
    const db = await getDb();
    const from = req.query.from || '0000-01-01';
    const to = req.query.to || today();
    const rows = await db.all(`SELECT a.*, t.txn_date, t.reference, t.payer_name, t.narration, ba.name AS account_name,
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
       ORDER BY t.txn_date, a.id`, [req.orgId, from, to]);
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
    await audit(req.orgId, req.user.id, 'export.generated', 'export', '', { kind: 'allocations', from, to, rows: rows.length });
    res.type('text/csv').set('Content-Disposition', 'attachment; filename="allocation-journal.csv"').send(lines.join('\n'));
  });

  app.get('/api/exports/aging.csv', requireReviewer, async (req, res) => {
    const db = await getDb();
    const settings = await db.get('SELECT * FROM settings WHERE org_id = ?', [req.orgId]);
    const buckets = JSON.parse(settings.aging_buckets || '[30,60,90]');
    const invs = await openInvoices(req.orgId);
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
    await audit(req.orgId, req.user.id, 'export.generated', 'export', '', { kind: 'aging', customers: byCustomer.size });
    res.type('text/csv').set('Content-Disposition', 'attachment; filename="receivables-aging.csv"').send(lines.join('\n'));
  });

  app.get('/api/exports/customers/:id/statement.csv', async (req, res) => {
    const db = await getDb();
    const cust = await db.get('SELECT * FROM customers WHERE id = ? AND org_id = ?', [req.params.id, req.orgId]);
    if (!cust) return res.status(404).send('Not found');
    const invs = await db.all('SELECT * FROM invoices WHERE org_id=? AND customer_id=? AND voided=0 ORDER BY invoice_date', [req.orgId, cust.id]);
    const lines = [
      `# Customer statement — ${cust.name} (${cust.code}) — as of ${today()}`,
      'date,type,reference,description,charge_naira,allocated_naira,open_naira',
    ];
    for (const i of invs) {
      const applied = await db.get(`SELECT COALESCE(SUM(CASE status WHEN 'approved' THEN amount_kobo WHEN 'reversed' THEN -amount_kobo ELSE 0 END),0) s
         FROM allocations WHERE invoice_id=?`, [i.id]).s;
      lines.push([i.invoice_date, 'invoice', i.invoice_no, `Order ${i.order_ref || '-'}`, (i.total_kobo / 100).toFixed(2), (applied / 100).toFixed(2), ((i.total_kobo - applied) / 100).toFixed(2)].join(','));
    }
    await audit(req.orgId, req.user.id, 'export.generated', 'export', '', { kind: 'statement', customer: cust.code });
    res.type('text/csv').set('Content-Disposition', `attachment; filename="statement-${cust.code}.csv"`).send(lines.join('\n'));
  });

  // ---------- audit ----------
  app.get('/api/audit', requireReviewer, async (req, res) => {
    const db = await getDb();
    const limit = Math.min(parseInt(req.query.limit, 10) || 200, 1000);
    res.json(await db.all(`SELECT a.*, u.name AS actor_name FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
       WHERE a.org_id = ? ORDER BY a.id DESC LIMIT ?`, [req.orgId, limit]));
  });

  // ---------- data handling ----------
  app.post('/api/admin/schedule-deletion', async (req, res) => {
    const db = await getDb();
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Only an administrator can schedule deletion.' });
    await db.run(`UPDATE orgs SET deletion_scheduled_at = ? WHERE id = ?`, [nowIso(), req.orgId]);
    await audit(req.orgId, req.user.id, 'org.deletion_scheduled', 'org', req.orgId, {});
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