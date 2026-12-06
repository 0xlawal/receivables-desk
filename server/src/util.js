// Shared helpers: money, normalisation, fuzzy matching, subset-sum.

export function toKobo(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : parseFloat(String(value).replace(/[₦,\s]/g, ''));
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

export function naira(kobo) {
  return (kobo / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function normHeader(h) {
  return String(h || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function normName(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function normRef(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

const STOP = new Set(['ltd', 'limited', 'nig', 'plc', 'company', 'enterprises', 'trading', 'and', 'sons']);

export function tokens(s) {
  return normName(s).split(' ').filter((t) => t && !STOP.has(t));
}

// Token-overlap similarity, 0..1
export function similarity(a, b) {
  const ta = new Set(tokens(a));
  const tb = new Set(tokens(b));
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / Math.min(ta.size, tb.size);
}

export function payerMatchesCustomer(payer, customer) {
  const p = normName(payer);
  if (!p) return { match: false, reason: '' };
  if (p === normName(customer.name)) return { match: true, reason: `payer matches customer name "${customer.name}"` };
  const aliases = (customer.payer_aliases || '').split(';').map(normName).filter(Boolean);
  for (const al of aliases) {
    if (p === al) return { match: true, reason: `payer matches saved alias "${al}"` };
  }
  const sim = similarity(payer, customer.name);
  if (sim >= 0.6) return { match: true, reason: `payer name is ${Math.round(sim * 100)}% similar to "${customer.name}"` };
  for (const al of aliases) {
    const s2 = similarity(p, al);
    if (s2 >= 0.6) return { match: true, reason: `payer name is ${Math.round(s2 * 100)}% similar to alias "${al}"` };
  }
  return { match: false, reason: '' };
}

// All subsets (size 1..maxN) of invoices whose amounts sum exactly to target.
export function exactSubsets(invoices, targetKobo, maxN = 6) {
  const results = [];
  const n = invoices.length;
  if (n > maxN) return results;
  const idx = [...Array(n).keys()];
  const combos = [];
  for (let size = 1; size <= Math.min(maxN, n); size++) {
    // iterative combination generation
    const rec = (start, chosen) => {
      if (chosen.length === size) {
        combos.push([...chosen]);
        return;
      }
      for (let i = start; i < n; i++) rec(i + 1, [...chosen, i]);
    };
    rec(0, []);
  }
  for (const c of combos) {
    let sum = 0;
    for (const i of c) sum += invoices[i].open_kobo;
    if (sum === targetKobo) results.push(c.map((i) => invoices[i]));
  }
  return results;
}

export function parseDate(s) {
  if (!s) return null;
  const str = String(s).trim();
  let m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return str.slice(0, 10);
  m = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (m) {
    const [, d, mo, y] = m;
    const year = y.length === 2 ? (Number(y) > 60 ? 1900 + Number(y) : 2000 + Number(y)) : Number(y);
    return `${year}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  const dt = new Date(str);
  if (!Number.isNaN(dt.getTime())) return dt.toISOString().slice(0, 10);
  return null;
}

export function today() {
  return new Date().toISOString().slice(0, 10);
}

export function daysBetween(a, b) {
  return Math.round((new Date(b) - new Date(a)) / 86400000);
}