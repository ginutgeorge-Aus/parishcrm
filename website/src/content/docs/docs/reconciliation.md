---
title: "Reconciliation"
description: "Reconciliation is how the parish confirms its ledger agrees with what the bank actually shows. ParishCRM supports it two ways: an interactive working page for…"
---

Reconciliation is how the parish confirms its ledger agrees with what the bank actually shows. ParishCRM supports it two ways: an interactive working page for tying out a date range transaction-by-transaction, and a "reconcile on save" shortcut where saving a statement's closing balance automatically marks every matching transaction reconciled if the books already balance.

## Using it

**`/accounting/reconciliation`** — pick a payment account and a date range (defaults to the current financial year to today). The page shows:
- A summary of reconciled vs. pending transactions (count, income, expense) for the range.
- A **reconciliation equation**: opening balance (as of the account's configured opening-balance date) + income − expenses over the period = calculated balance. Below it, an editable field for the bank statement's **closing balance** for the selected end date.
- An **Outstanding items** panel (shown once the account has an opening balance on or before the end date): every transaction from the opening-balance date up to the statement date that isn't reconciled yet, with total outstanding deposits and payments. Once the statement closing balance is saved it also shows the **adjusted bank balance** (statement balance + unpresented deposits − unpresented payments) and its difference from the book balance, so you can confirm a mid-month statement is fully explained by items that haven't cleared the bank. This panel is for checking only — it never marks anything reconciled. Saving the closing balance still reconciles the period only when it matches the book balance exactly.
- A transaction list for the range. It opens showing **Pending** transactions only (the work still to do); choose **All** in the Status filter to see everything, or **Reconciled** to see only the reconciled ones. The summary and equation always cover the full period. The list has a running balance column when the view isn't filtered by status and the range starts on or after the opening-balance date. Each row can be toggled reconciled/unreconciled individually, or a selection can be bulk-reconciled at once.

**Saving a statement balance**: enter the bank statement's closing balance for the end date and save. If it matches the calculated book balance exactly (compared to the cent), every unreconciled transaction in the period is automatically marked reconciled and the app tells you how many. If it doesn't match, the app tells you the calculated balance, the difference, and leaves everything unreconciled — nothing is silently forced to balance.

There is a second, **printable snapshot** version of this same equation at `/accounting/reports/reconciliation` for a fixed statement date (used when you just need the printed page for a file, rather than the interactive working view).

**Roles**: viewing is `canViewAccounting` (ADMIN, PASTOR, AUDITOR, OFFICE_ADMIN); toggling/saving is `canAccessAccounting` (ADMIN, PASTOR).

## How it works

### Book balance vs. bank balance

This is intentional and documented on both pages because it regularly confuses new users: the [Balance Sheet](/parishcrm/docs/financial-reports/) shows the **book balance** — every transaction since the opening-balance date, regardless of whether it's reconciled. The reconciliation equation on this page uses the *same* book-balance formula (that's what "Calculated balance" is). Only the underlying transaction list's reconciled/pending split cares about the `reconciled` flag. The two pages showing the same account can legitimately display different totals if you're looking at "book balance as of today" vs. "book balance as of the last statement date" — they aren't disagreeing, they're answering different questions.

### `AccountOpeningBalance`

One row per payment account (`amount`, `asOfDate`), set by an ADMIN in Accounting settings. It's the anchor every book-balance calculation (reconciliation, balance sheet) sums forward from — there is no "balance before this date" concept, by design; everything before the opening-balance date is out of scope for the ledger.

### `ReconciliationStatement`

One row per `(paymentAccount, statementDate)` — the closing balance you entered for that date, persisted so the page pre-fills on reload rather than asking again. Saving it (`saveStatementBalance`, `src/lib/actions/reconciliation.ts`) and deciding whether to auto-reconcile run inside a single serializable database transaction, so a concurrent import or entry landing in the same window can't create a half-applied reconcile (the statement saved but the transactions not updated, or vice versa) — a conflicting concurrent write is retried automatically rather than surfacing as an error.

### Reconcile-on-save and the period lock

When the books balance, the save marks transactions reconciled. The balance check always spans the full range, from the opening-balance date through the statement date. Only transactions dated **after** the accounting lock date are ticked.

Transactions on or before the lock date are left unchanged, including their reconciled tick, because locked rows are read-only. The response says how many unreconciled locked transactions were skipped and reminds you to lift the accounting lock date if they need reconciling, so a closed period is never silently reopened by a later reconcile. If the lock leaves nothing to mark, the save is a no-op: no "0 reconciled" claim and no audit entry. A statement dated inside a locked period is rejected outright.

### Editing/deleting a reconciled transaction

Once a transaction is reconciled, [editing or deleting it](/parishcrm/docs/transactions/) is blocked — you have to un-reconcile it here first. This exists so a period that was confirmed to balance against a bank statement can't be quietly edited afterward without that imbalance being visible.

## Configuration

No dedicated environment variables.
