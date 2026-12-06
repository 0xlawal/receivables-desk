import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-edge-'));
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

before(async () => {
  const { createApp } = await import('../src/app.js');
  app = createApp();
  await new Promise((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => setTimeout(r, 250));
  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* temp dir */ }
});

test('dispute lifecycle: create, update, resolve, overdue surfaces on home', async () => {
  const c = client();
  await signup(c, 'Dispute Org', 'disp@admin.test');
  await c.call('POST', '/api/bank-accounts', { name: 'Acc' });
  await importFile(c, 'customers', 'c.csv', CUSTOMERS_CSV);
  await importFile(c, 'invoices', 'i.csv', INVOICES_CSV);

  const cust = (await c.call('GET', '/api/customers')).json.find((x) => x.code === 'C001');
  const invs = (await c.call('GET', `/api/customers/${cust.id}`)).json;
  const inv = invs.invoices.find((i) => i.invoice_no === 'INV-1002');

  const created = await c.call('POST', '/api/disputes', {
    customer_id: cust.id, invoice_id: inv.id, amount: '50000.00',
    reason_code: 'invoice_discrepancy', description: 'Customer claims damaged goods deduction',
    owner: 'Tunde', due_date: '2020-01-01',
  });
  assert.equal(created.status, 200);
  const id = created.json.id;

  const badAmt = await c.call('POST', '/api/disputes', { customer_id: cust.id, amount: '-5' });
  assert.equal(badAmt.status, 400);
  const badCust = await c.call('POST', '/api/disputes', { customer_id: 999999, amount: '100' });
  assert.equal(badCust.status, 400);

  const list = (await c.call('GET', '/api/disputes')).json;
  const d = list.find((x) => x.id === id);
  assert.ok(d, 'dispute listed');
  assert.equal(d.status, 'open');
  assert.equal(d.customer_name, 'Lagos Fresh Stores Ltd');
  assert.equal(d.invoice_no, 'INV-1002');
  assert.equal(d.amount_kobo, 5000000);

  const badStatus = await c.call('PATCH', `/api/disputes/${id}`, { status: 'closed' });
  assert.equal(badStatus.status, 400);

  const upd = await c.call('PATCH', `/api/disputes/${id}`, { status: 'resolved', owner: 'Bala' });
  assert.equal(upd.status, 200);
  const afterUpd = (await c.call('GET', '/api/disputes?status=resolved')).json.find((x) => x.id === id);
  assert.equal(afterUpd.status, 'resolved');
  assert.equal(afterUpd.owner, 'Bala');

  const actions = (await c.call('GET', '/api/audit?limit=500')).json.map((a) => a.action);
  assert.ok(actions.includes('dispute.created'));
  assert.ok(actions.includes('dispute.updated'));

  // stale open dispute appears in home attention
  const c2 = client();
  await signup(c2, 'Stale Dispute Org', 'stale@admin.test');
  await c2.call('POST', '/api/bank-accounts', { name: 'Acc' });
  await importFile(c2, 'customers', 'c.csv', CUSTOMERS_CSV);
  const cust2 = (await c2.call('GET', '/api/customers')).json[0];
  await c2.call('POST', '/api/disputes', { customer_id: cust2.id, amount: '10000.00', due_date: '2020-01-01' });
  const home = (await c2.call('GET', '/api/home')).json;
  assert.ok(home.attention.some((a) => a.kind === 'dispute_overdue'), 'overdue dispute on home');
});

test('many-to-one allocation: one credit spread across several invoices of one customer', async () => {
  const c = client();
  await signup(c, 'ManyToOne Org', 'm2o@admin.test');
  await c.call('POST', '/api/bank-accounts', { name: 'Acc' });
  await importFile(c, 'customers', 'c.csv', CUSTOMERS_CSV);
  await importFile(c, 'invoices', 'i.csv', INVOICES_CSV);
  await importFile(c, 'bank', 'b.csv', 'date,amount,payer_name,narration,reference,bank_account\n2026-11-25,1300000.00,Lagos Fresh Stores Ltd,settlement,TRF-9970,Acc\n');

  const credits = (await c.call('GET', '/api/workbench/credits')).json;
  const t = credits.find((x) => x.reference === 'TRF-9970');
  const cand = await c.call('GET', `/api/workbench/credits/${t.id}/candidates`);
  const subset = cand.json.candidates.find((x) => x.type === 'subset');
  assert.ok(subset, 'subset candidate found');
  assert.equal(subset.invoices.length, 2);

  const alloc = await c.call('POST', `/api/workbench/credits/${t.id}/allocate`, {
    items: [
      { invoice_id: subset.invoices[0].invoice_id, amount_kobo: 70000000 },
      { invoice_id: subset.invoices[1].invoice_id, amount_kobo: 60000000 },
    ],
  });
  assert.equal(alloc.status, 200);
  assert.equal(alloc.json.ids.length, 2);

  for (const aid of alloc.json.ids) {
    const r = await c.call('POST', `/api/allocations/${aid}/approve`, {});
    assert.equal(r.status, 200);
  }

  const afterAlloc = (await c.call('GET', '/api/workbench/credits')).json.find((x) => x.reference === 'TRF-9970');
  assert.equal(afterAlloc.remaining_kobo, 0);
  const cust = (await c.call('GET', '/api/customers')).json.find((x) => x.code === 'C001');
  assert.equal(cust.open_kobo, 50000000, 'only INV-1001 remains open');

  // over-allocation beyond remaining credit still blocked with multiple rows
  await importFile(c, 'bank', 'b2.csv', 'date,amount,payer_name,narration,reference,bank_account\n2026-11-26,100000.00,Lagos Fresh Stores Ltd,part payment,TRF-9971,Acc\n');
  const t2 = (await c.call('GET', '/api/workbench/credits')).json.find((x) => x.reference === 'TRF-9971');
  const over = await c.call('POST', `/api/workbench/credits/${t2.id}/allocate`, {
    items: [
      { invoice_id: subset.invoices[0].invoice_id, amount_kobo: 6000000 },
      { invoice_id: subset.invoices[1].invoice_id, amount_kobo: 6000000 },
    ],
  });
  assert.equal(over.status, 400, 'sum of rows cannot exceed credit');
});

test('overpayment as deduction: partial payment leaves remainder unapplied, not over-allocated', async () => {
  const c = client();
  await signup(c, 'Deduction Org', 'ded@admin.test');
  await c.call('POST', '/api/bank-accounts', { name: 'Acc' });
  await importFile(c, 'customers', 'c.csv', CUSTOMERS_CSV);
  await importFile(c, 'invoices', 'i.csv', INVOICES_CSV);
  await importFile(c, 'bank', 'b.csv', 'date,amount,payer_name,narration,reference,bank_account\n2026-11-25,450000.00,Lagos Fresh Stores Ltd,payment less deduction,TRF-9980,Acc\n');

  const credits = (await c.call('GET', '/api/workbench/credits')).json;
  const t = credits.find((x) => x.reference === 'TRF-9980');
  const cand = await c.call('GET', `/api/workbench/credits/${t.id}/candidates`);
  const ref = cand.json.candidates.find((x) => x.invoice_no === 'INV-1001');
  assert.ok(ref, 'reference match to INV-1001');

  const alloc = await c.call('POST', `/api/workbench/credits/${t.id}/allocate`, {
    items: [{ invoice_id: ref.invoice_id, amount_kobo: 45000000, note: 'short payment - deduction pending review' }],
  });
  assert.equal(alloc.status, 200);
  await c.call('POST', `/api/allocations/${alloc.json.ids[0]}/approve`, {});

  const cust = (await c.call('GET', '/api/customers')).json.find((x) => x.code === 'C001');
  const invs = (await c.call('GET', `/api/customers/${cust.id}`)).json;
  const inv1001 = invs.invoices.find((i) => i.invoice_no === 'INV-1001');
  assert.ok(inv1001, 'INV-1001 still open');
  assert.equal(inv1001.open_kobo, 5000000, 'the 50k deduction stays as the invoice open balance');
  // The credit itself is fully applied (450k in, 450k allocated); the shortfall lives on the invoice.
  const tAfter = (await c.call('GET', '/api/workbench/credits')).json.find((x) => x.reference === 'TRF-9980');
  assert.equal(tAfter.remaining_kobo, 0, 'credit fully applied — no silent over-allocation');

  // A second, larger payment can clear the remaining invoice balance.
  await importFile(c, 'bank', 'b2.csv', 'date,amount,payer_name,narration,reference,bank_account\n2026-11-28,50000.00,Lagos Fresh Stores Ltd,deduction cleared,TRF-9981,Acc\n');
  const t2 = (await c.call('GET', '/api/workbench/credits')).json.find((x) => x.reference === 'TRF-9981');
  const cand2 = await c.call('GET', `/api/workbench/credits/${t2.id}/candidates`);
  const ref2 = cand2.json.candidates.find((x) => x.invoice_no === 'INV-1001');
  assert.ok(ref2, 'second payment matches INV-1001');
  assert.equal(ref2.suggested_amount_kobo, 5000000, 'suggestion capped at the open balance');
  const alloc2 = await c.call('POST', `/api/workbench/credits/${t2.id}/allocate`, {
    items: [{ invoice_id: ref2.invoice_id, amount_kobo: 5000000, note: 'deduction cleared' }],
  });
  assert.equal(alloc2.status, 200);
  await c.call('POST', `/api/allocations/${alloc2.json.ids[0]}/approve`, {});
  const invsFinal = (await c.call('GET', `/api/customers/${cust.id}`)).json;
  assert.equal(invsFinal.invoices.find((i) => i.invoice_no === 'INV-1001'), undefined, 'INV-1001 fully settled');
});