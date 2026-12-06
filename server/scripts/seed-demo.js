// Dev-only demo seed. NEVER run against a production database.
// Creates a demo organisation with realistic Nigerian FMCG distributor data
// so the product can be evaluated without fake in-app content.
import fs from 'node:fs';
import path from 'node:path';
import { db, audit } from '../src/db.js';
import { hashPassword } from '../src/auth.js';
import { storeUpload, parseFile, autoMap, commitBatch } from '../src/importService.js';

const DATA = `customer_code,customer_name,payer_aliases,terms_days,territory,sales_owner,credit_limit
C001,Lagos Fresh Stores Ltd,"LAGOS FRESH;LFRESH",14,Lagos,Tunde,5000000
C002,Kano Grain Merchants,KANO GRAIN,30,North-West,Bala,2000000
C003,Abuja Pantry Supplies,ABUJA PANTRY;APANTRY,21,FCT,Chidi,3000000
`;

const INVOICES = `customer_code,invoice_no,invoice_date,due_date,total,order_ref
C001,INV-1001,2026-11-01,2026-11-15,500000.00,PO-77
C001,INV-1002,2026-11-05,2026-11-19,700000.00,PO-81
C001,INV-1003,2026-11-08,2026-11-22,600000.00,PO-90
C002,INV-2001,2026-11-02,2026-12-02,250000.00,PO-12
C003,INV-3001,2026-11-10,2026-12-01,420000.00,PO-33
C003,INV-3002,2026-11-12,2026-12-03,180000.00,PO-35
`;

const STATEMENT = `date,amount,payer_name,narration,reference,bank_account
2026-11-20,500000.00,Lagos Fresh Stores Ltd,Payment for INV-1001,TRF-9931,Main Current
2026-11-21,1300000.00,LFRESH,Combined remittance Nov,TRF-9944,Main Current
2026-11-22,250000.00,Kano Grain Merchants,INV-2001 settlement,TRF-9950,Main Current
2026-11-25,420000.00,Unknown Payer Ltd,transfer,TRF-9961,Main Current
`;

const orgName = 'Demo Distributors Ltd';
const email = 'demo@distributors.ng';
const password = 'demo-pass-1234';

const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
if (existing) {
  console.log('Demo data already seeded (demo@distributors.ng exists). Nothing to do.');
  process.exit(0);
}

const orgId = db.prepare('INSERT INTO orgs (name) VALUES (?)').run(orgName).lastInsertRowid;
const userId = db.prepare(
  `INSERT INTO users (org_id, name, email, role, password_hash) VALUES (?,?,?,'admin',?)`
).run(orgId, 'Demo Admin', email, hashPassword(password)).lastInsertRowid;
db.prepare('INSERT INTO settings (org_id) VALUES (?)').run(orgId);
db.prepare(`INSERT INTO branches (org_id, name) VALUES (?,?)`).run(orgId, 'Lagos Main Depot');
db.prepare(`INSERT INTO bank_accounts (org_id, name, bank, account_masked) VALUES (?,?,?,?)`)
  .run(orgId, 'Main Current', 'GTB', '***0431');
audit(orgId, userId, 'org.created', 'org', orgId, { seeded: true });

const tmp = path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'seed-tmp');
fs.mkdirSync(tmp, { recursive: true });

function imp(kind, name, content) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, content);
  const stored = storeUpload(file, orgId, name, kind, userId);
  if (stored.error) throw new Error(stored.error);
  const { headers } = parseFile(stored.filePath);
  db.prepare('UPDATE import_batches SET mapping_json = ? WHERE id = ?')
    .run(JSON.stringify(autoMap(kind, headers)), stored.batchId);
  const res = commitBatch(stored.batchId, orgId, userId);
  if (res.error) throw new Error(res.error);
  console.log(`${kind}: ${res.counts.accepted} accepted, ${res.counts.rejected} rejected`);
}

imp('customers', 'seed-customers.csv', DATA);
imp('invoices', 'seed-invoices.csv', INVOICES);
imp('bank', 'seed-statement.csv', STATEMENT);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nDemo workspace ready. Sign in: ${email} / ${password}`);