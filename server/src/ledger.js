import { getDb } from './db.js';
import { today, daysBetween } from './util.js';

// Derived open balance: total - approved allocations - credit notes matched to the invoice.
const APPLIED_SQL = `COALESCE((SELECT SUM(CASE a.status WHEN 'approved' THEN a.amount_kobo WHEN 'reversed' THEN -a.amount_kobo ELSE 0 END)
                 FROM allocations a`;

export async function invoiceOpen(invoiceId) {
  const db = await getDb();
  const row = await db.get(
    `SELECT i.total_kobo,
       ${APPLIED_SQL} WHERE a.invoice_id = i.id), 0) AS applied,
       COALESCE((SELECT SUM(cn.amount_kobo) FROM credit_notes cn
                 WHERE cn.customer_id = i.customer_id AND cn.voided = 0
                   AND upper(replace(cn.against_invoice_no,'-','')) = upper(replace(i.invoice_no,'-',''))
                   AND cn.against_invoice_no != ''), 0) AS noted
     FROM invoices i WHERE i.id = ?`,
    [invoiceId]
  );
  if (!row) return 0;
  return Math.max(0, row.total_kobo - row.applied - row.noted);
}

export async function openInvoices(orgId, customerId = null) {
  const db = await getDb();
  const base = `SELECT i.*, c.name AS customer_name, c.code AS customer_code, c.terms_days, c.payer_aliases
                FROM invoices i JOIN customers c ON c.id = i.customer_id
                WHERE i.org_id = ? AND i.voided = 0`;
  const rows = customerId
    ? await db.all(`${base} AND i.customer_id = ? ORDER BY i.due_date`, [orgId, customerId])
    : await db.all(`${base} ORDER BY i.due_date LIMIT 5000`, [orgId]);

  const out = [];
  for (const r of rows) {
    const applied = (await db.get(
      `SELECT COALESCE(SUM(CASE status WHEN 'approved' THEN amount_kobo WHEN 'reversed' THEN -amount_kobo ELSE 0 END),0) AS s
       FROM allocations WHERE invoice_id = ?`,
      [r.id]
    )).s;
    const noted = (await db.get(
      `SELECT COALESCE(SUM(amount_kobo),0) AS s FROM credit_notes
       WHERE customer_id = ? AND voided = 0 AND against_invoice_no != ''
         AND upper(replace(against_invoice_no,'-','')) = upper(replace(?,'-',''))`,
      [r.customer_id, r.invoice_no]
    )).s;
    const open_kobo = Math.max(0, r.total_kobo - applied - noted);
    if (open_kobo <= 0) continue;
    out.push({
      ...r,
      applied_kobo: applied,
      credit_notes_kobo: noted,
      open_kobo,
      days_overdue: daysBetween(r.due_date, today()),
    });
  }
  return out;
}

export async function creditRemaining(txnId) {
  const db = await getDb();
  const t = await db.get('SELECT amount_kobo FROM bank_transactions WHERE id = ?', [txnId]);
  if (!t) return 0;
  const applied = (await db.get(
    `SELECT COALESCE(SUM(CASE status WHEN 'approved' THEN amount_kobo WHEN 'reversed' THEN -amount_kobo ELSE 0 END),0) AS s
     FROM allocations WHERE bank_txn_id = ?`,
    [txnId]
  )).s;
  return t.amount_kobo - applied;
}

export function agingBuckets(openKobo, dueDate, buckets = [30, 60, 90]) {
  const overdue = daysBetween(dueDate, today());
  const out = { current: 0 };
  let prev = 0;
  for (const b of buckets) {
    if (overdue > prev && overdue <= b) out[`b_${prev + 1}_${b}`] = openKobo;
    prev = b;
  }
  if (overdue > prev) out.over_90 = openKobo;
  return out;
}
