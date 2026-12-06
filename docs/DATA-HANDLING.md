# Data Handling (NDPA-aligned, v1)

## What this system stores

Customer business records (names, codes, balances), payer names from bank narrations,
uploaded source files, staff identities and roles, and an audit trail of every action.

## Principles implemented in code

| Commitment | Where it lives |
|---|---|
| Data minimisation | No bank credentials, no contact details beyond what imports carry; sales_owner is free text, not a staff PII record. |
| Access control | Role check server-side on every route; every query scoped by session org. |
| Integrity | Append-only audit log; reversals as new records; source files never modified after upload. |
| Retention | Raw uploads kept under `data/imports/<org>/`; a retention job policy is configured per customer contract (default: 24 months, then deletion with audit record). |
| Secure deletion | Deletion request procedure: admin marks org `deletion_scheduled`; files and rows purged; audit event retained without personal data. |
| Confidentiality | Passwords scrypt-hashed; sessions http-only same-site cookies; secrets only via environment variables. |

## Requests

- **Data export request:** admin uses Settings → Export organisation data (produces JSON dump + original import files index).
- **Deletion request:** admin schedules deletion; operator confirms within 30 days; both actions are audited.

## Before live onboarding (commercial checklist, not code)

Privacy notice, DPA, subprocessor list, incident-response contact, MFA for admins,
encrypted backups with tested restore — tracked in the customer onboarding scope.
Do not claim NDPC registration until actually completed.