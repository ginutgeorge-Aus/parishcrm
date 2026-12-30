// Code-defined verification checkpoints — the source of truth for the ADMIN
// /verify page. At release time, add an entry per shipped feature/bugfix
// (newest first), alongside the CHANGELOG + whatsNew updates.
//
// `id` is a PERMANENT anchor for stored results (CheckpointResult.checkpointId).
// Never change or reuse a shipped id; editing area/title/steps text is fine.
//
// `version` must be a real release tag. Release gate: the testCheckpoints test
// fails until at least one entry exists for the package.json version, so the
// release PR needs checkpoints added alongside its WHATS_NEW entry.
// The v1.0.0 entries below shipped under the old pre-OSS numbering (v1.19/v1.21)
// and were relabelled to v1.0.0, the first tag of the reset version line.

export type TestCheckpoint = {
  id: string // stable, unique — e.g. "v1.19.0-verify-page"
  version: string // git tag this shipped in, e.g. "v1.19.0"
  area: string // grouping label, e.g. "Events"
  title: string // short human name of the thing to test
  steps: string // plain-English steps to verify it works
}

export const TEST_CHECKPOINTS: TestCheckpoint[] = [
  {
    id: "v1.24.1-dgr-bulk-retry",
    version: "v1.24.1",
    area: "Accounting",
    title: "Bulk DGR send retries failed receipts in turn",
    steps:
      "Open the DGR receipts page → run the bulk send for a financial year where at least one receipt cannot be delivered → reload and run it again → confirm other unsent receipts are still attempted and already-sent ones are not sent again.",
  },
  {
    id: "v1.24.0-accounting-reverse",
    version: "v1.24.0",
    area: "Accounting",
    title: "Reverse and re-enter a transaction",
    steps:
      "On Accounting → Transactions, signed in as an administrator or pastor, reverse an unreconciled entry and choose re-enter → confirm an offsetting negative entry is dated today and the new-transaction form is pre-filled.",
  },
  {
    id: "v1.24.0-dgr-bulk-send",
    version: "v1.24.0",
    area: "Accounting",
    title: "Bulk send unsent DGR receipts",
    steps:
      "Open the DGR receipts page → pick a financial year → use the bulk send action → confirm unsent receipts are emailed and already-sent ones are not sent again.",
  },
  {
    id: "v1.24.0-reconcile-outstanding",
    version: "v1.24.0",
    area: "Accounting",
    title: "Outstanding items while reconciling",
    steps:
      "Open a reconciliation → save a statement balance → confirm the Outstanding items panel shows unreconciled deposits, payments and the difference from the book balance.",
  },
  {
    id: "v1.24.0-petty-cash-on-hand",
    version: "v1.24.0",
    area: "Petty Cash",
    title: "Cash-on-hand figure",
    steps:
      "Open the Petty Cash list → confirm one cash-on-hand figure shows and does not change with list filters → where it differs from the cash ledger, the difference is shown.",
  },
  {
    id: "v1.24.0-deceased-flag",
    version: "v1.24.0",
    area: "People",
    title: "Deceased flag stops greetings",
    steps:
      "Open a test person → Mark deceased → confirm the badge shows and they are gone from the Birthdays and Anniversaries lists → Clear deceased.",
  },
  {
    id: "v1.24.0-waitlist-email",
    version: "v1.24.0",
    area: "Events",
    title: "Waitlist email on cancellation",
    steps:
      "On a full capacity-limited ticket type with a test waitlist entry, cancel a registration as staff → confirm the waitlisted address receives an email.",
  },
  {
    id: "v1.24.0-door-checkin",
    version: "v1.24.0",
    area: "Events",
    title: "Faster door check-in",
    steps:
      "On an event check-in screen, search by registrant name → confirm unpaid registrations show a badge and Check in all appears when one registration matches.",
  },
  {
    id: "v1.24.0-ss-restore-rollover",
    version: "v1.24.0",
    area: "Sunday school",
    title: "Restore and roll over preview",
    steps:
      "Archive a test class → restore it from the class list → start a roll over and confirm the preview shows counts before anything changes.",
  },
  {
    id: "v1.24.0-ss-card-fee",
    version: "v1.24.0",
    area: "Sunday school",
    title: "Card fee shown at checkout",
    steps:
      "Register a test child and choose card payment → confirm checkout shows a separate card processing fee line; bank transfer adds no fee.",
  },
  {
    id: "v1.23.0-ss-qr-checkin",
    version: "v1.23.0",
    area: "Sunday school",
    title: "QR badge scan check-in",
    steps:
      "Open a Sunday school class → print or view a child's QR badge → scan it on the check-in screen → confirm the child is marked present once and a repeat scan does not double-count.",
  },
  {
    id: "v1.23.0-ss-class-reports",
    version: "v1.23.0",
    area: "Sunday school",
    title: "Class reports export to CSV and PDF",
    steps:
      "Open Sunday school → Reports → pick a class → export CSV and PDF → confirm both download and the PDF header repeats on every page.",
  },
  {
    id: "v1.23.0-ss-registration-gender-fee",
    version: "v1.23.0",
    area: "Sunday school",
    title: "Registration requires gender and fee payment",
    steps:
      "Open the public Sunday school registration form → submit without a child's gender and confirm a clear error → complete it with father, mother, gender and card or bank-transfer payment → confirm it appears for staff review.",
  },
  {
    id: "v1.23.0-events-price-preview",
    version: "v1.23.0",
    area: "Events",
    title: "Waiver-aware price preview and reference search",
    steps:
      "Open a public event registration with a waiver-eligible option → confirm the price preview and card fee match the final charge → in the admin registrations list, search by registration reference and confirm the match appears.",
  },
  {
    id: "v1.22.0-teal-accent",
    version: "v1.22.0",
    area: "UI",
    title: "Teal default accent",
    steps:
      "Open the dashboard, People and Settings → confirm buttons, links and focus rings use the teal accent (or your brand colour if THEME_ACCENT is set) → check text is readable in both light and dark mode.",
  },
  {
    id: "v1.21.1-image-publishes",
    version: "v1.21.1",
    area: "Platform",
    title: "App starts and signs in from the published image",
    steps:
      "Pull the v1.21.1 image and start it → open the app → confirm the login page loads and you can sign in.",
  },
  {
    id: "v1.21.0-empty-states",
    version: "v1.21.0",
    area: "UI",
    title: "Empty lists show a helpful message",
    steps:
      "Open a list page (e.g. DGR receipts) → apply a filter that matches nothing → confirm an empty-state message appears with a Clear filters button → click it and confirm rows return.",
  },
  {
    id: "v1.21.0-toasts",
    version: "v1.21.0",
    area: "UI",
    title: "Action confirmations appear as toasts",
    steps:
      "Edit and save a record → confirm a success toast appears and fades → trigger a validation error and confirm an error toast appears.",
  },
  {
    id: "v1.21.0-event-registration-nonce",
    version: "v1.21.0",
    area: "Events",
    title: "Public event registration rejects duplicate submits",
    steps:
      "Open a public event registration form → submit once and confirm success → resubmit the same form (back button / double click) and confirm it is rejected, not duplicated.",
  },
  {
    id: "v1.20.1-image-security-update",
    version: "v1.20.1",
    area: "Platform",
    title: "App starts and signs in after the image security update",
    steps:
      "Open the app after deploy → sign in with 2FA → open the dashboard → confirm pages load and /api/health reports ok.",
  },
  {
    id: "v1.20.0-events-reactivate-registration",
    version: "v1.20.0",
    area: "Events",
    title: "Cancelled registrations can be reactivated",
    steps:
      "Open an event with a cancelled registration → click Reactivate → confirm it returns to active and counts toward capacity.",
  },
  {
    id: "v1.20.0-bank-import-learned-rules",
    version: "v1.20.0",
    area: "Accounting",
    title: "Bank import learns categorisation rules",
    steps:
      "Import a bank PDF → change a row's category and approve → import another statement with the same payee → confirm it is pre-categorised.",
  },
  {
    id: "v1.20.0-password-min-length",
    version: "v1.20.0",
    area: "Security",
    title: "Passwords need at least 10 characters",
    steps:
      "Try to set a 9-character or common password → confirm it is rejected; set a 10+ character unique password → confirm it saves.",
  },
  {
    id: "v1.19.0-roster-organiser-portal",
    version: "v1.19.0",
    area: "Roster",
    title: "Group leaders can edit their roster roles in the organiser portal",
    steps:
      "Sign in as a roster group leader → open the organiser portal → edit a role assignment → confirm it saves and the assignee gets an assignment email.",
  },
  {
    id: "v1.19.0-roster-confirm-decline-link",
    version: "v1.19.0",
    area: "Roster",
    title: "Volunteers can confirm or decline from the email link",
    steps:
      "Open the confirm link from a roster assignment email → confirm → check the roster shows Confirmed. Repeat with the decline link on another assignment.",
  },
  {
    id: "v1.19.0-fundraiser-edit-unit-price",
    version: "v1.19.0",
    area: "Fundraisers",
    title: "An entry's unit price can be edited",
    steps:
      "Open a fundraiser entry → change the unit price → save → confirm the new price and total show on the entry.",
  },
  {
    id: "v1.18.0-petty-cash-carry-forward",
    version: "v1.18.0",
    area: "Petty cash",
    title: "Counted cash carries forward and a transfer can be corrected",
    steps:
      "Open Petty cash → close a session with a counted amount → open the next session and confirm the opening balance equals the count → edit a transfer's amount and confirm the balance updates.",
  },
  {
    id: "v1.18.0-dgr-receipt-frozen",
    version: "v1.18.0",
    area: "Giving",
    title: "Sent donation receipt is frozen and can be resent unchanged",
    steps:
      "Open Giving → send a receipt → confirm it shows as sent and cannot be edited → resend it and confirm the PDF matches the original.",
  },
  {
    id: "v1.18.0-sacrament-register-pagination",
    version: "v1.18.0",
    area: "Sacraments",
    title: "Sacrament register is paginated",
    steps:
      "Open Sacraments → confirm a loading skeleton shows then the first page of records → move to the next page and confirm the records change.",
  },
  {
    id: "v1.18.0-paid-event-publish-guard",
    version: "v1.18.0",
    area: "Events",
    title: "Paid event cannot be published without a way to pay",
    steps:
      "Create a paid event with no payment method enabled → try to publish → confirm it is blocked with an explanation → enable a payment method and confirm publishing works.",
  },
  {
    id: "v1.17.0-pastoral-followups-prayer",
    version: "v1.17.0",
    area: "Pastoral",
    title: "Follow-up tasks and prayer requests can be added and edited",
    steps:
      "Open Pastoral → add a follow-up task for a person and a prayer request → edit the prayer request → confirm both save and show in their lists.",
  },
  {
    id: "v1.17.0-staff-roster",
    version: "v1.17.0",
    area: "Roster",
    title: "Staff roster shows duties and unavailability",
    steps:
      "Open Roster → mark a date as unavailable → confirm it shows on the roster → copy the personal calendar link and confirm it loads as an .ics feed.",
  },
  {
    id: "v1.17.0-sacrament-register",
    version: "v1.17.0",
    area: "Sacraments",
    title: "Sacrament record can be added and a certificate printed",
    steps:
      "Open Sacraments → add a record → confirm it gets a register number → download its certificate PDF and check the details.",
  },
  {
    id: "v1.17.0-optional-event-slug",
    version: "v1.17.0",
    area: "Events",
    title: "Event can be created without a slug",
    steps:
      "Create an event and leave the slug empty → confirm it saves and shows in the events list.",
  },
  {
    id: "v1.16.0-sunday-school-progress",
    version: "v1.16.0",
    area: "Sunday School",
    title: "Class and child progress pages show attendance and exam results",
    steps:
      "Open a Sunday school class → Progress → confirm the year overview shows attendance rates and exam averages → open a child → confirm their attendance and exam marks match the roll and exam pages.",
  },
  {
    id: "v1.16.0-fundraiser-delivery-price",
    version: "v1.16.0",
    area: "Events",
    title: "Fundraiser order picks pickup or delivery price",
    steps:
      "Open an event fundraiser → set a pickup price and a delivery price → add one pickup and one delivery order → confirm each row uses its own price and the total adds up.",
  },
  {
    id: "v1.15.0-event-fundraiser",
    version: "v1.15.0",
    area: "Events",
    title: "Event fundraiser accepts a card payment",
    steps:
      "Open an event → enable the fundraiser → open the public page → donate with a Stripe test card → confirm the total updates and the donation appears in the event.",
  },
  {
    id: "v1.15.0-groups-email",
    version: "v1.15.0",
    area: "Groups",
    title: "Group leader can email group members",
    steps:
      "Open Groups → pick a group → compose an email → send → confirm it shows in the group's history.",
  },
  {
    id: "v1.15.0-giving-statements",
    version: "v1.15.0",
    area: "Giving",
    title: "Annual giving statement per family",
    steps:
      "Open Giving → choose a family and year → generate the statement → confirm totals match the family's donations.",
  },
  {
    id: "v1.15.0-service-attendance",
    version: "v1.15.0",
    area: "Attendance",
    title: "Service headcount attendance and trends",
    steps:
      "Open Attendance → record a service headcount → confirm it saves and appears in the trends view.",
  },
  {
    id: "v1.15.0-sunday-school-exam-marks",
    version: "v1.15.0",
    area: "Sunday school",
    title: "Exam marks entry with teacher role",
    steps:
      "Sign in as a teacher → open Sunday school → enter exam marks for a student → confirm they save and the headmaster can see them.",
  },
  {
    id: "v1.14.2-release-smoke",
    version: "v1.14.2",
    area: "General",
    title: "Docker image installs and app starts after v1.14.2 upgrade",
    steps:
      "Open the app after the upgrade → sign in → open the dashboard and the What's New page → confirm v1.14.2 is shown and pages load without errors.",
  },
  {
    id: "v1.14.1-release-smoke",
    version: "v1.14.1",
    area: "General",
    title: "Docker image installs and app starts after v1.14.1 upgrade",
    steps:
      "Open the app after the upgrade → sign in → open the dashboard and the What's New page → confirm v1.14.1 is shown and pages load without errors.",
  },
  {
    id: "v1.14.0-petty-cash-no-duplicates",
    version: "v1.14.0",
    area: "Petty cash",
    title: "Retried petty cash entries do not duplicate",
    steps:
      "Open Petty cash → add a receipt or expense and submit → double-click submit or refresh and resubmit → confirm only one entry is created.",
  },
  {
    id: "v1.14.0-venue-sent-month-warning",
    version: "v1.14.0",
    area: "Venue",
    title: "Venue invoice shows sent-month warning",
    steps:
      "Open Venue usage → pick a request whose month was already sent → confirm a warning shows before sending again.",
  },
  {
    id: "v1.13.1-release-smoke",
    version: "v1.13.1",
    area: "General",
    title: "App starts and signs in after upgrade",
    steps:
      "Open the app after the upgrade → sign in → open the dashboard and the What's New page → confirm v1.13.1 is shown and pages load without errors.",
  },
  {
    id: "v1.13.0-organiser-edit-event",
    version: "v1.13.0",
    area: "Events",
    title: "Organiser edits own event",
    steps:
      "Sign in as an event organiser → open an event you manage → edit its details and save → confirm the change shows; confirm an event you do not manage cannot be edited.",
  },
  {
    id: "v1.13.0-venue-past-time-edit",
    version: "v1.13.0",
    area: "Venue",
    title: "Correct times on a past venue date",
    steps:
      "Open Venue usage → pick a past date the venue was already notified of → change its start or end time and save → confirm the new times show.",
  },
  {
    id: "v1.12.0-petty-cash-transfer-deposit",
    version: "v1.12.0",
    area: "Petty cash",
    title: "Pick imported deposit for a cash transfer",
    steps:
      "Import a bank statement with a cash deposit → open Petty cash → record a transfer → pick the imported deposit → confirm the transfer links to it and the deposit is no longer offered again.",
  },
  {
    id: "v1.12.0-split-same-member",
    version: "v1.12.0",
    area: "Accounting",
    title: "Same member in several split categories",
    steps:
      "In the bank import review, split one row into two categories → assign the same member to both → confirm the import accepts it and both lines save.",
  },
  {
    id: "v1.11.0-bank-import-wizard",
    version: "v1.11.0",
    area: "Accounting",
    title: "Bank statement import wizard",
    steps:
      "Open the bank import → upload an ANZ PDF, then an OFX or QIF file → step through upload, review, match and confirm → confirm rows land in the right accounts and a re-import flags possible duplicates.",
  },
  {
    id: "v1.11.0-email-footer",
    version: "v1.11.0",
    area: "Settings",
    title: "Configurable email footer",
    steps:
      "Set a footer in Settings → trigger any outgoing email (for example a test or booking email) → confirm the footer appears at the bottom → clear it and confirm it disappears.",
  },
  {
    id: "v1.11.0-venue-invoice-cc",
    version: "v1.11.0",
    area: "Venue",
    title: "Multiple invoice request CC addresses",
    steps:
      "In Settings add two CC addresses for venue invoices → send an invoice request → confirm both addresses receive a copy.",
  },
  {
    id: "v1.11.0-email-case-login",
    version: "v1.11.0",
    area: "Users",
    title: "Case-insensitive email login and uniqueness",
    steps:
      "Log in with your email typed in different capitals (password and OTP) → confirm it works → try creating a user whose email differs only by capitals → confirm it is rejected.",
  },
  {
    id: "v1.10.0-venue-bookings",
    version: "v1.10.0",
    area: "Venue",
    title: "Venue bookings list and bulk actions",
    steps:
      "With venue usage enabled, open Venue bookings → add all Sundays for a month → select several bookings and confirm them, then cancel one → confirm statuses update and the list stays correct after a page reload.",
  },
  {
    id: "v1.10.0-venue-requests",
    version: "v1.10.0",
    area: "Venue",
    title: "Booking and invoice request emails",
    steps:
      "On Venue bookings, open the booking-request panel → approve the month and send → confirm the email arrives (with the CC list from Settings) → repeat for the invoice-request panel.",
  },
  {
    id: "v1.10.0-venue-calendar",
    version: "v1.10.0",
    area: "Venue",
    title: "Public committee calendar link",
    steps:
      "Copy the calendar link from Venue bookings → open it in a private window → confirm confirmed and pending bookings show in month and list views and previous/next month work → reset the link and confirm the old link no longer opens.",
  },
  {
    id: "v1.9.1-security-smoke",
    version: "v1.9.1",
    area: "Security",
    title: "Smoke test after security dependency update",
    steps:
      "Sign in with password and OTP → open the dashboard, People and an event → open a page with images (e.g. Settings → Branding) and confirm logos load → save one small change (e.g. a person's note) and confirm it saves.",
  },
  {
    id: "v1.9.0-warm-theme",
    version: "v1.9.0",
    area: "Navigation",
    title: "Warmer theme and sentence-case labels",
    steps:
      "Open the dashboard, People and Settings → confirm the warm neutral colours and terracotta accent (or your brand colour if THEME_ACCENT is set) → confirm buttons and labels use sentence case → check text is readable in both light and dark mode.",
  },
  {
    id: "v1.9.0-setup-features",
    version: "v1.9.0",
    area: "Settings",
    title: "Setup asks which features are needed",
    steps:
      "On a fresh install (or the setup checklist as ADMIN), open the features step → turn off a feature you don't need and continue → confirm it is hidden from the sidebar afterwards and can be turned back on in Settings → Features.",
  },
  {
    id: "v1.9.0-unsaved-guard",
    version: "v1.9.0",
    area: "Settings",
    title: "Unsaved-changes warning on any navigation",
    steps:
      "In Settings, change a field without saving → click a sidebar link, a top-bar item and the browser back button in turn → confirm each time you are warned before leaving → save and confirm you can then leave without a warning.",
  },
  {
    id: "v1.9.0-blocked-switch-focus",
    version: "v1.9.0",
    area: "Settings",
    title: "Blocked feature switches stay focusable",
    steps:
      "Settings → Features → Tab through the switches with the keyboard → confirm a switch that can't be turned off still receives focus and its reason is announced or shown.",
  },
  {
    id: "v1.8.0-app-shell",
    version: "v1.8.0",
    area: "Navigation",
    title: "Top bar, New menu and user menu",
    steps:
      "On desktop, check the top bar → open the New menu and confirm it lists quick-add items you may use → click the notifications bell and confirm it opens → open your account menu and confirm Account and Sign out are there. Then sign in as a VIEWER and confirm New only shows what that role may do.",
  },
  {
    id: "v1.8.0-mobile-drawer",
    version: "v1.8.0",
    area: "Navigation",
    title: "Mobile navigation drawer",
    steps:
      "At 375px wide (phone or browser dev tools), tap the menu button → confirm the sidebar slides in as a drawer → tap a link and confirm the drawer closes and the page loads → confirm the top bar fits with no sideways scrolling.",
  },
  {
    id: "v1.8.0-settings-tabs",
    version: "v1.8.0",
    area: "Settings",
    title: "Tabbed settings area",
    steps:
      "Open Settings → confirm church and system tabs → switch between tabs and confirm each loads its own section and the current tab is highlighted → reload on a tab and confirm you stay on it → confirm tabs work by keyboard and on a phone width.",
  },
  {
    id: "v1.8.0-feature-toggles",
    version: "v1.8.0",
    area: "Settings",
    title: "Feature toggles hide nav and close routes",
    steps:
      "Settings → Features → turn one feature off (e.g. Invoices) and save → confirm it disappears from the sidebar and the New menu → open its URL directly and confirm the page is closed → turn it back on and confirm the menu item and page return.",
  },
  {
    id: "v1.8.0-concurrent-save",
    version: "v1.8.0",
    area: "Accounting",
    title: "Petty cash and transactions with two people saving",
    steps:
      "In two browser sessions, edit the same account at once: in one, deactivate a petty-cash account; in the other, add a receipt, expense or transaction to it and save → confirm the save is rejected with a clear message rather than writing to an inactive account.",
  },
  {
    id: "v1.8.0-pl-mobile",
    version: "v1.8.0",
    area: "Accounting",
    title: "Profit & Loss fits at 375px",
    steps:
      "Open Reports → Profit & Loss at 375px wide → confirm the header wraps and the year selector is fully visible with no sideways page scroll.",
  },
  {
    id: "v1.7.0-passkey-signin",
    version: "v1.7.0",
    area: "Auth",
    title: "Passkey sign-in",
    steps:
      "On the Account page add a passkey (fingerprint, face or device PIN) → sign out → choose passkey sign-in and confirm you are signed in without typing a password or code → remove the passkey and confirm it no longer works.",
  },
  {
    id: "v1.7.0-needs-attention",
    version: "v1.7.0",
    area: "Dashboard",
    title: "Needs attention list and setup checklist",
    steps:
      "Open the dashboard → confirm a Needs attention list shows items such as updates to review, transactions to reconcile or open petty-cash sessions, each linking to the right page → on a fresh install confirm the short setup checklist appears.",
  },
  {
    id: "v1.7.0-sidebar-reports",
    version: "v1.7.0",
    area: "Navigation",
    title: "Five-section sidebar and Reports hub",
    steps:
      "Confirm the sidebar groups pages into five sections → open Reports and confirm it links to every report and each link opens.",
  },
  {
    id: "v1.7.0-event-revenue-split",
    version: "v1.7.0",
    area: "Events",
    title: "Event revenue split by card and transfer",
    steps:
      "Open an event with both card and bank-transfer registrations → confirm revenue shows card and transfer separately and they add up to the total → send an invoice, change the letterhead in Branding, and confirm the already-sent invoice PDF keeps its original letterhead.",
  },
  {
    id: "v1.6.0-pl-drilldown",
    version: "v1.6.0",
    area: "Accounting",
    title: "Profit & Loss drill-down",
    steps:
      "Open Profit & Loss → click a category and confirm its transactions for the year open → in the monthly view click a month and confirm only that month's transactions show.",
  },
  {
    id: "v1.6.0-transaction-filters",
    version: "v1.6.0",
    area: "Accounting",
    title: "Transaction filters persist; month filter",
    steps:
      "On Transactions apply a filter and a month → edit a transaction and save → confirm you return to the list with the same filters still applied.",
  },
  {
    id: "v1.6.0-financial-year",
    version: "v1.6.0",
    area: "Accounting",
    title: "Financial-year label with a non-July start",
    steps:
      "Set the financial-year start month to something other than July → open a report and confirm the year label and date range match that start month.",
  },
  {
    id: "v1.5.0-invoices",
    version: "v1.5.0",
    area: "Invoices",
    title: "Invoice lifecycle",
    steps:
      "Create a draft invoice for a hall hirer → email it as a PDF (or mark it sent) → record a payment and confirm the Invoices page moves it from owed to paid → create another and void it.",
  },
  {
    id: "v1.5.0-sunday-school",
    version: "v1.5.0",
    area: "Sunday School",
    title: "Classes, roll and rollover lock",
    steps:
      "Create a class with a teacher and enrol a child → take this week's roll and confirm it saves → after rollover confirm last year's classes are locked from editing.",
  },
  {
    id: "v1.5.0-clearances",
    version: "v1.5.0",
    area: "People",
    title: "Ministry roles and WWCC / Safe Ministry clearances",
    steps:
      "On a person add a ministry role and a Working With Children Check with an expiry date → open the compliance list and confirm the person appears with the right status and expiry.",
  },
  {
    id: "v1.21.0-per-attendee-questions",
    version: "v1.0.0",
    area: "Events",
    title: "Per-attendee custom questions",
    steps:
      "On a public event with a per-attendee question (e.g. dietary), register 2 attendees and give each a different answer → export the registrations CSV and open the print sheet → confirm one row per attendee with each person's own answer (decrypted).",
  },
  {
    id: "v1.21.0-event-checkin",
    version: "v1.0.0",
    area: "Events",
    title: "Day-of check-in",
    steps:
      "Open an event's check-in screen → search an attendee by name and by reference → tap to mark present → confirm the live checked-in count goes up and the state persists on reload.",
  },
  {
    id: "v1.21.0-waitlist",
    version: "v1.0.0",
    area: "Events",
    title: "Waitlist for sold-out tickets",
    steps:
      "On a sold-out ticket type, use the public event page to join the waitlist (name + email) → as staff, open the event and confirm the waitlist entry shows → mark it notified and confirm the status updates.",
  },
  {
    id: "v1.21.0-users-last-login",
    version: "v1.0.0",
    area: "Admin",
    title: "Users list last login + lock badge",
    steps:
      "Open the Users list → confirm each user shows their last successful login → lock a test account via repeated failed logins (or check an already-locked one) and confirm the OTP-lock badge appears.",
  },
  {
    id: "v1.19.0-email-templates",
    version: "v1.0.0",
    area: "Settings",
    title: "Customisable email templates",
    steps:
      "Settings → Email → edit the welcome template's wording → check the live preview updates → click send-test-to-me and confirm the email arrives → Reset to default and confirm it reverts.",
  },
  {
    id: "v1.19.0-event-capacity-cancelled",
    version: "v1.0.0",
    area: "Events",
    title: "Cancelled registrations free up capacity",
    steps:
      "Open an event at/near capacity → cancel one paid registration → confirm the remaining-spots count goes up and a new registration can be taken.",
  },
  {
    id: "v1.19.0-registration-custom-answers",
    version: "v1.0.0",
    area: "Events",
    title: "Custom-question answers still export",
    steps:
      "Register on a public event that has custom questions (e.g. dietary) → export the event registrations CSV → confirm the answers appear correctly (decrypted) in the export.",
  },
  {
    id: "v1.19.0-church-name",
    version: "v1.0.0",
    area: "General",
    title: "Full church name shown",
    steps:
      "Check a sent receipt/welcome email and the privacy page show your church's full name, not an abbreviation. (The name comes from the CHURCH_NAME env var + the churchName setting — confirm those are set to the full name.)",
  },
  {
    id: "v1.19.0-verify-page",
    version: "v1.0.0",
    area: "Admin",
    title: "Feature verification page",
    steps:
      "Open Release Checks in the sidebar → confirm checkpoints are listed grouped by version → mark one Working and confirm the badge count drops.",
  },
  {
    id: "v1.19.0-verify-not-working",
    version: "v1.0.0",
    area: "Admin",
    title: "Not-working files a bug",
    steps:
      "On Release Checks, mark a checkpoint Not working → enter a note → confirm a GitHub issue is filed and it appears in My Feedback.",
  },
]

export function findCheckpoint(id: string): TestCheckpoint | undefined {
  return TEST_CHECKPOINTS.find((c) => c.id === id)
}
