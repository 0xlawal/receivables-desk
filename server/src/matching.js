import { getDb } from './db.js';
import { openInvoices, creditRemaining } from './ledger.js';
import { normRef, payerMatchesCustomer, exactSubsets, similarity } from './util.js';

// Deterministic, explainable candidate suggestions for one bank credit.
// Never posts anything: the caller stores 'suggested' rows only after human review.
export async function suggestCandidates(orgId, txnId) {
  const db = await getDb();
  const txn = await db.get(
    `SELECT t.*, a.name AS account_name FROM bank_transactions t
     JOIN bank_accounts a ON a.id = t.bank_account_id
     WHERE t.id = ? AND t.org_id = ? AND t.voided = 0`,
    [txnId, orgId]
  );
  if (!txn) return null;

  const remaining = await creditRemaining(txnId);
  const open = (await openInvoices(orgId)).filter((i) => i.open_kobo > 0);
  const refNorm = normRef(txn.reference) + '|' + normRef(txn.narration);
  const candidates = [];

  for (const inv of open) {
    const reasons = [];
    let score = 0;

    // 1. Reference match — decisive signal.
    const invRef = normRef(inv.invoice_no);
    if (invRef.length >= 4 && refNorm.includes(invRef)) {
      reasons.push(`Invoice number "${inv.invoice_no}" appears in the payment reference or narration.`);
      score += 100;
    }

    // 2. Customer identity via payer name / aliases.
    const payer = payerMatchesCustomer(txn.payer_name, { name: inv.customer_name, payer_aliases: inv.payer_aliases });
    if (payer.match) { reasons.push(payer.reason); score += 40; }

    // 3a. Exact single-invoice amount match on remaining credit.
    if (inv.open_kobo === remaining && remaining > 0) {
      reasons.push(`Credit amount equals this invoice's full open balance exactly.`);
      score += 30;
    }

    if (score > 0) {
      candidates.push({
        type: 'invoice', invoice_id: inv.id, invoice_no: inv.invoice_no,
        customer_id: inv.customer_id, customer_name: inv.customer_name, customer_code: inv.customer_code,
        due_date: inv.due_date, days_overdue: inv.days_overdue, open_kobo: inv.open_kobo,
        suggested_amount_kobo: Math.min(inv.open_kobo, remaining),
        score, reasons,
      });
    }
  }

  // 4. Combined remittance: exact subset of one customer's open invoices summing to the credit.
  const byCustomer = new Map();
  for (const inv of open) {
    if (!byCustomer.has(inv.customer_id)) byCustomer.set(inv.customer_id, []);
    byCustomer.get(inv.customer_id).push(inv);
  }
  for (const [custId, invs] of byCustomer) {
    if (invs.length < 2 || invs.length > 6) continue;
    const subsets = exactSubsets(invs, remaining);
    for (const subset of subsets) {
      const already = candidates.some((c) => c.type === 'subset' && c.invoice_ids.includes(subset[0].id));
      if (already) continue;
      const payer = payerMatchesCustomer(txn.payer_name, { name: subset[0].customer_name, payer_aliases: subset[0].payer_aliases });
      const reasons = [
        `${subset.length} open invoices of ${subset[0].customer_name} sum exactly to the credit amount (${subset.map((s) => s.invoice_no).join(' + ')}).`,
      ];
      if (payer.match) reasons.push(payer.reason);
      candidates.push({
        type: 'subset', invoice_ids: subset.map((s) => s.id),
        invoices: subset.map((s) => ({ invoice_id: s.id, invoice_no: s.invoice_no, open_kobo: s.open_kobo, due_date: s.due_date })),
        customer_id: custId, customer_name: subset[0].customer_name, customer_code: subset[0].customer_code,
        suggested_amount_kobo: remaining,
        score: payer.match ? 85 : 60, reasons,
      });
    }
  }

  // 5. Payer-only hints when no customer matched: closest names, for human judgement.
  const closest = [];
  if (!candidates.some((c) => c.reasons.some((r) => r.startsWith('payer')))) {
    for (const inv of open) {
      const sim = similarity(txn.payer_name || txn.narration, inv.customer_name);
      if (sim >= 0.34) closest.push({ customer_id: inv.customer_id, customer_name: inv.customer_name, similarity: Math.round(sim * 100) });
    }
    closest.sort((a, b) => b.similarity - a.similarity);
  }

  candidates.sort((a, b) => b.score - a.score);
  return {
    txn: { ...txn, remaining_kobo: remaining },
    candidates: candidates.slice(0, 20),
    closest_names: closest.slice(0, 5),
  };
}