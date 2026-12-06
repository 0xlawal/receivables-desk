export function naira(kobo) {
  if (kobo === null || kobo === undefined) return '—';
  const n = kobo / 100;
  const s = n.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `₦${s}`;
}

export function nairaInput(kobo) {
  if (kobo === null || kobo === undefined) return '';
  return (kobo / 100).toFixed(2);
}

export function toKobo(nairaStr) {
  const n = parseFloat(String(nairaStr).replace(/[₦,\s]/g, ''));
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

export function fmtDate(d) {
  if (!d) return '—';
  return String(d).slice(0, 10);
}

export function daysLate(dueDate) {
  if (!dueDate) return 0;
  const today = new Date().toISOString().slice(0, 10);
  return Math.round((new Date(today) - new Date(dueDate)) / 86400000);
}