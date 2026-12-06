import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-test-'));
process.env.DATA_DIR = TMP;

let app, server, base;

function client() {
  let cookie = '';
  return {
    async call(method, url, body, opts = {}) {
      const headers = { ...(opts.headers || {}) };
      if (cookie) headers.cookie = cookie;
      let payload;
      if (body instanceof FormData) payload = body;
      else if (body !== undefined) {
        headers['content-type'] = 'application/json';
        payload = JSON.stringify(body);
      }
      const res = await fetch(base + url, { method, headers, body: payload });
      const sc = res.headers.getSetCookie?.() || [];
      for (const c of sc) if (c.startsWith('rd_session=')) cookie = c.split(';')[0];
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = text; }
      return { status: res.status, json, text };
    },
    setCookie(c) { cookie = c; },
  };
}

function csvFile(name, content) {
  const fd = new FormData();
  fd.set('file', new Blob([content], { type: 'text/csv' }), name);
  return fd;
}

async function signup(c, org, email) {
  const r = await c.call('POST', '/api/auth/signup', {
    org_name: org, name: 'Test Admin', email, password: 'correct-horse-battery',
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json;
}

async function importFile(c, kind, name, content, commit = true) {
  const fd = csvFile(name, content);
  fd.set('kind', kind);
  const prev = await c.call('POST', '/api/imports/preview', fd);
  assert.equal(prev.status, 200, JSON.stringify(prev.json));
  if (!commit) return prev.json;
  const com = await c.call('POST', `/api/imports/${prev.json.batch.id}/commit`, {});
  assert.equal(com.status, 200, JSON.stringify(com.json));
  return { preview: prev.json, committed: com.json };
}

const CUSTOMERS_CSV = `customer_code,customer_name,payer_aliases,terms_days,territory,sales_owner,credit_limit
C001,Lagos Fresh Stores Ltd,"LAGOS FRESH;LFRESH",14,Lagos,Tunde,50000000
C002,Kano Grain Merchants,KANO GRAIN,30,North,Bala,20000000
`;

const INVOICES_CSV = `customer_code,invoice_no,invoice_date,due_date,total,order_ref
C001,INV-1001,2026-11-01,2026-11-15,500000,PO-77
C001,INV-1002,2026-11-05,2026-11-19,700000,PO-81
C001,INV-1003,2026-11-08,2026-11-22,600000,PO-90
C002,INV-2001,2026-11-02,2026-12-02,250000,PO-12
`;

const BANK_CSV = `date,amount,payer_name,narration,reference, bank_account
2026-11-20,500000.00,Lagos Fresh Stores Ltd,INV-1001 payment,TRF-9931,Main Current
2026-11-21,1300000.00,LFRESH,combined remittance,TRF-9944,Main Current
2026-11-22,250000.00,Kano Grain Merchants,INV-2001,TRF-9950,Main Current
`;

before(async () => {
  const { createApp } = await import('../src/app.js');
  app = createApp();
  await new Promise((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  // give WAL a moment to release file handles on Windows before cleanup
  await new Promise((r) => setTimeout(r, 250));
  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* temp dir; harmless if locked */ }
});

test('signup creates org + admin, login round-trips', async () => {
  const c = client();
  const r = await signup(c, 'Alpha Distributors', 'admin@alpha.test');
  assert.equal(r.user.role, 'admin');
  const me = await c.call('GET', '/api/auth/me');
  assert.equal(me.json.org.name, 'Alpha Distributors');
});

test('full workflow on one tenant', async () => {
  const c = client();
  await signup(c, 'Workflow Org', 'wf@admin.test');
  const acc = await c.call('POST', '/api/bank-accounts', { name: 'Main Current', bank: 'GTB', account_masked: '***0431' });
  assert.equal(acc.status, 200);
  const custRes = await importFile(c, 'customers', 'customers.csv', CUSTOMERS_CSV);
  assert.equal(custRes.committed.counts.accepted, 2);
  const invRes = await importFile(c, 'invoices', 'invoices.csv', INVOICES_CSV);
  assert.equal(invRes.committed.counts.accepted, 4);

  // re-import same file rejected
  const fd = csvFile('invoices.csv', INVOICES_CSV);
  fd.set('kind', 'invoices');
  const dup = await c.call('POST', '/api/imports/preview', fd);
  assert.equal(dup.status, 409);
  assert.match(dup.json.error, /already imported/i);

  // bank import with one in-file duplicate
  const bankWithDup = BANK_CSV + '2026-11-20,500000.00,Lagos Fresh Stores Ltd,INV-1001 payment,TRF-9931,Main Current\n';
  const bankRes = await importFile(c, 'bank', 'stmt.csv', bankWithDup);
  assert.equal(bankRes.committed.counts.accepted, 3);
  assert.equal(bankRes.committed.counts.rejected, 1);

  // workbench: exact reference match suggestion
  const credits = await c.call('GET', '/api/workbench/credits');
  assert.equal(credits.json.length, 3);
  const t1 = credits.json.find((t) => t.reference === 'TRF-9931');
  const cand = await c.call('GET', `/api/workbench/credits/${t1.id}/candidates`);
  const refCand = cand.json.candidates.find((x) => x.invoice_no === 'INV-1001');
  assert.ok(refCand, 'reference candidate exists');
  assert.ok(refCand.reasons.some((r) => r.includes('INV-1001')));

  // allocate + approve (below threshold: default 1,000,000.00 => 100000000 kobo; 500000.00 is below)
  const alloc = await c.call('POST', `/api/workbench/credits/${t1.id}/allocate`, {
    items: [{ invoice_id: refCand.invoice_id, amount_kobo: 50000000 }],
  });
  assert.equal(alloc.status, 200);
  const appr = await c.call('POST', `/api/allocations/${alloc.json.ids[0]}/approve`, {});
  assert.equal(appr.status, 200);

  const cust = (await c.call('GET', '/api/customers')).json.find((x) => x.code === 'C001');
  const invs = (await c.call('GET', `/api/customers/${cust.id}`)).json;
  const inv1001 = invs.invoices.find((i) => i.invoice_no === 'INV-1001');
  assert.equal(inv1001, undefined, 'INV-1001 fully allocated, no longer open');
  assert.equal(cust.open_kobo, 130000000, 'remaining open = 700000+600000');

  // combined remittance subset suggestion
  const t2 = credits.json.find((t) => t.reference === 'TRF-9944');
  const cand2 = await c.call('GET', `/api/workbench/credits/${t2.id}/candidates`);
  const subset = cand2.json.candidates.find((x) => x.type === 'subset');
  assert.ok(subset, 'subset candidate for combined remittance');
  assert.equal(subset.invoices.length, 2);

  // over-allocation guard
  const over = await c.call('POST', `/api/workbench/credits/${t2.id}/allocate`, {
    items: [{ invoice_id: subset.invoices[0].invoice_id, amount_kobo: 99999999999 }],
  });
  assert.equal(over.status, 400);

  // reverse flow
  const rev = await c.call('POST', `/api/allocations/${alloc.json.ids[0]}/reverse`, { note: 'wrong invoice' });
  assert.equal(rev.status, 200);
  const afterRev = (await c.call('GET', `/api/customers/${cust.id}`)).json;
  assert.ok(afterRev.invoices.some((i) => i.invoice_no === 'INV-1001'), 'INV-1001 open again after reversal');
  const allocs = (await c.call('GET', '/api/allocations?status=reversed')).json;
  assert.equal(allocs.length, 1);

  // exports cite batches
  const exp = await c.call('GET', '/api/exports/aging.csv');
  assert.match(exp.text, /^# Receivables aging/);
  const expAlloc = await c.call('GET', '/api/exports/allocations.csv');
  assert.match(expAlloc.text, /source import batches:/);

  // audit trail has the important events
  const auditRows = (await c.call('GET', '/api/audit?limit=500')).json;
  const actions = auditRows.map((a) => a.action);
  for (const needed of ['import.committed', 'allocation.suggested', 'allocation.approved', 'allocation.reversed', 'export.generated']) {
    assert.ok(actions.includes(needed), `audit contains ${needed}`);
  }
});

test('dual approval blocks self-approval above threshold', async () => {
  const c = client();
  await signup(c, 'Dual Org', 'dual@admin.test');
  await c.call('POST', '/api/bank-accounts', { name: 'Main Current' });
  await importFile(c, 'customers', 'c.csv', CUSTOMERS_CSV);
  await importFile(c, 'invoices', 'i.csv', INVOICES_CSV);
  await importFile(c, 'bank', 'b.csv', BANK_CSV);
  await c.call('PUT', '/api/settings', { dual_approval_threshold_kobo: 1000 }); // 10 naira — everything needs two people
  const credits = (await c.call('GET', '/api/workbench/credits')).json;
  const t1 = credits.find((t) => t.reference === 'TRF-9931');
  const cand = await c.call('GET', `/api/workbench/credits/${t1.id}/candidates`);
  const refCand = cand.json.candidates.find((x) => x.invoice_no === 'INV-1001');
  const alloc = await c.call('POST', `/api/workbench/credits/${t1.id}/allocate`, {
    items: [{ invoice_id: refCand.invoice_id, amount_kobo: 50000000 }],
  });
  const self = await c.call('POST', `/api/allocations/${alloc.json.ids[0]}/approve`, {});
  assert.equal(self.status, 403);
  assert.match(self.json.error, /second authorised person/i);

  // second reviewer approves
  await c.call('POST', '/api/users', { name: 'Second Reviewer', email: 'rev2@alpha.test', password: 'correct-horse-battery', role: 'finance_reviewer' });
  const c2 = client();
  await c2.call('POST', '/api/auth/login', { email: 'rev2@alpha.test', password: 'correct-horse-battery' });
  const ok = await c2.call('POST', `/api/allocations/${alloc.json.ids[0]}/approve`, {});
  assert.equal(ok.status, 200);
});

test('tenant isolation and read-only roles', async () => {
  const a = client();
  await signup(a, 'Tenant One', 'one@t1.test');
  await a.call('POST', '/api/bank-accounts', { name: 'Acc' });
  await importFile(a, 'customers', 'c.csv', CUSTOMERS_CSV);
  const custList = (await a.call('GET', '/api/customers')).json;
  const custId = custList[0].id;

  const b = client();
  await signup(b, 'Tenant Two', 'two@t2.test');
  const bList = (await b.call('GET', '/api/customers')).json;
  assert.equal(bList.length, 0);
  const crossRead = await b.call('GET', `/api/customers/${custId}`);
  assert.equal(crossRead.status, 404);
  const bImports = (await b.call('GET', '/api/imports')).json;
  assert.equal(bImports.length, 0);

  // read-only role cannot write
  const admin = a;
  await admin.call('POST', '/api/users', { name: 'Sales Sam', email: 'sam@t1.test', password: 'correct-horse-battery', role: 'sales_readonly' });
  const sam = client();
  await sam.call('POST', '/api/auth/login', { email: 'sam@t1.test', password: 'correct-horse-battery' });
  const denied = await sam.call('POST', '/api/collections', { customer_id: custId, due_date: '2026-12-10' });
  assert.equal(denied.status, 403);
  const readOk = await sam.call('GET', '/api/customers');
  assert.equal(readOk.status, 200);
});

test('undo import refuses over approved allocations, then works after reversal', async () => {
  const c = client();
  await signup(c, 'Undo Org', 'undo@admin.test');
  await c.call('POST', '/api/bank-accounts', { name: 'Acc' });
  await importFile(c, 'customers', 'c.csv', CUSTOMERS_CSV);
  await importFile(c, 'invoices', 'i.csv', INVOICES_CSV);
  const bank = await importFile(c, 'bank', 'b.csv', 'date,amount,payer_name,narration,reference,bank_account\n2026-11-22,250000.00,Kano Grain Merchants,INV-2001,TRF-9950,Acc\n');
  const batchId = bank.committed.batch.id;
  const blocked = await c.call('POST', `/api/imports/${batchId}/void`, {});
  // no approvals yet -> should succeed
  assert.equal(blocked.status, 200);
  const credits = (await c.call('GET', '/api/workbench/credits')).json;
  assert.equal(credits.length, 0, 'voided bank rows no longer appear');

  // now a batch WITH an approved allocation cannot be undone
  const bank2 = await importFile(c, 'bank', 'b2.csv', 'date,amount,payer_name,narration,reference,bank_account\n2026-11-23,250000.00,Kano Grain Merchants,INV-2001,TRF-9960,Acc\n');
  const credits2 = (await c.call('GET', '/api/workbench/credits')).json;
  const t = credits2[0];
  const cand = await c.call('GET', `/api/workbench/credits/${t.id}/candidates`);
  const inv = cand.json.candidates.find((x) => x.invoice_no === 'INV-2001');
  const alloc = await c.call('POST', `/api/workbench/credits/${t.id}/allocate`, { items: [{ invoice_id: inv.invoice_id, amount_kobo: 25000000 }] });
  await c.call('POST', `/api/allocations/${alloc.json.ids[0]}/approve`, {});
  const blocked2 = await c.call('POST', `/api/imports/${bank2.committed.batch.id}/void`, {});
  assert.equal(blocked2.status, 400);
  assert.match(blocked2.json.error, /approved allocation/i);
  await c.call('POST', `/api/allocations/${alloc.json.ids[0]}/reverse`, { note: 'cleanup' });
  const allowed = await c.call('POST', `/api/imports/${bank2.committed.batch.id}/void`, {});
  assert.equal(allowed.status, 200);
});