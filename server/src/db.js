// Data layer with two interchangeable backends:
//   - Postgres  (DATABASE_URL set — Supabase, Neon, Render, any Postgres)
//   - SQLite    (default — local dev, tests, single-box installs)
//
// The rest of the app talks to one async interface:
//   await db.get(sql, params)   -> one row or undefined
//   await db.all(sql, params)   -> array of rows
//   await db.run(sql, params)   -> { id, changes }   (id from RETURNING id)
//   await db.tx(async (t) => …) -> runs fn inside a transaction; t has get/all/run
//   await db.exec(sql)          -> DDL
//
// SQL is written in SQLite dialect and translated for Postgres by `toPg()`.
// INSERTs that need the new id end with `RETURNING id`, which both engines support.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);

const MODE = process.env.PGLITE ? 'pglite'
  : process.env.DATABASE_URL ? 'pg'
    : 'sqlite';

// ---------------------------------------------------------------------------
// Schema — SQLite dialect, translated for Postgres
// ---------------------------------------------------------------------------
const SCHEMA = `
CREATE TABLE IF NOT EXISTS orgs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  deletion_scheduled_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','finance_reviewer','finance_operator','sales_readonly','auditor')),
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS branches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL,
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS bank_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL,
  bank TEXT NOT NULL DEFAULT '',
  account_masked TEXT NOT NULL DEFAULT '',
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  payer_aliases TEXT NOT NULL DEFAULT '',
  terms_days INTEGER NOT NULL DEFAULT 30,
  branch_id INTEGER REFERENCES branches(id),
  territory TEXT NOT NULL DEFAULT '',
  sales_owner TEXT NOT NULL DEFAULT '',
  credit_limit_kobo INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (org_id, code)
);

CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  batch_id INTEGER,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  invoice_no TEXT NOT NULL,
  invoice_date TEXT NOT NULL,
  due_date TEXT NOT NULL,
  total_kobo INTEGER NOT NULL,
  branch_id INTEGER REFERENCES branches(id),
  sales_owner TEXT NOT NULL DEFAULT '',
  order_ref TEXT NOT NULL DEFAULT '',
  voided INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (org_id, customer_id, invoice_no)
);

CREATE TABLE IF NOT EXISTS credit_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  batch_id INTEGER,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  credit_note_no TEXT NOT NULL,
  note_date TEXT NOT NULL,
  amount_kobo INTEGER NOT NULL,
  against_invoice_no TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  voided INTEGER NOT NULL DEFAULT 0,
  UNIQUE (org_id, customer_id, credit_note_no)
);

CREATE TABLE IF NOT EXISTS import_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  kind TEXT NOT NULL CHECK (kind IN ('invoices','bank','customers','credit_notes')),
  filename TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','committed','voided')),
  file_path TEXT NOT NULL DEFAULT '',
  mapping_json TEXT NOT NULL DEFAULT '',
  rows_total INTEGER NOT NULL DEFAULT 0,
  rows_accepted INTEGER NOT NULL DEFAULT 0,
  rows_rejected INTEGER NOT NULL DEFAULT 0,
  uploaded_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  committed_at TEXT,
  voided_at TEXT,
  voided_by INTEGER
);
CREATE INDEX IF NOT EXISTS idx_batches_fp ON import_batches (org_id, sha256);

CREATE TABLE IF NOT EXISTS bank_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  batch_id INTEGER NOT NULL REFERENCES import_batches(id),
  bank_account_id INTEGER NOT NULL REFERENCES bank_accounts(id),
  txn_date TEXT NOT NULL,
  value_date TEXT,
  amount_kobo INTEGER NOT NULL,
  payer_name TEXT NOT NULL DEFAULT '',
  narration TEXT NOT NULL DEFAULT '',
  reference TEXT NOT NULL DEFAULT '',
  row_fp TEXT NOT NULL,
  voided INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (org_id, bank_account_id, row_fp)
);

CREATE TABLE IF NOT EXISTS allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  bank_txn_id INTEGER NOT NULL REFERENCES bank_transactions(id),
  invoice_id INTEGER NOT NULL REFERENCES invoices(id),
  amount_kobo INTEGER NOT NULL CHECK (amount_kobo > 0),
  status TEXT NOT NULL DEFAULT 'suggested' CHECK (status IN ('suggested','approved','rejected','reversed')),
  note TEXT NOT NULL DEFAULT '',
  prepared_by INTEGER NOT NULL REFERENCES users(id),
  approved_by INTEGER REFERENCES users(id),
  approved_at TEXT,
  reversal_of INTEGER REFERENCES allocations(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_alloc_txn ON allocations (bank_txn_id);
CREATE INDEX IF NOT EXISTS idx_alloc_inv ON allocations (invoice_id);

CREATE TABLE IF NOT EXISTS disputes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  invoice_id INTEGER REFERENCES invoices(id),
  amount_kobo INTEGER NOT NULL DEFAULT 0,
  reason_code TEXT NOT NULL DEFAULT 'other' CHECK (reason_code IN
    ('short_delivery','price_promo','returns','missing_po','pending_credit_note','invoice_discrepancy','wrong_payer','other')),
  description TEXT NOT NULL DEFAULT '',
  owner TEXT NOT NULL DEFAULT '',
  due_date TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','escalated')),
  evidence_ref TEXT NOT NULL DEFAULT '',
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS collection_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  kind TEXT NOT NULL DEFAULT 'follow_up' CHECK (kind IN ('follow_up','promise','call','visit')),
  owner TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL,
  promised_amount_kobo INTEGER NOT NULL DEFAULT 0,
  promised_date TEXT,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','cancelled')),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  body TEXT NOT NULL,
  author_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  actor_id INTEGER,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL DEFAULT '',
  entity_id TEXT NOT NULL DEFAULT '',
  meta TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_org ON audit_log (org_id, id);

CREATE TABLE IF NOT EXISTS settings (
  org_id INTEGER PRIMARY KEY REFERENCES orgs(id),
  dual_approval_threshold_kobo INTEGER NOT NULL DEFAULT 100000000,
  aging_buckets TEXT NOT NULL DEFAULT '[30,60,90]',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

// ---------------------------------------------------------------------------
// SQLite dialect -> Postgres
// ---------------------------------------------------------------------------
export function toPg(sql) {
  return sql
    // same 'YYYY-MM-DD HH:MM:SS' text shape the app compares against
    .replace(/datetime\('now'\)/gi, "to_char(now(),'YYYY-MM-DD HH24:MI:SS')")
    .replace(/json_each\(\?\)/gi, 'jsonb_array_elements_text(?::jsonb)')
    .replace(/INTEGER PRIMARY KEY AUTOINCREMENT/gi, 'BIGSERIAL PRIMARY KEY')
 // Naira amounts are stored in kobo and routinely exceed int4 (2.1bn kobo = ₦21m)
 .replace(/\bINTEGER\b/gi, 'BIGINT');
}

// `?` placeholders -> `$1, $2, …`
export function toPgParams(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

// ---------------------------------------------------------------------------
// SQLite backend
// ---------------------------------------------------------------------------
function makeSqlite() {
  const Database = require_('better-sqlite3');
  const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const raw = new Database(path.join(DATA_DIR, 'receivables.db'));
  raw.pragma('journal_mode = WAL');
  raw.pragma('foreign_keys = ON');
  raw.exec(SCHEMA);

  const api = {
    async get(sql, params = []) { return raw.prepare(sql).get(...params); },
    async all(sql, params = []) { return raw.prepare(sql).all(...params); },
    async run(sql, params = []) {
      const stmt = raw.prepare(sql);
      // RETURNING id makes the statement a query, not a run
      if (/returning\s+id\s*$/i.test(sql.trim())) {
        const row = stmt.get(...params);
        return { id: row ? row.id : undefined, changes: row ? 1 : 0 };
      }
      const r = stmt.run(...params);
      return { id: r.lastInsertRowid, changes: r.changes };
    },
    async exec(sql) { raw.exec(sql); },
  };

  return {
    kind: 'sqlite',
    ...api,
    async tx(fn) {
      raw.exec('BEGIN');
      try {
        const out = await fn(api);
        raw.exec('COMMIT');
        return out;
      } catch (e) {
        try { raw.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw e;
      }
    },
    async ready() {},
    async close() { raw.close(); },
  };
}

// ---------------------------------------------------------------------------
// Postgres backend (real server via `pg`, or PGlite for tests)
// ---------------------------------------------------------------------------
function makePgLike(kind, runner) {
  // runner: { query(sql, params) -> {rows}, exec(sql), begin(), commit(), rollback(), end() }
  const api = {
    async get(sql, params = []) {
      const { rows } = await runner.query(toPgParams(toPg(sql)), params);
      return rows[0];
    },
    async all(sql, params = []) {
      const { rows } = await runner.query(toPgParams(toPg(sql)), params);
      return rows;
    },
    async run(sql, params = []) {
      const text = toPgParams(toPg(sql));
      const { rows } = await runner.query(text, params);
      if (/returning\s+id\s*$/i.test(sql.trim())) {
        return { id: rows[0] ? rows[0].id : undefined, changes: rows.length };
      }
      return { id: undefined, changes: rows.length };
    },
    async exec(sql) { await runner.exec(toPg(sql)); },
  };

  return {
    kind,
    ...api,
    async tx(fn) {
      await runner.begin();
      try {
        const out = await fn(api);
        await runner.commit();
        return out;
      } catch (e) {
        try { await runner.rollback(); } catch { /* connection may be gone */ }
        throw e;
      }
    },
    async ready() { await runner.exec(toPg(SCHEMA)); },
    async close() { await runner.end(); },
  };
}

function makePg() {
  const { Pool } = require_('pg');
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.PGSSL === '0' ? false : { rejectUnauthorized: false },
    max: Number(process.env.PG_POOL_MAX || 5),
  });
  // Transactions need one dedicated client; everything else uses the pool.
  let txClient = null;
  const runner = {
    async query(sql, params) {
      const c = txClient || pool;
      return c.query(sql, params);
    },
    async exec(sql) { await (txClient || pool).query(sql); },
    async begin() { txClient = await pool.connect(); await txClient.query('BEGIN'); },
    async commit() { await txClient.query('COMMIT'); txClient.release(); txClient = null; },
    async rollback() { await txClient.query('ROLLBACK'); txClient.release(); txClient = null; },
    async end() { await pool.end(); },
  };
  return makePgLike('pg', runner);
}

async function makePglite() {
  const { PGlite } = require_('@electric-sql/pglite');
  const pg = await PGlite.create();
  const runner = {
    async query(sql, params) { return pg.query(sql, params); },
    async exec(sql) { await pg.exec(sql); },
    async begin() { await pg.exec('BEGIN'); },
    async commit() { await pg.exec('COMMIT'); },
    async rollback() { await pg.exec('ROLLBACK'); },
    async end() { await pg.close(); },
  };
  return makePgLike('pglite', runner);
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------
export const db = MODE === 'sqlite' ? makeSqlite() : null;
let pgDbPromise = null;

/** Resolve the active backend (Postgres backends initialise asynchronously). */
export async function getDb() {
  if (db) return db;
  if (!pgDbPromise) {
    pgDbPromise = (async () => {
      const inst = MODE === 'pglite' ? await makePglite() : makePg();
      await inst.ready();
      return inst;
    })();
  }
  return pgDbPromise;
}

export const dbMode = MODE;

export function nowIso() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

export async function audit(orgId, actorId, action, entityType = '', entityId = '', meta = {}) {
  const d = await getDb();
  await d.run(
    `INSERT INTO audit_log (org_id, actor_id, action, entity_type, entity_id, meta) VALUES (?,?,?,?,?,?)`,
    [orgId, actorId, action, entityType, String(entityId), JSON.stringify(meta)]
  );
}
