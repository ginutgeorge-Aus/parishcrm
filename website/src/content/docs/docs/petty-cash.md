---
title: "Petty Cash"
description: "Petty cash tracks physical cash handled outside the bank — cash offerings collected at a service, small cash expenses — as a series of weekly sessions, each…"
---

Petty cash tracks physical cash handled outside the bank — cash offerings collected at a service, small cash expenses — as a series of weekly **sessions**, each with a named custodian, that get closed out with an optional physical cash count. Every receipt, expense, and transfer inside a session is mirrored automatically into the main [Transactions](/parishcrm/docs/transactions/) ledger, so petty cash activity shows up in the P&L and every other report without a separate reconciliation step.

## Using it

**`/accounting/petty-cash`** lists sessions (open and closed). A session for the most recent Sunday is opened automatically the first time an ADMIN/PASTOR visits the page in a given week — under a configured default custodian — seeded from the prior session (not zero), so an un-banked float carries forward instead of vanishing from the books. If the prior session was closed with a physical cash count, the new session opens from that counted figure (the cash actually in the tin); otherwise from the prior session's system balance. If the prior session is still open, the new session is still created, but the page shows "Opening balance is provisional" until last week is closed: closing it then carries the final figure (counted cash if entered, else the system balance) into this week's opening balance, with an audit entry recording the old and new amounts. A session that was opened automatically cannot be closed while the session it was opened from is still open: close the earlier week first, so its final figure reaches this week's opening balance. Sessions opened by hand (with a typed-in opening balance) are never changed this way. If no default custodian is configured, the page shows a banner instead of auto-opening anything.

Inside an open session (`/accounting/petty-cash/sessions/[id]`):
- **Receipts** — cash coming in (e.g. a cash offering), posted against an income category, optionally tagged to a donor (for giving credit) and a service type (a simple lookup list, e.g. "Sunday Service", "Wedding") and a [fund](/parishcrm/docs/accounting-overview/).
- **Expenses** — cash going out, posted against an expense category, with a payee and description.
- **Transfers** — recording cash physically deposited to the bank; unlike receipts/expenses (which are always dated to the session's own date), a transfer keeps a separately-entered date, since the bank deposit often happens a few days after the session. A transfer above the session's current cash balance shows a warning and is recorded only if you choose "Record anyway". If a bank-statement import row was marked as a cash transfer from petty cash, pick that deposit in **Record transfer** — date and amount prefill, and the import's cash-out entry is linked to the transfer rather than booked twice.
  Manual-transfer guard:
  - A manual transfer is rejected when a matching imported cash-out already exists (same amount, with its paired bank deposit) — otherwise petty cash would be reduced twice. The check covers an unlinked imported cash-out of the same amount dated within 7 days of the transfer date (inclusive), not just the same day. Adopt the imported deposit via the picker instead (if it is on a different day, set the transfer date to the deposit's date first).
  - If that cash-out is already reconciled, un-reconcile it first, then pick the deposit.
  - If that cash-out is in a locked accounting period it still counts: the transfer (new or edited) is rejected with a locked-period message, because the cash-out can no longer be un-reconciled or re-dated. If the locked cash-out is on a different day (within 7 days), an ADMIN can still use the 7-day override for a genuinely separate deposit. If it is on the same day, use a different amount or date, or ask an admin to move the accounting lock date.
  - The edit form has no deposit picker. When a correction is rejected by this guard, the message says to keep the old amount and date, or ask an admin to apply it.
  - The reverse order works too: a later bank import's "from petty cash" deposit that matches an already-recorded transfer (same amount, within 7 days) books no second cash-out and is linked to that transfer. Each transfer can be claimed by only one deposit, across all imports.
  - An **ADMIN** can override only this 7-day check, for example a fixed recurring weekly deposit that legitimately repeats the same amount. After the rejection, tick **Admin: record anyway (separate deposit)** and submit again. The override is audit-logged and never bypasses the same-day check below.
  - The same applies when the imported deposit was already recorded as a transfer: a second manual transfer for that amount and day is rejected. For a genuinely separate deposit, use a different date.
  - An unlinked imported cash-out 8 or more days from the transfer date is not caught, so use the picker whenever the deposit was imported. A cash-out already linked to another transfer only blocks a manual transfer on the same day.
  - Two same-amount deposits on one day can't both be entered manually when one was imported; pick the imported one, then enter the other.
  - With no paired deposit to pick, manual entry stays available.

A near-identical repeat entry (same date/amount/category/donor or payee) is flagged as a likely duplicate and needs a second confirmation to post — the same double-entry guard used on the main transaction form.

**Correcting a transfer** (ADMIN/PASTOR): a mis-keyed transfer's amount, date or notes can be fixed with **Edit** beside the transfer on the session page; the transfer and its mirrored ledger entry change together, with an audit entry recording the old and new amount and date. Editing is refused when the session is closed, the ledger entry is reconciled, the old or new date is in a locked period, or the transfer was linked to an imported bank deposit. Deposit edits that change the amount, date, type or category are also refused while the transfer is linked. Delete stays blocked inside the 7-year retention period, so an adopted transfer with a wrong amount or date cannot be corrected in the app during that period. A date correction cannot move a transfer from inside the retention period to before it, and an edit form opened before another correction was saved is rejected (reload and retry).

**Cash on hand**: the figure at the top of the Petty Cash list is a single number, the latest session's running balance (opening plus receipts, less expenses and transfers; a counted variance is not included). It does not change with the list filters and does not add sessions together, because each session already carries the earlier float forward. Beneath it the page compares that figure with the cash ledger balance as at today (each cash account's opening balance plus income minus expense from its opening date) and shows the difference when they disagree, so unrecorded cash-outs, future-dated entries or entries missing from the ledger are easy to spot. Until every cash account has an opening balance in accounting settings there is nothing to compare against, and the page says so.

**Closing a session** (ADMIN/PASTOR) locks it — no further receipts/expenses/transfers. Optionally enter the counted physical cash; if it differs from the system-calculated balance, a note explaining the variance is required before the close is accepted. Once closed, the count and variance are frozen permanently. Close notes written from this release on are stored encrypted (older notes stay as saved).

**If a close is refused** with "Close the earlier session (…) first — this session's opening balance is carried from it.", the session was auto-opened from an earlier week that is still open. There is no override: close the earlier session named in the message (oldest first if several are open), then close this one.

**Editing an entry** that would push the session's cash balance below zero (raising an expense, or lowering a receipt) shows the same "Record anyway" warning as adding a new expense. **Deleting a receipt** that would do the same shows the warning in the delete dialog; click Delete again to remove it anyway. **Recording or editing a transfer** for more than the cash on hand also shows the "Record anyway" warning rather than refusing; submit again with "Record anyway" to go ahead. (Deleting an expense or a transfer only raises the balance, so it never needs the warning.)

**Bulk CSV import** (`/accounting/petty-cash/import`, ADMIN only) lets a backlog of receipts/expenses be loaded from a spreadsheet in one pass — rows are grouped into (and auto-create) the correct weekly sessions, donors are matched by name/banking-name with an override picker for anything ambiguous, and rows matching an already-imported entry are skipped.

**Print** — a closed (or open) session has a printable summary at its print route, showing every receipt/expense/transfer and the running/closing balance, useful for a physical cash-count sign-off sheet.

**Roles**: creating/editing receipts, expenses and transfers, and closing a session, is ADMIN/PASTOR (`canAccessAccounting`) — deliberately without a stricter per-entry-owner restriction, since petty cash is treated as a collaborative, fully-audited task among trusted staff. **Deleting** anything, or deleting a whole (empty) session, is ADMIN only. Viewing is `canViewAccounting`.

## How it works

### Data model and the ledger mirror

`PettyCashSession` (`OPEN`/`CLOSED`, `custodianId`, `openingBalance`, and — set on close — `countedCash`/`closingVariance`) owns `PettyCashReceipt`, `PettyCashExpense`, and `PettyCashTransfer` rows. Each of those, in turn, is 1:1-linked to a mirrored row in the main `Transaction` table (posted against the parish's single active `CASH`-kind payment account, or the shared internal "transfer" clearing account for a bank deposit) — deleting the petty-cash entry cascades to delete its mirror, and every ledger-facing report simply sees these as ordinary transactions. This mirroring is why the P&L, Balance Sheet, and other reports never need special-case petty-cash logic.

### Running balance

`calcRunningBalance()` (`src/lib/pettyCashLedger.ts`, pure — no database access) computes a session's current cash-in-hand as opening balance + receipts − expenses − transfers. It's used both to show the live balance on the session page and, server-side, to warn (with a "Record anyway" confirm) when a transfer would exceed what's actually on hand.

### Concurrency and locking

Editing or deleting a petty cash entry re-asserts, inside the same database transaction as the write, that the session is still open and that its mirrored ledger row isn't already reconciled — closing a session or reconciling its mirror can race a concurrent edit, and this re-check inside the transaction (rather than only before it) is what prevents that race from landing an edit into an already-closed or already-reconciled record. A transfer's balance check is similarly done inside a serializable transaction so two concurrent transfers can't both pass the same "enough cash on hand" check and together overdraw the float without the warning.

### Closing with a cash count

`closeSession` recomputes the system balance server-side (never trusts a client-submitted figure) and compares it, in integer cents, against the entered physical count. The close itself is an atomic conditional update (only succeeds if the session is still `OPEN`), so two people closing the same session at once can't both "win" and overwrite each other's count/variance/notes.

### Import dedup

The CSV importer stamps each created row with an immutable `importKey` (the payee or donor text inside it is stored only as a keyed hash) at creation time and checks new rows against it on any later re-import — this is what lets an operator re-upload a corrected or overlapping CSV without double-posting rows that were already imported.

## Configuration

The default petty-cash custodian (used by the weekly auto-open) is set in Accounting settings, not via an environment variable. No dedicated environment variables.
