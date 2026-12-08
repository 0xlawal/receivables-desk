import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as XLSX from 'xlsx';
import { getDb, audit } from './db.js';
import { toKobo, normHeader, parseDate, normName, normRef } from './util.js';

export const KINDS = ['invoices', 'bank', 'customers', 'credit_notes'];

const HEADER_ALIASES = {
  invoices: {
    customer_code: ['customercode', 'customer', 'code', 'custcode', 'debtorcode'],
    customer_name: ['customername', 'customer'],
    invoice_no: ['invoiceno', 'invoicenumber', 'invno', 'billno', 'documentno'],
    invoice_date: ['invoicedate', 'date', 'invdate', 'billdate'],
    due_date: ['duedate', 'paymentdue', 'due'],
    total: ['total', 'amount', 'invoicetotal', 'totalamount', 'value', 'grossamount', 'netamount'],
    credit_notes: ['creditnotes', 'creditnote', 'credits', 'deductions'],
    branch: ['branch', 'depot', 'location'],
    sales_owner: ['salesowner', 'owner', 'salesrep', 'rep', 'salesperson'],
    order_ref: ['orderref', 'order', 'orderno', 'deliverynote', 'podref', 'waybill'],
  },
  bank: {
    bank_account: ['bankaccount', 'account', 'accountname'],
    date: ['date', 'valuedate', 'trandate', 'txndate', 'postingdate'],
    value_date: ['valuedate'],
    amount: ['amount', 'credit', 'deposit', 'nairaamount', 'transactionamount'],
    payer_name: ['payername', 'payer', 'sender', 'accountname2', 'name', 'customername', 'from'],
    narration: ['narration', 'description', 'particulars', 'details', 'remarks'],
    reference: ['reference', 'ref', 'transref', 'teller', 'sessionid', 'narrativereference'],
  },
  customers: {
    customer_code: ['customercode', 'code', 'custcode'],
    customer_name: ['customername', 'name'],
    payer_aliases: ['payeraliases', 'aliases', 'banknames'],
    terms_days: ['termsdays', 'terms', 'paymentterms'],
    branch: ['branch', 'depot'],
    territory: ['territory', 'region', 'area'],
    sales_owner: ['salesowner', 'owner', 'salesrep'],
    credit_limit: ['creditlimit', 'limit'],
  },
  credit_notes: {
    customer_code: ['customercode', 'code'],
    credit_note_no: ['creditnoteno', 'noteno', 'cnno', 'creditnote'],
    date: ['date', 'notedate', 'cn_date'],
    amount: ['amount', 'value', 'total'],
    against_invoice_no: ['againstinvoiceno', 'invoiceno', 'againstinvoice', 'applyto'],
    reason: ['reason', 'remarks', 'note'],
  },
};

export function parseFile(filePath) {
  const buf = fs.readFileSync(filePath);
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: false });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  if (!sheet) return { headers: [], rows: [] };
  const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '' });
  if (!aoa.length) return { headers: [], rows: [] };
  // find header row: first row where >= 2 cells are non-empty
  let headerIdx = 0;
  for (let i = 0; i < Math.min(aoa.length, 10); i++) {
    const nonEmpty = aoa[i].filter((c) => String(c).trim() !== '').length;
    if (nonEmpty >= 2) { headerIdx = i; break; }
  }
  const headers = aoa[headerIdx].map((h) => String(h).trim());
  const rows = aoa.slice(headerIdx + 1)
    .filter((r) => r.some((c) => String(c).trim() !== ''))
    .map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ''])));
  return { headers, rows };
}

export function autoMap(kind, headers) {
  const aliases = HEADER_ALIASES[kind];
  const mapping = {};
  const used = new Set();
  for (const [field, alts] of Object.entries(aliases)) {
    for (const h of headers) {
      if (used.has(h)) continue;
      const nh = normHeader(h);
      if (alts.includes(nh)) { mapping[field] = h; used.add(h); break; }
    }
  }
  // relaxed pass: contains-match for amount/date
  for (const [field, alts] of Object.entries(aliases)) {
    if (mapping[field]) continue;
    for (const h of headers) {
      if (used.has(h)) continue;
      const nh = normHeader(h);
      if (alts.some((a) => nh.includes(a) || a.includes(nh))) { mapping[field] = h; used.add(h); break; }
    }
  }
  return mapping;
}

function get(row, mapping, field) {
  const h = mapping[field];
  if (!h) return '';
  return String(row[h] ?? '').trim();
}

// Validate + normalise rows for a batch. Returns { results: [{line, status, error?, data?}], counts }
export async function validateRows(kind, rows, mapping, orgId) {
  const db = await getDb();
  const results = [];
  const seen = new Set();
  // lookup includes inactive customers so a re-import after void updates the row in place
  const customers = Object.fromEntries(
    (await db.all('SELECT * FROM customers WHERE org_id = ?', [orgId])).map((c) => [normName(c.code), c])
  );
  const accounts = Object.fromEntries(
    (await db.all('SELECT * FROM bank_accounts WHERE org_id = ?', [orgId])).map((a) => [normName(a.name), a])
  );
  const branches = Object.fromEntries(
    (await db.all('SELECT * FROM branches WHERE org_id = ?', [orgId])).map((b) => [normName(b.name), b])
  );

  rows.forEach((row, i) => {
    const line = i + 2; // header row = 1
    const fail = (error) => results.push({ line, status: 'rejected', error });
    try {
      if (kind === 'invoices') {
        const code = get(row, mapping, 'customer_code');
        const cust = customers[normName(code)];
        if (!code) return fail('Missing customer code.');
        if (!cust) return fail(`Unknown customer code "${code}" — import the customer master first.`);
        const invoiceNo = get(row, mapping, 'invoice_no');
        if (!invoiceNo) return fail('Missing invoice number.');
        const date = parseDate(get(row, mapping, 'invoice_date'));
        if (!date) return fail('Invalid invoice date.');
        const total = toKobo(get(row, mapping, 'total'));
        if (total === null || total <= 0) return fail('Invalid or non-positive invoice total.');
        const due = parseDate(get(row, mapping, 'due_date')) || date;
        const fp = `${cust.id}|${normRef(invoiceNo)}`;
        if (seen.has(fp)) return fail(`Duplicate invoice ${invoiceNo} within this file.`);
        seen.add(fp);
        const branchName = get(row, mapping, 'branch');
        results.push({
          line, status: 'ok',
          data: {
            customer_id: cust.id, invoice_no: invoiceNo, invoice_date: date, due_date: due,
            total_kobo: total,
            branch_id: branchName && branches[normName(branchName)] ? branches[normName(branchName)].id : null,
            sales_owner: get(row, mapping, 'sales_owner'),
            order_ref: get(row, mapping, 'order_ref'),
          },
        });
        return;
      }
      if (kind === 'bank') {
        const accName = get(row, mapping, 'bank_account');
        const acc = accounts[normName(accName)];
        if (!accName) return fail('Missing bank account.');
        if (!acc) return fail(`Unknown bank account "${accName}" — add it in Settings first.`);
        const date = parseDate(get(row, mapping, 'date'));
        if (!date) return fail('Invalid transaction date.');
        const amount = toKobo(get(row, mapping, 'amount'));
        if (amount === null) return fail('Invalid amount.');
        if (amount <= 0) return fail('Debits and zero-amount rows are not imported in v1.');
        const payer = get(row, mapping, 'payer_name');
        const ref = get(row, mapping, 'reference');
        const narration = get(row, mapping, 'narration');
        const fp = `${acc.id}|${date}|${amount}|${normName(payer)}|${normRef(ref)}`;
        if (seen.has(fp)) return fail('Duplicate row within this file.');
        seen.add(fp);
        results.push({
          line, status: 'ok',
          data: {
            bank_account_id: acc.id, txn_date: date, value_date: parseDate(get(row, mapping, 'value_date')),
            amount_kobo: amount, payer_name: payer, narration, reference: ref, row_fp: fp,
          },
        });
        return;
      }
      if (kind === 'customers') {
        const code = get(row, mapping, 'customer_code');
        const name = get(row, mapping, 'customer_name');
        if (!code) return fail('Missing customer code.');
        if (!name) return fail('Missing customer name.');
        const fp = normName(code);
        if (seen.has(fp)) return fail(`Duplicate customer code "${code}" within this file.`);
        seen.add(fp);
        const branchName = get(row, mapping, 'branch');
        results.push({
          line, status: 'ok',
          data: {
            code, name,
            payer_aliases: get(row, mapping, 'payer_aliases'),
            terms_days: parseInt(get(row, mapping, 'terms_days'), 10) || 30,
            branch_id: branchName && branches[normName(branchName)] ? branches[normName(branchName)].id : null,
            territory: get(row, mapping, 'territory'),
            sales_owner: get(row, mapping, 'sales_owner'),
            credit_limit_kobo: toKobo(get(row, mapping, 'credit_limit')) || 0,
            existing: customers[fp] ? customers[fp].id : null,
          },
        });
        return;
      }
      if (kind === 'credit_notes') {
        const code = get(row, mapping, 'customer_code');
        const cust = customers[normName(code)];
        if (!code) return fail('Missing customer code.');
        if (!cust) return fail(`Unknown customer code "${code}".`);
        const no = get(row, mapping, 'credit_note_no');
        if (!no) return fail('Missing credit note number.');
        const date = parseDate(get(row, mapping, 'date'));
        if (!date) return fail('Invalid date.');
        const amount = toKobo(get(row, mapping, 'amount'));
        if (amount === null || amount <= 0) return fail('Invalid amount.');
        const fp = `${cust.id}|${normRef(no)}`;
        if (seen.has(fp)) return fail(`Duplicate credit note "${no}" within this file.`);
        seen.add(fp);
        results.push({
          line, status: 'ok',
          data: {
            customer_id: cust.id, credit_note_no: no, note_date: date, amount_kobo: amount,
            against_invoice_no: get(row, mapping, 'against_invoice_no'), reason: get(row, mapping, 'reason'),
          },
        });
        return;
      }
      fail('Unknown import kind.');
    } catch (e) {
      fail(`Parse error: ${e.message}`);
    }
  });

  const accepted = results.filter((r) => r.status === 'ok').length;
  return { results, counts: { total: rows.length, accepted, rejected: results.length - accepted } };
}

// Cross-check duplicates against existing data (after in-file validation).
export async function existingDuplicateCheck(kind, results, orgId) {
  const db = await getDb();
  for (const r of results) {
    if (r.status !== 'ok') continue;
    if (kind === 'invoices') {
      const dup = await db.get(
        `SELECT i.invoice_no FROM invoices i JOIN customers c ON c.id = i.customer_id
         WHERE i.org_id = ? AND c.id = ? AND upper(replace(i.invoice_no,'-','')) = upper(replace(?,'-','')) AND i.voided = 0`,
        [orgId, r.data.customer_id, r.data.invoice_no]
      );
      if (dup) { r.status = 'rejected'; r.error = `Invoice ${r.data.invoice_no} already exists for this customer (batch ${(await existingBatchOfInvoice(orgId, r.data.customer_id, r.data.invoice_no)) || '?'}).`; }
    }
    if (kind === 'bank') {
      const dup = await db.get('SELECT id FROM bank_transactions WHERE org_id = ? AND bank_account_id = ? AND row_fp = ?',
        [orgId, r.data.bank_account_id, r.data.row_fp]);
      if (dup) { r.status = 'rejected'; r.error = 'This bank row already exists (same account, date, amount, payer, reference).'; }
    }
    if (kind === 'credit_notes') {
      const dup = await db.get('SELECT id FROM credit_notes WHERE org_id = ? AND customer_id = ? AND credit_note_no = ?',
        [orgId, r.data.customer_id, r.data.credit_note_no]);
      if (dup) { r.status = 'rejected'; r.error = `Credit note ${r.data.credit_note_no} already exists.`; }
    }
  }
  const accepted = results.filter((r) => r.status === 'ok').length;
  return { total: results.length, accepted, rejected: results.length - accepted };
}

async function existingBatchOfInvoice(orgId, customerId, invoiceNo) {
  const db = await getDb();
  const row = await db.get(
    `SELECT i.batch_id FROM invoices i JOIN customers c ON c.id = i.customer_id
     WHERE i.org_id = ? AND c.id = ? AND upper(replace(i.invoice_no,'-','')) = upper(replace(?,'-',''))`,
    [orgId, customerId, invoiceNo]
  );
  return row ? row.batch_id : null;
}

export async function storeUpload(filePath, orgId, filename, kind, userId) {
  const db = await getDb();
  const buf = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const prior = await db.get(
    `SELECT id, status FROM import_batches WHERE org_id = ? AND sha256 = ? AND status != 'voided'`,
    [orgId, sha256]
  );
  if (prior) {
    return { error: `This exact file was already imported (batch #${prior.id}, status ${prior.status}). Re-importing would duplicate records.` };
  }
  const dir = path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'imports', String(orgId));
  fs.mkdirSync(dir, { recursive: true });
  const stored = path.join(dir, `${sha256}${path.extname(filename).toLowerCase() || ''}`);
  if (!fs.existsSync(stored)) fs.copyFileSync(filePath, stored);
  const info = await db.run(
    `INSERT INTO import_batches (org_id, kind, filename, sha256, status, file_path, uploaded_by)
     VALUES (?, ?, ?, ?, 'pending', ?, ?) RETURNING id`,
    [orgId, kind, filename, sha256, stored, userId]
  );
  return { batchId: info.id, sha256, filePath: stored };
}

export async function commitBatch(batchId, orgId, userId) {
  const db = await getDb();
  const batch = await db.get('SELECT * FROM import_batches WHERE id = ? AND org_id = ?', [batchId, orgId]);
  if (!batch) return { error: 'Batch not found.' };
  if (batch.status !== 'pending') return { error: `Batch is already ${batch.status}.` };
  const mapping = JSON.parse(batch.mapping_json || '{}');
  const { headers, rows } = parseFile(batch.file_path);
  if (!Object.keys(mapping).length) return { error: 'No column mapping saved for this batch.' };
  let { results } = await validateRows(batch.kind, rows, mapping, orgId);
  const counts = await existingDuplicateCheck(batch.kind, results, orgId);

  await db.tx(async (t) => {
    for (const r of results) {
      if (r.status !== 'ok') continue;
      const d = r.data;
      if (batch.kind === 'invoices') {
        await t.run(
          `INSERT INTO invoices (org_id, batch_id, customer_id, invoice_no, invoice_date, due_date, total_kobo, branch_id, sales_owner, order_ref)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [orgId, batchId, d.customer_id, d.invoice_no, d.invoice_date, d.due_date, d.total_kobo, d.branch_id, d.sales_owner, d.order_ref]
        );
      } else if (batch.kind === 'bank') {
        await t.run(
          `INSERT INTO bank_transactions (org_id, batch_id, bank_account_id, txn_date, value_date, amount_kobo, payer_name, narration, reference, row_fp)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [orgId, batchId, d.bank_account_id, d.txn_date, d.value_date, d.amount_kobo, d.payer_name, d.narration, d.reference, d.row_fp]
        );
      } else if (batch.kind === 'customers') {
        // upsert on (org, code): re-importing a customer master updates in place and reactivates.
        const byCode = await t.get('SELECT id FROM customers WHERE org_id = ? AND code = ?', [orgId, d.code]);
        const existingId = d.existing || (byCode ? byCode.id : null);
        if (existingId) {
          await t.run(
            `UPDATE customers SET name=?, payer_aliases=?, terms_days=?, branch_id=COALESCE(?,branch_id), territory=?, sales_owner=?, credit_limit_kobo=?, active=1
             WHERE id = ?`,
            [d.name, d.payer_aliases, d.terms_days, d.branch_id, d.territory, d.sales_owner, d.credit_limit_kobo, existingId]
          );
        } else {
          await t.run(
            `INSERT INTO customers (org_id, code, name, payer_aliases, terms_days, branch_id, territory, sales_owner, credit_limit_kobo)
             VALUES (?,?,?,?,?,?,?,?,?)`,
            [orgId, d.code, d.name, d.payer_aliases, d.terms_days, d.branch_id, d.territory, d.sales_owner, d.credit_limit_kobo]
          );
        }
      } else if (batch.kind === 'credit_notes') {
        await t.run(
          `INSERT INTO credit_notes (org_id, batch_id, customer_id, credit_note_no, note_date, amount_kobo, against_invoice_no, reason)
           VALUES (?,?,?,?,?,?,?,?)`,
          [orgId, batchId, d.customer_id, d.credit_note_no, d.note_date, d.amount_kobo, d.against_invoice_no, d.reason]
        );
      }
    }
    await t.run(
      `UPDATE import_batches SET status='committed', committed_at=datetime('now'),
       rows_total=?, rows_accepted=?, rows_rejected=? WHERE id = ?`,
      [counts.total, counts.accepted, counts.rejected, batchId]
    );
  });
  await audit(orgId, userId, 'import.committed', 'import_batch', batchId, { kind: batch.kind, filename: batch.filename, ...counts });
  return { batch: await db.get('SELECT * FROM import_batches WHERE id = ?', [batchId]), counts };
}

export async function voidBatch(batchId, orgId, userId) {
  const db = await getDb();
  const batch = await db.get('SELECT * FROM import_batches WHERE id = ? AND org_id = ?', [batchId, orgId]);
  if (!batch) return { error: 'Batch not found.' };
  if (batch.status !== 'committed') return { error: 'Only a committed batch can be undone.' };
  if (batch.kind === 'bank') {
    const approved = await db.get(
      `SELECT COUNT(*) AS n FROM allocations a JOIN bank_transactions t ON t.id = a.bank_txn_id
       WHERE t.batch_id = ? AND a.status = 'approved'
         AND a.id NOT IN (SELECT reversal_of FROM allocations WHERE reversal_of IS NOT NULL)`,
      [batchId]
    );
    if (approved.n > 0) {
      return { error: `This batch has ${approved.n} approved allocation(s). Reverse those first — an import cannot be undone over posted approvals.` };
    }
  }
  await db.tx(async (t) => {
    if (batch.kind === 'invoices') await t.run(`UPDATE invoices SET voided = 1 WHERE batch_id = ? AND org_id = ?`, [batchId, orgId]);
    if (batch.kind === 'bank') {
      await t.run('UPDATE allocations SET status = ? WHERE bank_txn_id IN (SELECT id FROM bank_transactions WHERE batch_id = ?) AND status = ? AND org_id = ?',
        ['rejected', batchId, 'suggested', orgId]);
      await t.run('UPDATE bank_transactions SET voided = 1 WHERE batch_id = ? AND org_id = ?', [batchId, orgId]);
    }
    if (batch.kind === 'credit_notes') await t.run('UPDATE credit_notes SET voided = 1 WHERE batch_id = ? AND org_id = ?', [batchId, orgId]);
    await t.run(`UPDATE import_batches SET status='voided', voided_at=datetime('now'), voided_by=? WHERE id = ?`, [userId, batchId]);
  });
  await audit(orgId, userId, 'import.voided', 'import_batch', batchId, { kind: batch.kind, filename: batch.filename });
  return { batch: await db.get('SELECT * FROM import_batches WHERE id = ?', [batchId]) };
}