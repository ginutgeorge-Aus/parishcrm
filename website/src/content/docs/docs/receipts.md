---
title: "Receipts"
description: "ParishCRM sends two distinct kinds of receipt: a per-transaction email receipt (an acknowledgement that a specific gift or payment was recorded) and an annual…"
---

ParishCRM sends two distinct kinds of receipt: a **per-transaction email receipt** (an acknowledgement that a specific gift or payment was recorded) and an **annual DGR (tax-deductible gift) receipt** — a single formal PDF summarising every eligible donation a person made in a financial year, for their tax return. Every send of either kind is logged, and a dedicated **Receipt log** page lets an AUDITOR (or anyone with accounting access) review who was sent what.

## Using it

### Per-transaction receipts

From the transaction list or detail page (or the bulk **Send receipts** screen at `/accounting/send-receipts`), ADMIN/PASTOR can email a receipt for one or more transactions to a chosen address — usually a family's on-file email, but any address can be typed in for a single send. A batch send can cover up to 200 transactions in one go and reports how many succeeded/failed with a reason for each failure. A receipt can only be sent for an **income** transaction (never an expense or an internal transfer), and the email never includes the transaction's internal notes. The send list shows the newest 500 income transactions and says so when it is cut off; narrow the date range to see the rest. Each single send is written to the audit log.

- If the intended recipient's email-consent preference is off, the send is refused with an explicit "not consented" result rather than silently skipped — so an admin doing a batch run can see exactly who was excluded and why.
- Resending the *same* receipt to the *same* address again within about ten seconds is treated as a no-op (protects against a double-click), and a batch containing the same transaction/recipient pair twice only sends it once.
- A delivery failure is recorded (so a "why hasn't this receipt gone out" question can be answered from the record), but a failure to *log* an already-delivered send is never reported back as a failed send — the donor already has the email either way, so the app never tells an operator to resend something that actually went out.

### DGR (annual tax) receipts

`/accounting/dgr-receipts` — ADMIN/PASTOR. Create one receipt per donor per financial year: pick the person, confirm their email, and list each qualifying donation (date + amount + method) for that year — the app blocks any line dated outside the receipt's financial year and totals them automatically. Only one DGR receipt is allowed per donor per financial year (edit or delete the existing one instead of creating a duplicate).

- **Send all unsent**: choose a single financial year in the filter and a **Send all unsent** button appears whenever that year has draft or failed receipts. After a confirmation it emails them one after another (up to 50 per run; run it again for the rest). Draft receipts go first (including a failed one you have since edited), then failed receipts with whatever room is left, so receipts that keep failing cannot hold back later drafts. Failed receipts that have waited longest since their last attempt go first, so running it again works through all of them. Each receipt goes to the email address saved on it and is sent exactly as a single send would be, so it is frozen once sent. If some fail, the dialog lists their receipt numbers and the others still go out; if the mail provider drops the connection, the run stops and lists the receipts that may already have been delivered so you can check before resending. The run also stops if your access changes part way through. Receipts that another send took while the run was working are skipped, which on its own is not treated as an error. Each run is written to the audit log. Check your drafts and donor emails first — a sent receipt cannot be edited.
- A **draft** can be freely edited or deleted.
- **Sending** renders a formal PDF (with the parish's legal/ABN details and the receipt's tax-deductibility wording) and emails it as an attachment; the receipt then moves to **sent** and is permanently frozen — it can no longer be edited or re-sent, since it's now a delivered legal document. A delivery failure moves it to **failed**, which (like a draft) can still be edited or retried.
- A donor's own view of their donation history is available separately to them via each email; staff never see a bulk unencrypted list of everyone's email on this screen — an individual donor's email is fetched and decrypted only when their receipt is being built.

### Giving statements (annual, non-tax)

`/accounting/giving-statements` (view: ADMIN, PASTOR, AUDITOR, OFFICE_ADMIN; send: ADMIN/PASTOR; part of the **Giving receipts** feature). A yearly summary per family: every gift in the chosen financial year (date, fund and amount only; the ledger's free-text description is never printed or sent), totalled by fund, as a PDF. It is **not** a tax receipt — it is a plain summary of what the books record, covers *all* giving (DGR or not), and carries no legal wording. Use DGR receipts for the formal tax document.

- The list is built from the ledger automatically (income transactions flagged as giving, counted for the transaction's family). Gifts with no fund appear under "General (no fund)".
- **Preview PDF** opens a family's statement. **Email selected** sends the PDF to the chosen families in bulk (200 per batch). Each family gets one email, to the head of family's address first; members who have opted out of email are never used, and a family with no consenting address is reported, not skipped silently. Archived families still appear (marked *archived*) and can be previewed, but are never emailed.
- Each family is claimed (a unique `AppSetting` row per family and year) before sending, so two people sending at once, or a second run, never double-email; a definite failure releases the claim so it can be retried, while an ambiguous delivery (the provider may have accepted the mail) keeps it. A crash mid-send leaves a pending claim; tick **Resend to families already sent** to take it over (a live send is never taken over, and a crash claim only after 15 minutes). **Select all unsent** skips families whose delivery is unconfirmed or still in progress; a run reports those separately from "already sent" so you can check, then resend. If a resend fails outright, the earlier sent/unconfirmed marker is kept, so the duplicate guard is not lost. A resend can email a family twice if the first message did arrive, so check before resending. Archived members are never used as recipients.
- A bulk send is time-bounded so it stays inside typical proxy timeouts: each run has a 40-second budget that acts as a cutoff for *starting* sends: a family's send only begins if it can finish inside the budget (so new sends stop about 25 seconds in), and the settings and statement-load queries that run before the first budget check are not counted against that cutoff. The page re-queues the rest automatically. A single family's send that takes longer than 15 seconds is reported as *timed out, delivery unknown*. If it was still building the PDF, its claim is released once the PDF finishes and no email goes out; otherwise the claim stays pending, so it is never sent twice (check, then resend; a stuck claim can be taken over after 15 minutes). If the send log row for a family could not be written, the result banner names the family (the email outcome itself is still counted). The exception is a send that has already timed out after 15 seconds: if its log write then fails, the family is not named in the banner.
- The **Send log** on the same page lists every send and delivery-failure attempt (family, sent/failed, who, when), plus families refused before sending (no consenting email, no giving, archived) as **SKIPPED** with the reason; a refusal never replaces a family's last sent/failed status. It is kept in the audit log (`GIVING_STATEMENT_SENT` / `GIVING_STATEMENT_FAILED` / `GIVING_STATEMENT_SKIPPED`, with the family id and FY, plus the total for a successful send — never the email address), so no new table is needed.

### Receipt log

`/accounting/receipt-audit` (`canViewAccounting` — ADMIN, PASTOR, AUDITOR, OFFICE_ADMIN) lists every per-transaction `ReceiptSend` attempt for a date range: recipient, status (success/failed), timestamp, and who triggered it. The recipient address is shown only to roles that can see people records (ADMIN, PASTOR, OFFICE_ADMIN); the accounting-only AUDITOR sees "Hidden" in its place but still sees status, timestamp and who triggered each send. Every view of this page is itself logged, for ADMIN/PASTOR as well as AUDITOR — bulk access to donor contact data always leaves a trail.

## How it works

### Data model

- **`ReceiptSend`** (`prisma/schema.prisma`): one row per per-transaction receipt attempt — `transactionId`, encrypted `sentTo`, `sentAt`, `sentById`, `status` (`SUCCESS`/`FAILED`), `errorMessage`. Written on every attempt, success or failure, so the audit trail is complete either way.
- **`DgrReceipt`**: `receiptNo` (a sequential, FY-scoped formatted number), `fyEndYear`, `seq`, `personId`, `donorName`, encrypted `donorEmail`, `lines` (JSON array of date/amount/method), `totalAmount`, `status` (`DRAFT`/`SENDING`/`SENT`/`FAILED`/`UNKNOWN`), `sentAt`/`sentById`.

### Sending is claimed, not just checked

A DGR send first atomically flips the row from `DRAFT`/`FAILED` to `SENDING` (a conditional update that only succeeds if it's still in one of those states) *before* doing the slow work of rendering the PDF and emailing it. This means a double-click or a retry racing the original send can't both succeed, so two racing requests can't both email the donor, and a slow failure can't overwrite a fast success. A `SENDING` row is never editable or deletable. A row stuck in `SENDING` because of a mid-send crash (claim more than 15 minutes old) is treated like `UNKNOWN`: a crash can happen after the mail provider accepted the email, so it is frozen and can only be resent unchanged after staff check whether the donor received it. The resend keeps the receipt number and repeats the first attempt's stored document (issuer details and issue date, which is the first-send date), so the donor does not receive a different document under one number. A legacy stuck `SENDING` row from before those details were stored cannot be resent: the send is refused with a message asking staff to confirm with the donor and have an administrator reconcile it. A legacy `UNKNOWN` row without stored details is resent using its creation date. If a send fails with an ambiguous delivery error (the provider may have accepted the email), the receipt is marked `UNKNOWN`: it is frozen (no edit, no delete) and can only be resent unchanged after staff check whether the donor received it. The list shows the sent date only for `SENT` receipts.

### Never logging the raw delivery error

Every failure path logs a stable, non-identifying message (and the numeric transaction/receipt id) — never the raw SMTP/mail-library error text, because that text can embed the recipient's actual email address. This keeps the parish's server logs from becoming an incidental store of donor PII.

### Financial year on a receipt

A DGR receipt's financial year is set once at creation and can't be changed afterward — editing a receipt re-validates every donation line still falls inside its *original* year, so a crafted or careless edit can't smuggle a next-year gift into an already-issued year's total. The year label itself adapts to the configured FY start month (see [Accounting Overview](/parishcrm/docs/accounting-overview/)): a July-start FY prints as "2025–26", a January-start install prints a single calendar year.

### Church identity and receipt wording

The parish name/address/ABN/email shown on both receipt types comes from App Settings → General (`AppSetting`), falling back to the `CHURCH_*` environment defaults until an ADMIN fills that in. The DGR receipt's document title, total-label wording, legal/tax-deductibility paragraph, and the "covered period" sentence are all editable per install under App Settings → Receipts, with a receipt numbering prefix (default `DGR`) — so the exact statutory wording for a given country/region can be customised without a code change.

The DGR receipt list does not send donor email addresses to `AUDITOR` accounts.

## Configuration

| Variable | Purpose |
|----------|---------|
| `CHURCH_NAME`, `CHURCH_ADDRESS`, `CHURCH_ABN`, `CHURCH_WEBSITE` | Default parish identity shown on receipts until overridden in Settings |
| SMTP credentials (see the app's `.env.example`) | Outbound email delivery for both receipt types — required at boot unless local-dev OTP is disabled |

Receipt document wording (title, totals label, legal text, numbering prefix, covered-period sentence) is configured in-app under Settings, not via environment variables.
