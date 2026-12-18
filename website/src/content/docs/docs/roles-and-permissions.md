---
title: "Roles and Permissions"
description: "ParishCRM uses a single role field per user account, chosen from eight fixed roles. Every permission check in the app — page access, server actions, API routes…"
---

ParishCRM uses a single role field per user account, chosen from eight fixed roles. Every
permission check in the app — page access, server actions, API routes — reduces to a small
set of role-helper functions, so the effective permission model is centralized and
predictable rather than scattered checks. This page is the reference matrix; see
[Security-Model](/parishcrm/docs/security-model/) for how the middleware enforces the boundary and [User-Management](/parishcrm/docs/user-management/) for
how roles are assigned and changed.

## Using it

- An ADMIN or OFFICE_ADMIN sets a user's role when creating or editing their account under
  **Users** (`/users`). See [User-Management](/parishcrm/docs/user-management/) for the step-by-step.
- A user's own role determines which sidebar sections and pages they see. There is no way
  for a user to change their own role.
- If a page or button seems to be missing for a staff member, check their role against the
  matrix below before assuming it's a bug.

## How it works

All eight roles are defined once, in the Prisma `UserRole` enum, and read everywhere through a
small set of helper functions in `src/lib/roleGuard.ts`. Nothing checks `role === "ADMIN"`
inline outside that file — every gate (page, layout, server action, API route) calls one of
these helpers, so the permission boundary lives in one place.

### The eight roles

| Role | Summary |
|------|---------|
| `ADMIN` | Full access. The only role that can manage other ADMIN or PASTOR accounts, and the only role that can assign either of those roles to someone else. |
| `PASTOR` | Full content access plus pastoral notes and accounting entry, but cannot manage users. |
| `OFFICE_ADMIN` | Day-to-day office operations: people/family/event editing, read-only accounting, and user management. Accounting is read-only except two deliberate exceptions (confirmed intended): it can record and delete event fundraiser payments and mark event registrations paid. User management cannot touch ADMIN, PASTOR or other OFFICE_ADMIN accounts or grant any of those roles (escalation and peer-takeover guard). |
| `AUDITOR` | Accounting-only, read-only. Deliberately excluded from people/family records so it never sees decrypted member PII. |
| `VIEWER` | Read-only people/families/events. No pastoral notes, no accounting. |
| `EVENT_ORGANISER` | No dashboard access at all. Confined by middleware to their own assigned event's management pages, the members of groups linked to their login (`/my-groups`), the roster roles of those groups (`/my-roster`), and (legacy roll-marker logins) the rolls of assigned Sunday School classes (`/my-classes`). They can edit the public details of events they manage at /my-events/[id]/edit. |
| `HEADMASTER` | Sunday School only. Confined by middleware to `/sunday-school`, their own account page and help. All classes: setup, teachers, enrolment, rolls, exams, rollover. No people, accounting or pastoral notes. OFFICE_ADMIN may assign this role. |
| `TEACHER` | Sunday School only. Confined to `/my-classes`: the classes they are assigned to (roll markers), taking the roll and entering exam marks. Sees child names only, no contact details. OFFICE_ADMIN may assign this role. |

### Role-assignment limits (privilege escalation guard)

Because `OFFICE_ADMIN` can manage users, a naive implementation would let an `OFFICE_ADMIN`
grant themselves `ADMIN` or `PASTOR`, take over a `PASTOR` account by resetting its
password, or take over another `OFFICE_ADMIN` account the same way.
`canAssignRole(actorRole, targetRole)` in `src/lib/roleGuard.ts` closes this:

- `ADMIN` actors can assign any role to any account.
- Any other actor (in practice `OFFICE_ADMIN`, the only other role with user-management
  access) can only assign roles other than `ADMIN`, `PASTOR` and its own role, and can only
  act on target accounts that do not already hold one of those roles. So only an `ADMIN`
  creates or manages `OFFICE_ADMIN` accounts.

This is enforced server-side in `src/lib/actions/user.ts` on every mutating path — create,
update, delete, unlock, authenticator reset, passkey revoke and resend-invite — not just in
the UI. A non-ADMIN request that tries to create, edit, unlock, or delete an
ADMIN/PASTOR/OFFICE_ADMIN account, or give anyone one of those roles, is rejected with "Unauthorized" regardless of what the client sends. Some
mutations also carry the same guard into their Prisma `where` clause (and edit/delete re-check
it inside their transaction), so a target that gets promoted to ADMIN/PASTOR in the moment between the authorization check and the write simply
fails to match any row, rather than being acted on anyway.

### Last-admin protection

The system will not let the last `ADMIN` account be demoted or deleted — including by that
admin acting on their own account being impossible in the first place (self-delete and
self-unlock are separately blocked). The count of other active ADMIN accounts is re-checked
inside the same database transaction that performs the demotion or deletion, under
serializable isolation, so two concurrent admin actions can't race their way to zero admins.
See [User-Management](/parishcrm/docs/user-management/) for details.

### Full feature × role matrix

| Feature / capability | ADMIN | PASTOR | OFFICE_ADMIN | AUDITOR | VIEWER | EVENT_ORGANISER | HEADMASTER | TEACHER |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| Dashboard / sidebar access | Yes | Yes | Yes | Yes | Yes | No — confined to `/my-events`, `/my-classes` and `/my-groups` | No — `/sunday-school` only | No — `/my-classes` only |
| View people & families | Yes | Yes | Yes | No | Yes | No | No | No |
| Edit people & families / events | Yes | Yes | Yes | No | No | Own assigned events: details only (not pricing, publishing or registration settings) | No | No |
| Sunday School classes, teachers, enrolment, rollover (`/sunday-school`) | Yes | Yes | Yes | No | View only | No | Yes | No |
| Sacramental register: view, print certificates (`/sacraments`) | Yes | Yes | Yes | No | No | No | No | No |
| Sacramental register: add, edit, delete | Yes | Yes | No | No | No | No | No | No |
| Take a Sunday School roll | Yes | Yes | Yes | No | View only | Assigned classes only | Yes | Assigned classes only |
| Sunday School exams: create, enter marks (`/sunday-school/[id]/exams`) | Yes | Yes | Yes | No | View only | No | Yes | Assigned classes: enter marks only |
| Sunday School attendance & exam progress (`/sunday-school/progress`, `/sunday-school/[id]/progress`) | Yes | Yes | Yes | No | Yes (read-only) | No | Yes | No |
| Groups: create, edit, archive, link leader logins (`/groups`) | Yes | Yes | Yes | No | View only | No | No | No |
| Groups: add/remove members, role and title | Yes | Yes | Yes | No | No | Linked groups only (`/my-groups`) | No | No |
| Groups: print / CSV export of members (includes email and mobile) | Yes | No | No | No | No | No | No | No |
| Follow-up tasks: see all, add, delete (`/follow-ups`) | Yes | Yes | No | No | No | No | No | No |
| Follow-up tasks: see and update own assigned tasks | Yes | Yes | Yes | No | No | No | No | No |
| Prayer requests: list, add, edit, answer, archive, withdraw sharing (`/prayer-requests`) | Yes | Yes | No | No | No | No | No | No |
| Pastoral notes (view) | Yes | Yes | No | No | No | No | No | No |
| Safeguarding clearances — upload, verify, view document and number | Yes | Yes | Yes | No | No | No | No | No |
| Clearance compliance page, WWCC batch verify, CSV export (`/people/clearances`) | Yes | Yes | Yes | No | No | No | No | No |
| Clearance digest email (monthly, on by default) | Yes | Yes | Yes | No | No | No | No | No |
| Safeguarding clearances — status badge only | Yes | Yes | Yes | No | Yes | No | No | No |
| Accounting — view (transactions, reports, petty cash, Receipt log) | Yes | Yes | Yes | Yes | No | No | No | No |
| Accounting — mutate (create/edit transactions, reconcile, close petty cash) | Yes | Yes | No | No | No | No | No | No |
| Event fundraiser payments: record and delete (`canManageFundraiser`); mark event registration paid (`markPaid`) — the only accounting-adjacent writes OFFICE_ADMIN has | Yes | Yes | Yes | No | No | No | No | No |
| CSV export (accounting) | Yes | Yes | Yes | Yes | No | No | No | No |
| Invoices & customers — create, edit, send | Yes | Yes | No | No | No | No | No | No |
| Invoices — view; recipient contact details and PDF download | Yes | Yes | Yes | Names/totals only, no contact or PDF | No | No | No | No |
| Venue bookings — manage bookings, send requests, approve automatic send (`/venue-usage`) | Yes | Yes | Yes | No | No | No | No | No |
| Venue bookings — settings and calendar link create/reset | Yes | No | No | No | No | No | No | No |
| User management (create/edit/deactivate/unlock) | Yes | No | Yes (not ADMIN/PASTOR/OFFICE_ADMIN targets) | No | No | No | No | No |
| Assign ADMIN or PASTOR role | Yes | No | No | No | No | No | No | No |
| Own event: view registrations, check attendees in | Yes | Yes | Yes | No | No | Yes (own events) | No | No |
| Full CRUD everywhere / accounting admin | Yes | No | No | No | No | No | No | No |

Role helpers and where each lives, for reference:

| Helper (`src/lib/roleGuard.ts`) | Grants |
|---|---|
| `canEdit` | ADMIN \| PASTOR \| OFFICE_ADMIN — content edits (people/families/events), not accounting |
| `canAccessAccounting` | ADMIN \| PASTOR — accounting mutations |
| `canViewAccounting` | ADMIN \| PASTOR \| AUDITOR \| OFFICE_ADMIN — accounting read paths |
| `canViewPeople` | ADMIN \| PASTOR \| OFFICE_ADMIN \| VIEWER (not AUDITOR) |
| `canManageClearances` | ADMIN \| PASTOR \| OFFICE_ADMIN (same as `canEdit`) — upload, verify, view/download the document and number |
| `canViewClearanceStatus` | `canManageClearances` plus VIEWER (badge only) |
| `canSeePastoralNotes` | ADMIN \| PASTOR |
| `canManageUsers` | ADMIN \| OFFICE_ADMIN (target/role limits per `canAssignRole`) |
| `canAssignRole(actor, target)` | Whether `actor` may assign/act on `target` role |
| `canMarkRoll` (`src/lib/sundaySchoolAccess.ts`) | Editors and HEADMASTER for any class; TEACHER (and legacy EVENT_ORGANISER) only for classes they are assigned to as roll marker |
| `canViewGroups` | Same as `canViewPeople` |
| `canManageGroups` | ADMIN \| PASTOR \| OFFICE_ADMIN (same as `canEdit`) |
| `canManageGroupMembers` (`src/lib/groupAccess.ts`) | Group managers for any group; EVENT_ORGANISER only for groups linked to their login |
| `isAdmin` | ADMIN only |
| `isEventOrganiser` | EVENT_ORGANISER only |

### EVENT_ORGANISER confinement

Unlike the other five roles, `EVENT_ORGANISER` is enforced primarily in `src/middleware.ts`
rather than by a role-helper gate on each page: any authenticated request from an
`EVENT_ORGANISER` whose path isn't on the organiser allow-list (their own `/my-events`
`/my-classes` and `/my-groups` pages, plus a small set of shared public/auth/asset paths) is redirected straight back to
`/my-events`. A hand-typed URL to `/people` or `/accounting` never renders for this role.

## Configuration

Roles are a fixed enum in the Prisma schema (`prisma/schema.prisma`, `UserRole`) — there is
no environment variable to add, remove, or rename a role. No `.env` configuration affects
role behaviour; everything here is data (the `role` column on `User`) and code
(`src/lib/roleGuard.ts`). See [User-Management](/parishcrm/docs/user-management/) for how a role is set on a given account.
