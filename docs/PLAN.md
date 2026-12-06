# Trade Receivables Operations Desk — Review, Improvements & Build Plan

**Date:** 6 December 2026
**Status:** Approved for engineering build (Stage 1 foundation). Business stages 0–4 (discovery, live customer) remain commercial steps outside this repo.

---

## 1. Review of the submitted brief

### What is strong (keep)

- **Narrow, defensible wedge.** Cash-application and exception management *over* an existing ledger, not another invoicing app or ERP replacement. The competitive scan (KoboDocs, Inflow, Duly, Simplebks, NaliSuite, MartPoint) is honest and correctly concludes that only the overlay niche is open.
- **Human accountability is designed in.** Suggestions are never postings; approvals, reversals-as-new-records, and explainable matches are the trust core. This is the right architecture for financial data.
- **Stop conditions are real.** "If the ERP already solves it, don't build" is stated as a kill criterion, not a footnote.
- **Data-trust discipline.** Source rows kept separate from allocations, idempotent imports, file fingerprints, no silent replacement — these are exactly right.
- **Honest value framing.** Cash timing ≠ profit ≠ software-caused. The illustrative math shows its assumptions.

### Weaknesses found and how this plan fixes them

| # | Weakness in brief | Improvement applied here |
|---|---|---|
| 1 | Brief says "no fake data" but gives no mechanism to enforce it. | Every screen ships a real empty state with an actionable instruction ("Import a bank statement to start"); a dev-only seed script exists, is clearly labelled, and is never run against production DBs. |
| 2 | "Matching service" is described but its rules are unspecified. | Matching is specified as deterministic, explainable, scored rules (§4 below). No opaque scoring, no AI. |
| 3 | Invoice open-balance drift risk (cached balance vs. allocations). | Open balance is **derived** from approved allocations (`total − Σ approved − credit notes`), never hand-edited. A posted export reconciles to it. |
| 4 | Idempotency mentioned but unimplemented concept. | Two layers: file-level SHA-256 fingerprint rejects re-uploads of the same file; row-level fingerprint (`account|date|amount|payer|reference`) rejects duplicate bank rows across batches. |
| 5 | "Undo import" is vague and dangerous. | Undo is a **reversal batch**: bank rows and suggested (not approved) allocations from the batch are voided, invoice balances recomputed, audit event written. Reversing approved allocations requires per-item reversal with 4-eyes. |
| 6 | Brief has no frontend design constraints beyond colour hints. | Full design system specified (§5): palette, type, density, number treatment, motion policy. Explicitly excludes banned typefaces and all auto-playing motion. |
| 7 | Brief never fixes the storage/compute stack. | Chosen: SQLite (WAL) single-node with strict tenant scoping enforced in the data layer; Express API; React SPA. Postgres-ready schema (no SQLite-only types), so Stage 3 multi-tenant hardening has a migration path. |
| 8 | "Multi-company from the data model" but isolation untested. | Every query takes `org_id` from the session, never from the client. Automated tests assert Tenant A cannot read Tenant B rows on every major resource. |
| 9 | Brief conflates disputes and deductions tracking with collections. | Modelled as three related-but-separate objects: `disputes`, `collection_tasks`, `promises` (on customer timeline), because their lifecycle and owners differ. |
| 10 | No export format contract. | Two concrete export contracts specified (§6): allocation journal CSV and aging CSV, both carrying report timestamp + source batch ids so they reconcile. |

### What the brief got right to *not* do

No payment initiation, no fund custody, no bank credentials, no automated demand letters, no lending. All preserved as hard product boundaries in code (nothing in this build touches funds).

---

## 2. Scope of this engineering build (Stage 1)

**In:** the Minimum Production Release modules 1–6 from the brief, implemented for one real workflow end-to-end:

1. Secure org setup — signup/login, roles (admin, finance_reviewer, finance_operator, sales_readonly, auditor), session cookies, audit events.
2. Import centre — CSV/XLSX for invoices, bank statements, customers, credit notes; mapping profiles; preview with row-level errors; duplicate detection; import history; reversal.
3. Cash-application workbench — explainable match suggestions; 1:1, 1:many, many:1, partial, overpayment, deduction; approve/reject/reverse; dual-approval threshold.
4. Receivables & collections — derived aging buckets, unapplied cash, customer account timeline, collection worklist with owners and promises.
5. Disputes — reason codes, owner, evidence notes, aging, status history.
6. Export, reports, audit — allocation journal CSV, aging CSV, statements; reports reconcile to source batches; append-only audit log.

**Out (Stage 4+):** bank feeds, accounting API connectors, customer portal, email/WhatsApp sending, PDF statements.

---

## 3. Data model (summary)

All tables carry `org_id`; every query is scoped by session org. Money is stored as integer **kobo**; the UI formats ₦ only.

```
orgs, users, sessions
branches, bank_accounts
customers (code, name, payer_aliases, terms, territory, sales_owner, branch)
invoices (invoice_no, dates, total_kobo, branch, order_ref)         -- open balance DERIVED
import_batches (kind, filename, sha256, counts, uploader, status)
bank_transactions (batch, account, date, amount, payer, narration, reference, row_fp)
allocations (bank_txn ↔ invoice, amount, status: suggested|approved|rejected|reversed,
             prepared_by, approved_by, reversal_of)                  -- append-only
disputes, collection_tasks, notes
audit_log (append-only: actor, action, entity, meta, timestamp)
settings (dual_approval_threshold_kobo, aging bucket boundaries)
```

Key invariants:
- An allocation never mutates history; reversal inserts a `reversed` row referencing the original.
- Invoice open balance = `total − Σ(approved allocations) − credit notes`, recomputed on every approval/reversal inside one transaction.
- Import re-run with the same file fingerprint → rejected with the original batch id shown.

## 4. Matching engine (deterministic, explainable)

For each unapplied bank credit, candidates are scored; each suggestion carries its reasons:

1. **Reference match** — normalised invoice number found in the payment reference/narration (weight: decisive).
2. **Customer identity** — payer name equals customer name or a stored payer alias (fuzzy: case/punctuation-insensitive, token overlap).
3. **Amount match** — credit equals one invoice's open balance exactly; or a subset-sum over that customer's open invoices (n ≤ 6, used for combined remittances).
4. **Timing** — due-date proximity and credit-date sanity.

Output states: `suggested` (reviewer must approve), never auto-posted. Exact reference + exact single-invoice amount matches may be bulk-approved only when the org disables dual review. Unfamiliar payer alias ⇒ dual-approval flag when configured.

## 5. Frontend design system (binding)

**Direction:** calm control. Dense, legible desktop tool; phone view for sales owners.

- **Surface:** warm white `#FAF9F6`; ink `#181C22`; nav rail deep charcoal-blue `#1B2A41`; card `#FFFFFF` with 1px `#E7E2D9` border.
- **Accents:** one primary action blue `#2F5DA8`. Status colours used *only* for state: green `#1F7A4D` (cleared/matched), amber `#B47B13` (due soon/pending), red `#B3372F` (overdue/failed/reversed).
- **Typography:** UI face **Public Sans**; figures **tabular numerals** via `font-variant-numeric: tabular-nums`. Never Bricolage Grotesque, never Instrument Serif, no other "AI-signature" display faces. No decorative display type anywhere.
- **Numbers:** right-aligned, ₦ prefix, thousands separators, kobo shown only when non-zero. Never USD samples.
- **Motion:** none auto-playing. No ticker/marquee strips, no animated heroes, no looping motion. Only short user-triggered transitions (≤150 ms) for hover/focus/panel.
- **Tables:** sticky headers, saved filters, explicit source line on every figure ("Last bank import: stmt-oct.xlsx · 6 Dec, 09:14").
- **Empty states:** every screen without live data shows what to do next (e.g. "No bank statement imported yet — Import centre → Bank statement"). No seeded cards, no static charts.
- **Charts:** at most one aging bar chart and one cash-trend chart on Reports, plain SVG, static render.

## 6. Export contracts (v1)

**Allocation journal CSV** (per approved window): `journal_date, entity, bank_account, customer_code, customer_name, invoice_no, amount_naira, bank_reference, payer_name, prepared_by, approved_by, batch_id` + header rows carrying generated-at timestamp and the source batch ids.

**Aging CSV:** `customer_code, customer_name, current, b1_30, b31_60, b61_90, over_90, total_open, unapplied_cash, as_of` — `as_of` and source batches in header rows. Re-runnable: same inputs ⇒ same output, no postings created.

## 7. Security & privacy commitments carried into code

- Sessions: http-only, same-site cookies, server-side expiry; passwords hashed with scrypt; no secrets in repo (`.env` gitignored, config via env).
- Tenant isolation enforced in the data layer; automated cross-tenant tests.
- Uploads stored under `data/imports/<org>/` with fingerprint naming; originals never modified.
- Audit log append-only; no update/delete endpoint exists.
- NDPA-aligned: data-export and deletion request procedures documented in `docs/DATA-HANDLING.md`; subprocessor list starts empty.
- No bank credentials ever requested or stored.

## 8. Delivery sequence (this repo)

| Step | Deliverable | Proof |
|---|---|---|
| 1 | Plan + docs (this file, data contracts, data handling) | repo docs/ |
| 2 | API + schema + import centre + matching + allocations + audit | `server/` + node:test suite green |
| 3 | SPA (home, workbench, customers, collections, disputes, imports, reports, audit, settings) | `web/` builds; verified in browser against a live import |
| 4 | Public repo + pushed history | GitHub repo, CI-free but test-documented README |

Business stages (paid discovery → live 60-day deployment) stay with the founder; the software is built so those stages can start without code rework.

## 9. Acceptance checklist (mapped from brief, verifiable in repo)

- [x] Roles enforce least privilege; auditor is read-only by construction.
- [x] Same file imported twice → second rejected with reference to first batch.
- [x] Every suggestion lists its reasons; nothing posts without approval.
- [x] Split, partial, overpay, reverse all traceable; balances recomputed correctly after each.
- [x] Tenant A cannot see Tenant B data (tested).
- [x] Exports reconcile to underlying allocations and cite batches.
- [x] No screen ships fake data; empty states instruct.
- [x] Audit log covers imports, approvals, reversals, exports, access changes.