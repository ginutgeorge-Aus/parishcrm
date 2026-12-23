---
title: "Sunday School"
description: "Set up Sunday School classes for each school year, assign teachers, enrol children from People, take the class roll on a phone, record exam marks, see attendance and exam progress per grade, class and child, and roll the whole school over to next year in one step."
---

Sunday School lives under **Community → Sunday School** (`/sunday-school`). Classes belong to a
school year (the calendar year). ADMIN, PASTOR, OFFICE_ADMIN and **Headmaster** can set classes up;
VIEWER can look but not change anything. **Teacher** logins only see the classes they are assigned to
(see [Who sees what](#who-sees-what)).

## Using it

- **Classes** — *New class* asks for a name ("Years 1–2"), a **level** (0 = Kindy/Prep, 1 = Year 1 …)
  and an optional **location** (campus, room or group). Level orders the list and decides where
  children move at rollover. Use the year arrows to look at other years.
- **Teachers** — on a class, *Add teacher* lists people tagged **Sunday school teacher** on their
  profile ([People and Families](/parishcrm/docs/people-and-families/)). Each teacher shows their WWCC status, so gaps are visible
  where the class is managed.
- **Children** — *Add children* searches people not in this class: type at least two letters of a
  name or family name and press *Search* (up to 30 matches, names only). *Children only* (on by
  default) limits the search to people whose family role is Child. Ticked people stay ticked across
  searches until you enrol them. A child can be in one class per year: enrolling a child
  who is already in another class moves them. The child's class also shows on their profile.
- **Import enrolments (CSV)** — on the class list, *Import enrolments (CSV)* enrols many children at once
  into the classes of the year you are viewing. Columns: `family_name`, `first_name`, `last_name`,
  `class_name`, and an optional `location` (only needed when two classes that year share a name).
  Each student must already be in People: they are matched by family name plus first and last name
  (ignoring case), the same way the family CSV import identifies a person, and the class by name
  within the year. *Check file* shows a row-by-row preview (Enrol, Move, Already in class, or Error
  with the reason). Nothing is written until every row is valid; fix the file and check again.
  Importing runs in one step and is safe to repeat: students already in their class are left
  alone, and a student enrolled in another class that year is moved, as with *Add children*. Locked
  years cannot be imported into. Up to 2000 rows and 1 MB per file. The import is in the audit log.
- **Export roster (CSV)** — on a class, *Export roster (CSV)* downloads the class's children (student,
  family, class, level, location, year), the same names the class page shows. Anyone who can open the
  class page can export it.
- **Archive** — removing a class archives it; enrolments and attendance history are kept.
- **Restore** — archived classes are listed under **Archived classes** at the bottom of the class list (managers only, shown while the year is open; an admin must unlock a locked year first). **Restore** returns a class with its enrolments and history. A class in a locked year can't be restored.
- **Roll over to next year** — on the class list, once per year. The confirm box previews what will happen (classes and teacher assignments copied, children moved up, children left to place by hand). It copies every active class and its
  still-tagged teachers into next year and moves each child up one level at the same location. Children in the
  top class, or where two next-level classes exist at the same location, are left for you to place.
  Only this school year or last year can be rolled over.
  Rolling over **locks the year you rolled from**: its classes, teachers, enrolments, roll markers and
  rolls become read-only (a *Locked* badge shows, and edit controls are hidden), so history can't drift
  after children have moved on. An **admin** can reopen a locked year with **Unlock year** on the class list, and can lock an open past year that has classes with **Lock year**; both ask to confirm. Roll over into a locked year is refused. Locking blocks edits to that year's classes, enrolments and rolls until an admin unlocks it, and a person with Sunday School history in a locked year can't be permanently deleted (archive their family instead). Years rolled over before this feature arrived aren't locked automatically — use **Lock year** to close them.
  **Undo roll over** (admin only) appears on the new year's class list while the source year is still locked: it deletes the new year's classes (with their teachers, enrolments and roll marker assignments, so assign those logins again after redoing the roll over) and reopens the source year, so a mistaken roll over can be redone. It only works on a year that a roll over filled, and is refused once the new year has any rolls, exams or messages, once classes or children (still enrolled) were added to it after the roll over, or if the new year is locked.

### Taking the roll

Open a class and press **Take roll** (`/sunday-school/[id]/roll`). The date defaults to today (a
past year's class opens on 31 December instead); change it to enter an earlier week. Each child has **Present**, **Late** and **Absent** buttons:
one tap marks, tapping the same button again clears it. **Mark unmarked present** fills in
everyone you haven't marked, so for a full class you tap only the absentees. Counts at the top
update as you go. Late counts as attended. The class page lists the last ten rolls with their
counts.

Volunteer teachers don't need dashboard access: create a login with the **Teacher** role
(Users → New user), then add it under **Roll markers** on the class. On their phone they sign in,
land on **Classes** (`/my-classes`) and see only the classes they're assigned to. A teacher can be
assigned to any number of classes, and a class can have several. VIEWER accounts can see rolls but not
change them. (Older Event organiser logins that were assigned to classes keep working; the upgrade
converted the ones used only for rolls to Teacher.) Rolls for archived classes, and for a year that has been rolled over, are read-only. Future dates, and dates outside the class's
year, are refused. **Mark unmarked present** on a past date skips children who joined the class after that date. A roll marker can still be removed from an archived class or a locked year. When **Child-safety clearances** is switched on, link each roll marker login to its person record (the select under its name): the class shows a warning when that person's Working With Children Check is missing, unverified or expired, or when the login isn't linked. The warning never blocks taking the roll.

### Exams

Open a class and press **Exams** (`/sunday-school/[id]/exams`). *Add an exam* takes a name ("Term 2
Bible"), a date and **total marks**. A class can have any number of exams in its year; use a
separate exam for each subject. Press **Edit** beside an exam to change its name, date or total
marks, or **Archive** to remove it from the list (its scores are kept). Headmasters, editors
(ADMIN, PASTOR, OFFICE_ADMIN) see Edit and Archive, plus an **Archived exams** list with **Restore** (refused if a live
exam with the same name and date exists; shown only on an open year's live class, since a locked year or archived class is read-only); teachers assigned to the class see Edit only (archiving and restoring
are for managers); read-only roles such as VIEWER see neither.

An exam cannot repeat another's name and date, and the total cannot go below a score already
entered.

Open an exam to enter a **score** for each enrolled child, from 0 up to the total marks. A child
with no score is simply "not marked". There is no pass or fail and no ranking.

Scores stay with the class and year the exam belongs to, so moving a child later does not change
past results. Exams in a locked year are read-only, and every change is in the audit log.

### Progress

Progress pages show attendance and exam marks together, read-only:

- **By grade and class** — press the year's progress link (for example **2026 progress**) on the Sunday School page
  (`/sunday-school/progress`). Each level (grade) and each class shows its attendance rate and
  exam average for that school year. Archived classes are included, marked **Archived**, so each
  grade's figure matches its classes. Use the year arrows to look back.
- **One class** — press **Progress** on a class (`/sunday-school/[id]/progress`). The class
  totals, then one row per enrolled child, in name order.
- **One child** — press a child's name there. Every roll (present, late, absent or not marked)
  and every exam with their score out of the total. Rolls and exams from before the child was
  enrolled are left out unless the child has a mark or score on them. A child moved from another
  class counts as enrolled from the day of the move, so the new class's earlier rolls and exams
  are left out the same way.

**Attendance** is present or late, out of the rolls where the child was marked; a roll where they
were not marked counts neither way. **Exams** is the average of each score as a percent of that
exam's total, every result counting the same, rounded once to a whole percent. Only children
still enrolled (and not archived) and live exams count, so the class figure is always the total
of the rows shown. A dash means there is nothing marked yet. A rate shows 100% only when nobody was absent, and 0% only when nobody
attended. An exam result with a broken score or a zero total isn't averaged; the page says how
many results were not counted. Children are listed by name, never ranked.

ADMIN, PASTOR, OFFICE_ADMIN, Headmaster and VIEWER can open progress pages. Teacher logins
cannot yet.

### Parent registration (optional)

Turn on **Settings → Features → Sunday School parent registration** (off by default) to publish a
public form at `/sundayschoolform`. A parent enters their own details, a required home address (street, suburb, state, 4-digit postcode), one to six children (name,
date of birth, gender (male or female, required), school grade, optional allergies or medical needs), an emergency contact, a photo
consent tick and a privacy-notice tick. Link to it from your parish website; it needs no login and is
protected by the same spam checks as the membership form (hidden honeypot field, Cloudflare Turnstile
when configured, and per-address rate limits).

If a parent presses submit again because the page never confirmed (a lost connection), the form
resends a random key it made when the page loaded, so the second try is recognised and does not add a
second request.

#### Registration fee (optional)

Set **Settings → General → App Settings → Sunday School fee per child** to charge a fee. Leave it
blank (or 0) for no fee: the form then asks for no payment, as before. With a fee set, the form shows
the per-child fee and a total that follows the number of children, and the parent must choose how to
pay before they can submit. The server works out the fee from your setting and the number of children;
the browser never sends an amount. The smallest fee is 0.50 per child (Stripe's card minimum).

- **Pay online by card**: offered when Stripe is configured on the server (see
  [Card Payments (Stripe)](/parishcrm/docs/card-payments-stripe/)). The parent is sent to Stripe's
  hosted page (cards only). The webhook marks the request **Paid** once the charge matches the stored fee.
  No card fee is added on top (the church absorbs it). If the parent backs out of the Stripe page, the
  request stays on file as **Not yet paid** and the page they return to offers **Try card payment again**
  (card only: there is no switch to bank transfer from there); pressing Send again on the same form also
  reopens the checkout, including after it expired. If a payment settles for a request staff already
  rejected, it is not marked paid and the ops alert email asks you to refund or reinstate it by hand. Card
  checkout is card only, so a declined card is simply retried on Stripe's page and is not recorded. If a delayed
  payment method is ever enabled, its failure is recorded in the audit log and alerts ops; the request stays
  **Not yet paid**.
- **Pay by bank transfer**: offered when **Sunday School bank BSB** and **Sunday School bank account
  number** are both set (the BSB must be 6 digits, e.g. `123-456`). After submitting, the parent sees the
  BSB, account number, amount and a reference such as `SS-42`. You can also fill in the optional
  **Sunday School bank account name** (up to 60 characters); when set, it is shown to the parent as
  the name on the account. The amount and reference come from the
  stored request through a signed link, never from the web address. When the money arrives, press
  **Mark paid** on the request and confirm the prompt. Approving a
  request does not require payment first: once approved it leaves the review queue and appears under
  **Approved, awaiting bank transfer** on the same page until you mark it paid. Only an unpaid
  bank-transfer request can be marked by hand; card payments are marked only by Stripe.
- If the fee setting cannot be read when a parent submits, the form asks them to try again rather than
  saving a request without a fee.
- The registrations page shows 50 requests at a time in each list (pending, and approved awaiting
  bank transfer); use **Next 50 / Previous 50** under the list to see the rest.
- If a fee is set but neither card nor bank transfer is available, the form asks for no payment. The exception
  is a fee below 0.50 per child with card as the only way to pay: card cannot charge that, so the form cannot be
  submitted until you raise the fee or add bank details (it never turns into a free registration).

Each request shows its fee, method and **Paid / Not yet paid** status in the review queue. Payment does
not decide approval: staff still approve or reject as usual. Refunds are done in the Stripe dashboard
and are not reflected in the queue; reconcile them by hand. A request whose fee is marked **Paid** cannot be
rejected until the administrator reconciles the payment.

Submitting creates a **pending request only**: no person, family or enrolment exists yet. Editors
(ADMIN, PASTOR, OFFICE_ADMIN) review requests under **Sunday School → Registrations**
(`/sunday-school/registrations`; Headmasters and Teachers cannot, because it shows parent contact
details). For each request choose a family (create a new one, or add to a matching existing family
found by email, mobile or surname) and, per child, a class for the current school year or "Don't
enrol yet", then **Approve**. Approval creates the parent (classified Visitor) and children
(classified Student) unless they are already in that family, and enrols the children you gave a
class. For a **new** child, the school grade and photo consent go in the child's encrypted notes and
the allergies in their pastoral notes (visible to the same roles as other pastoral notes, not to
read-only viewers); the parent's note goes on the parent. A child who is **already in the family** is
matched by name: the same grade, photo consent and allergy lines are **added below** their existing
notes and pastoral notes (nothing is overwritten), a missing date of birth or emergency contact is
filled in, and the class you pick adds or moves their enrolment as usual. If the parent is already
in the family, their note is added below their existing notes. A **new** family gets the submitted home address (stored encrypted); a family you merge into keeps its address by default (the approval screen shows both and lets you pick the submitted one), and a family with no address always gets the submitted one. Two people in one request cannot share
a name. Approval stops with a message, and nothing is saved, when: an adult in the family has a
child's name (or a child has the parent's name); an archived person holds a submitted name (restore
them first); a same-named child has a different date of birth (a different child, so check the
family or create a new one); or the added lines would make an existing person's notes longer than
the person form allows (shorten them first). If the check for matching families fails, the request
says so and **Approve** stays off until you reload the page. The parent is not opted in to email.
**Reject** discards the request,
with an optional private note; a request that cannot be read can only be rejected. Allergies and medical notes show to admins and pastors only (they become pastoral notes on approval); office admins see that notes were provided. Decided requests
are scrubbed 12 months after the decision, and requests nobody decided 12 months after submission (payload, email, mobile and review note are blanked and
the parent name is replaced with "Redacted"; the decision, reviewer and linked family stay) by the
same monthly purge as membership applications (with `IN_APP_CRON=false`, run `scripts/purge-sunday-school-registration-pii.ts` monthly instead; see [Scheduled Jobs](/parishcrm/docs/scheduled-jobs/)). The page is unavailable, and the form returns "no longer
available", while the feature is off. The queue shows the 50 oldest pending requests and says so
when more are waiting.

### Emailing parents

Anyone who can take a class's roll can email that class's parents. Press **Email parents** on the
class (`/sunday-school/[id]/message`, or **Email parents** next to the class on `/my-classes` for a
Teacher login), tick the children, and write a subject (up to 200 characters) and a plain-text
message (up to 10,000 characters). On a roll that has absentees, **Email parents of absent
students** opens the same page with only the children marked absent that day ticked.

Emails are only ever sent by hand. Nothing goes out automatically when a child is marked absent.

- **Who gets it**: the HEAD and SPOUSE of each ticked child's family who have a readable email
  address and have not opted out of email. A parent of two ticked siblings gets one email.
- **Skipped children**: a child whose family has no HEAD/SPOUSE, or none that can be emailed, is
  listed by name with the reason. Addresses are never shown.
- **Privacy**: every parent gets their own separate email, so no parent sees another's address.
  When the church has a contact address saved in Settings, replies go to it and each email says how
  to stop receiving them. Replies are not processed automatically: the office turns email consent
  off by hand. A parent who opts out, is archived, or whose address is removed is skipped even if
  the email was already queued, and this is re-checked on every retry.
- Each email greets the parent by first name and ends with the class and church name. One send
  per class every 5 minutes. To stop misuse, one send reaches at most 200 parents, and one person can make 10 sends per hour and 30 per day. The subject and message text are stored encrypted. A class in a locked (rolled-over) year cannot be emailed. The children are chosen when you press send: a child who is archived or leaves the class after that is not re-checked on a retry, so their parents still receive the queued email.
- Sent emails are listed on the class page and the email page with how many were sent, failed,
  unconfirmed (the mail server gave an unclear answer, so it is never resent) or still queued. Failed sends retry automatically, up to 3 attempts within 7 days (attempts aborted by a mail outage are not counted); an unconfirmed send is never retried, and anything still queued after 7 days is closed as failed or unconfirmed. Each send is in the audit log
  (counts only, no addresses).

### Reports and export

The class page has a "Reports and export" card. Pick a report, a date range (it starts as the class's
school year; the most you can export at once is 2 years) and CSV or PDF:

- **Class attendance summary**: one row per child with present, late, absent, unmarked and attendance rate.
- **Student attendance history**: one row per child per roll date.
- **Exam results**: children by exams, score / total in each cell, plus each child's average. Archived exams are left out.

Reports list enrolled children only (adults are never included) and carry at most 5,000 rows; a longer report is cut and the file ends with a note saying so (CSV downloads also send `X-Export-Truncated`). For the history report, narrow the date range to see the rest.

The numbers use the same rules as the progress pages (rolls before a child joined are left out, unmarked
is not absent). Everyone who can open progress pages can export; each export is written to the audit log.
CSV cells that start with `=`, `+`, `-` or `@` are prefixed with `'` so spreadsheets never run them as formulas.

### Badges and QR check-in

On a class page, **Print badges** opens an A4 sheet of cut-out cards (eight per page), one for each
enrolled child, with their name, class, year, church name and a QR code. Only people who can set up
classes (ADMIN, PASTOR, OFFICE_ADMIN, Headmaster) can print them.

On the roll page, **Scan badges** opens the camera. Point it at a badge and the child is marked
present; the screen shows their name and "marked present". The camera stays open so you can scan a
queue of children. A child already marked Present or Late is left as is ("already marked"), and one
marked Absent becomes Present, the same as tapping Present by hand. The QR identifies the child only;
the class name on the card is just a label. A scan is accepted when the child is enrolled in the class
being scanned right now, so after a class move an old card still works in the new class and fails in
the old one. A badge scanned in a class the child is not in, a
child who has left the class, or a code that did not come from this app shows an error and marks
nothing. Scanning follows the same rules as marking by hand: assigned teachers and roll markers can
scan for their own classes, and a locked year cannot be changed.

The QR holds only a number and a signature made with a key derived from your server's encryption
key, so it carries no name or contact detail and cannot be forged. It needs no new setting.

### Who sees what

| Role | Sunday School access |
|---|---|
| ADMIN, PASTOR, OFFICE_ADMIN | Everything: classes, teachers, enrolment, rolls, exams, rollover |
| **Headmaster** | All classes: setup, enrolment (children only, not adults), rolls, exams, rollover. Nothing outside Sunday School: no People, accounting or pastoral notes. Can reach their own account page and help |
| **Teacher** | Only classes they are assigned to (`/my-classes`): see the children, take the roll, enter exam marks, email the class's parents. Cannot change class setup. Sees child names and class only, no family contact details |
| VIEWER | Read-only |

There can be several Headmasters. OFFICE_ADMIN and ADMIN can create Headmaster and Teacher logins
under Users; only ADMIN can assign ADMIN or PASTOR.

## How it works

Classes, teacher links and enrolments are three tables keyed to People; nothing here is
encrypted because it holds only names you already see in People, class names and levels. The one
exception is parent registration requests, which hold contact details and children's health notes:
the request details (parent, children, allergies, emergency contact), the parent's email and mobile,
and any review note are encrypted at rest (AES-256-GCM, with blind indexes for the family match).
The parent's name is kept in plain text on the pending row so staff can match by surname; it is
replaced with "Redacted" when the request is purged. The allergies move into the child's encrypted
pastoral notes only on approval.
One-class-per-child-per-year is enforced by the database. Every change made through Sunday School is written to the audit log.

A roll (one per class and date) is created on the first mark; a child with no mark has no row.
Each mark records who marked it and when. A child moved to another class keeps their earlier
marks, and still shows on those past rolls tagged "not enrolled"; while the year is unlocked such a
mark can be changed but not cleared, so it is never lost by a stray tap. Every mark, bulk action and
roll-marker change is in the audit log.
