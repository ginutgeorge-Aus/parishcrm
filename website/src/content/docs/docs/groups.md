---
title: "Groups & Ministries"
description: "Keep a member list for each ministry, committee or fellowship group, mark leaders and titles, print or export the list, and let a group leader manage their own members from a phone."
---

Groups live under **Community → Groups** (`/groups`). A group is a ministry (choir, youth),
a committee (parish council), a fellowship (prayer group) or anything else. ADMIN, PASTOR and
OFFICE_ADMIN can create and change groups; VIEWER can look but not change anything.

## Using it

- **Groups list** — every active group with its category and member count. Use the category
  chips (*Ministry*, *Committee*, *Fellowship*, *Other*) to filter. *Show archived groups* lists
  archived ones.
- **New group** — a name (unique), a category and an optional description.
- **Members** — on a group, search people by name and press *Add*. Each member has a **role**
  (*Leader* or *Member*) and an optional free-text **title** ("Secretary", "Treasurer"); change
  them and press *Save*. *Remove* takes the person out of the group. Leaders are listed first.
- **Print / Export CSV** — a printable member list and a CSV with name, family, role, title,
  joined date, email and mobile. Both are recorded in the audit log.
- **Archive** — *Edit → Archive group* hides the group from the list and from leaders' *My groups*.
  Members are kept; an archived group can be restored from its page.
- **Person page** — each person's profile has a *Groups* card listing the groups they belong to.

## Emailing a group

On a group's page press **Email group** (or, for a linked leader login, the same button on the
group's page in `/my-groups`). Write a subject and a plain-text message. Before sending, the page
shows how many members will receive it and lists anyone who will not: members who opted out of
email, have no email address, or whose address cannot be read. Members who share one address
(for example a couple) get a single copy: the first is a recipient and the others are listed as
sharing an address.

- Each person gets their own email, greeted by first name, signed with the group and church name.
  Addresses are never shown to other recipients and never stored with the message. When a church
  email is saved in Settings (the mail sender address does not count), replies go to it (Reply-To)
  and the email ends with a line telling the member to write there to stop group emails. Nothing
  reads replies automatically: the office turns off that person's email consent by hand.
- **Sent messages** shows the latest 20 messages (use *Older messages* for earlier ones), each
  with a count per status: *Queued*, *Sent*, *Failed* or *Unconfirmed*. Opening a message lists
  the people who have not been sent it yet; people who received it are counted, not listed.
- When a message has *Failed* people, opening it shows **Retry N failed recipients**. It gives
  each of them a fresh set of tries and sends again straight away, even after the automatic
  retries ran out or the 7 days passed. Only *Failed* people are retried: *Unconfirmed* ones (the
  mail may already have gone out) and people who were *Sent* are never emailed again, so a retry
  cannot cause a duplicate. Anyone no longer eligible (left the group, opted out) simply fails again.
- A send that fails cleanly (for example the mail server was unreachable) is retried
  automatically, up to 3 tries, for 7 days after the message was written. A person who is no
  longer eligible when the email goes out (left the group, archived, opted out, or no address) is
  marked *Failed* and is not retried automatically. If 3 sends in a row fail because the mail server is
  unreachable, the pass stops early and the app gives those 3 tries back (best effort: if the
  database is also failing at that moment, the tries stay used), so an outage does not normally
  use up anyone's retries. An address the mail server rejects (for example "no such user") counts as
  a normal failed try and does not stop the pass. Anyone still *Queued* after 7 days is marked *Failed* if the app never tried to send, or
  *Unconfirmed* if a send started but never finished.
- When a send fails, the owner notification address gets one alert per delivery pass, not one
  per person. A retry of the same message can raise another alert. The alert is sent once
  without retrying, so it may not arrive while the mail server is down.
- *Unconfirmed* means the app could not confirm whether the email was delivered: the mail server
  did not give a clear answer, or the app could not record the result afterwards. It may have been
  delivered, so it is never resent automatically. Check with the person before sending again.
- A group can be emailed once every 5 minutes. Each send is recorded in the audit log.

## Leader logins

The *Leader* role is a label: a leader may have no login at all. To let a volunteer manage a
group's members themselves, create an **Event organiser** login for them under Users, then link
it on the group's page under **Leader logins**.

A linked login sees **Groups** in the organiser portal (`/my-groups`) and can search people by
name, **request** new members, remove members, change roles and titles and email the group — for the groups linked to them only.
They see names, families, roles and titles, never contact details, and cannot print or export
the list. Opening any other group's page shows "not found". Unlinking the login, archiving the
group or changing the login's role away from Event organiser removes the access.

A leader's add is a **request**: staff approve it before the person joins. Pending requests are
listed on the group's page under **Pending add requests** with *Approve* and *Reject* (each shows a
confirmation), stay visible there even if the group is archived so staff can still reject them, and
are counted in the **Groups** badge in the sidebar, the top-bar bell and the dashboard's *Needs
attention* list. A request for someone already in the group says "Already a member". Requests are
part of the **Membership forms** feature: while it is off in *Settings → Features*, leaders cannot
send requests and staff cannot approve them (they can still reject).

### Volunteer roster

If a roster role (for example Readers) is tied to a group, a linked login also sees **Roster** in the
organiser portal (`/my-roster`). It lists upcoming services that have a slot for a role of their
group, and on each service they can roster and remove people for those roles only. A role tied to a
group they do not lead is not shown, and the assign and remove actions refuse it. A person who has
declined a service can only be cleared by staff.

## Who can do what

| | ADMIN / PASTOR / OFFICE_ADMIN | VIEWER | EVENT_ORGANISER | AUDITOR |
|---|---|---|---|---|
| See groups and members | Yes | Yes | Linked groups only (`/my-groups`) | No |
| Create, edit, archive, restore groups | Yes | No | No | No |
| Add / remove members, set role and title | Yes | No | Linked groups only | No |
| Link leader logins | Yes | No | No | No |
| Email a group, see sent messages | Yes | No | Linked groups only | No |
| Print / export CSV | Yes | Yes | No | No |

Every change (group created, edited, archived, restored; member added, updated, removed; leader
login linked or unlinked) writes an audit-log row in the same database transaction as the change.

## Roster confirm and decline links

A volunteer can confirm or decline a rostered role without logging in, from a signed link of the
form `/roster/respond/<token>`. The page shows only the role and service date, then one button
(confirming or declining, as the link was issued). The change happens when the button is pressed, so
email scanners that only open the link change nothing. Links expire, work only for the one
assignment and action they were issued for, and repeat taps are harmless. Repeated bad links from
one network are rate limited, and every real change writes an audit-log row.

### Roster emails

Rostering a person emails them straight away with the role, service, time and Confirm / Decline
links. A reminder with fresh links goes out once, three days before the service starts (the
scheduler checks every 30 minutes). Declined entries, archived people, people without an email
address and people who have opted out of email are skipped. A failed assignment email never undoes the
rostering. Someone rostered inside the three-day window gets just the one email. Each reminder is
recorded on the assignment, so it is never sent twice; a failed send is retried about every six hours
until the service. Links are built
from the `AUTH_URL` setting, so it must be set to the public address of your site.

## Not in this version

Custom role lists, SMS, attachments, rich-text email and group attendance
are out of scope for now.
