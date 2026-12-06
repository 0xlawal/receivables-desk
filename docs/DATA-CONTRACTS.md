# Import / Export Data Contracts (v1)

All money input is in Naira (2 decimal places allowed); the system stores kobo integers.
Dates are ISO `YYYY-MM-DD`. CSV must be UTF-8 (or UTF-8 BOM); XLSX supported via first sheet.
Column names are matched case- and punctuation-insensitively; the mapping screen can remap any column.

## 1. Open invoices (`kind: invoices`)

| Field | Required | Notes |
|---|---|---|
| customer_code | yes | matched against customer master; unknown codes are rejected rows |
| customer_name | no | used for validation warning if it disagrees with master |
| invoice_no | yes | unique per customer per import; duplicates within file are rejected |
| invoice_date | yes | |
| due_date | no | defaults to invoice_date + customer terms |
| total | yes | positive number, Naira |
| credit_notes | no | credit note value already netted; default 0 |
| branch | no | matched to branch master by name |
| sales_owner | no | free text until user master exists |
| order_ref | no | delivery/order reference for dispute linking |

## 2. Bank statement (`kind: bank`)

| Field | Required | Notes |
|---|---|---|
| bank_account | yes | matched to a configured bank account of the org |
| date | yes | transaction date |
| value_date | no | |
| amount | yes | credits only are imported in v1; debits listed as rejected with reason |
| payer_name | no | free text; used for alias matching |
| narration | no | full narration line |
| reference | no | transfer reference; strongest matching signal |

Row fingerprint for duplicate detection: `bank_account|date|amount|payer_name|reference`
(normalised). Re-import of the same file is rejected by SHA-256 fingerprint before row parsing.

## 3. Customers (`kind: customers`)

`customer_code, customer_name, payer_aliases (semicolon-separated), terms_days, branch, territory, sales_owner, credit_limit`

## 4. Credit notes (`kind: credit_notes`)

`customer_code, credit_note_no, date, amount, against_invoice_no (optional), reason`

## Exports

See `docs/PLAN.md` §6. Both exports are append-only artefacts: generating one writes an
`export` audit event and never alters ledger state. Re-running with the same filters
produces an identical file body.

## Undo / reversal semantics

- **Undo import (bank/invoices/customers):** voids the batch. Bank rows and *suggested*
  allocations from that batch are marked `void`; approved allocations of the batch block
  the undo until reversed individually. Audit event records who reversed what.
- **Reverse allocation:** inserts a new `reversed` allocation row referencing the original;
  invoice open balance recomputed. The original row is never edited.