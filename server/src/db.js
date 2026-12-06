import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new Database(path.join(DATA_DIR, 'receivables.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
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

-- Append-only. status lifecycle: suggested -> approved | rejected; any approved row can be reversed
-- (a NEW row with status='reversed' and reversal_of set is inserted; the original is never edited).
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
`);

export function nowIso() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

export function audit(orgId, actorId, action, entityType = '', entityId = '', meta = {}) {
  db.prepare(
    `INSERT INTO audit_log (org_id, actor_id, action, entity_type, entity_id, meta) VALUES (?,?,?,?,?,?)`
  ).run(orgId, actorId, action, entityType, String(entityId), JSON.stringify(meta));
}