# Trade Receivables Operations Desk

A finance-team system for Nigerian FMCG distributors and wholesale suppliers: match incoming
bank transfers to customer invoices, resolve short payments and deductions, organise collection
follow-up, and keep credit exposure visible — **without replacing the accounting system you
already use**.

Naira first. No bank logins, ever: statements are imported as CSV/XLSX files.

## What it does

| Module | Purpose |
|---|---|
| Import centre | CSV/XLSX imports for customers, open invoices, bank statements, credit notes. Auto column mapping, preview, row-level errors, duplicate detection, fingerprinted files (re-uploading the same file is rejected), undo-with-audit. |
| Allocation workbench | Deterministic, explainable match suggestions (invoice reference in narration, payer aliases, exact amount, combined-remittance subsets). Suggestions never post — a reviewer approves. Partial, combined, overpayment-as-deduction and reversal flows. |
| Collections | Worklist with owners, due dates, promises to pay; customer account timeline; polite reminder drafting (no automated debt messaging). |
| Disputes | Reason-coded queue (short delivery, price/promo, returns, missing PO, pending credit note, invoice discrepancy, wrong payer) with owner, evidence reference and review dates. |
| Reports & exports | Aging buckets, cash trend, allocation journal CSV and aging CSV — every export cites its source import batches and re-runs identically. |
| Audit | Append-only log of imports, suggestions, approvals, reversals, exports, access changes. |

Trust rules built into the data layer:

- Invoice open balances are **derived** from approved allocations, never hand-edited.
- Reversals insert new audit rows; history is never overwritten.
- Dual-approval threshold: allocations at/above the configured value cannot be approved by their preparer.
- Every query is tenant-scoped by session; automated tests prove Tenant A cannot read Tenant B.
- Read-only roles (sales, auditor) are blocked from writes by role checks, not just hidden UI.

## Design system (binding)

- Warm white `#FAF9F6` surface, ink `#181C22`, charcoal-blue nav rail `#1B2A41`.
- Public Sans UI type; tabular numerals for all money; right-aligned ₦ figures.
- One accent (blue) for actions; green/amber/red **only** for state.
- No auto-playing motion, no tickers/marquee strips; no decorative display typefaces.
- Every screen has a real empty state that tells the user what to import next. No seeded
  cards, no static charts, no inert buttons.

## Run it

Requirements: Node 20+.

```bash
# backend (serves the built SPA when web/dist exists)
cd server
npm install
npm run build:web   # or build the SPA separately (below)
npm start           # http://localhost:8787

# frontend dev (optional, proxies /api to :8787)
cd web
npm install
npm run dev         # http://localhost:5173

# tests
cd server && npm test
```

Optional demo data (never run against production):

```bash
cd server && npm run seed:demo
# sign in: demo@distributors.ng / demo-pass-1234
```

## Repo layout

```
docs/    PLAN.md (review + build plan), DATA-CONTRACTS.md, DATA-HANDLING.md
server/  Express + better-sqlite3 API, matching engine, import pipeline, tests
web/     React SPA (Vite), design system in src/styles.css
```

## Status

Stage 1 production foundation is implemented and test-covered (5 API test suites green).
Commercial stages — paid discovery, first live 60-day deployment — are tracked in
`docs/PLAN.md` §8 and are business steps, not code.