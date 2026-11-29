---
title: "Volunteer Roster"
description: "Roster volunteers (readers, welcomers, musicians) into services: roles tied to groups, weekly Sunday services, conflict-aware suggestions, confirm and decline links, reminder emails and a personal calendar feed."
---

The volunteer roster plans who serves at each service. You define roles (for example Readers), each tied to a group of volunteers, add services, and roster people into the open places. Volunteers confirm or decline from an emailed link without logging in, and can subscribe to a personal calendar feed.

> **Note:** the roster is being rolled out in stages. There are no screens yet for creating or archiving roles, creating or deleting services, or resizing and removing places, and the **Roster** sidebar link is hidden until they land. The Roles and Services sections below describe the finished feature; the roster pages themselves are at `/roster`. Rostering people, the calendar feed and the emails already work.

## Roles

A **roster role** has a name, a head count (how many people it normally needs) and a **group**. Only live members of that group can be rostered into the role, so the group is your pool of volunteers. Roles can be archived and restored: an archived role gets no new places or assignments, and past ones are kept. A role under an archived group stays unusable until the group is restored.

## Services

A service is either a weekly **Sunday** service or a one-off. Each new service gets one place for every live role at the role's default head count. Staff can:

- Create a single service (a Sunday service must fall on a Sunday).
- Generate Sunday services for a date range in one go. Sundays that already exist are skipped, so running it again is safe. There is a cap on how many Sundays one run creates.
- Add a role to a service, change how many people it needs (not below the number already rostered), or remove an empty place.
- Delete a service, for example a cancelled one-off.

Times are the church's local time (Australia/Sydney).

## Rostering people

Open **Roster** to see upcoming services, with how many places are filled for each role. **Show past services** lists earlier ones. Open a service to see a card per role with the people rostered and the open places.

The assign dropdown suggests people from the role's group. Suggestions skip anyone with a conflict and put the person who served this role least recently first. A person cannot be rostered when they:

- are not a live member of the role's group,
- are marked unavailable on that date,
- are already rostered at that service in another role,
- declined this service (staff must clear the declined entry first),
- would overfill the place (the slot is full).

Each person starts as **Pending** and becomes **Confirmed** when they accept.

### Unavailable dates

On a person's page, the roster card records date ranges when they cannot serve. Only staff have a screen for this today (the permission for a group leader to do it for people in a group they lead exists, but no leader screen does yet). If a new range covers a service the person is already rostered for, you get a warning naming those services (they are not removed automatically).

## Confirm and decline

Rostering a person emails them the role, service, time and Confirm / Decline links, and a reminder with fresh links goes out three days before the service. Declined entries, archived people, people without an email address and people who have opted out of email are skipped. The links and the retry behaviour are described under [Roster emails](/parishcrm/docs/groups/#roster-emails) and [Roster confirm and decline links](/parishcrm/docs/groups/#roster-confirm-and-decline-links) on the Groups page. A failed email never undoes the rostering.

## Calendar feed

From a person's page, staff can create a personal calendar link for them. Paste it into any calendar app and their upcoming services appear (with the last 30 days kept). The feed shows only that person's own services: title, role, time, place and whether it is confirmed. Declined services are left out.

- The link is shown once, when you create it. Only a hash is stored.
- **Rotating** the link creates a new one and the old one stops working at once. To revoke a link, rotate it and discard the new one.
- Links are built from the `AUTH_URL` setting, which must be the public address of your site.
- Bad or old links all return the same "not found", and repeated failures from one network are rate limited.

## Group leaders

A group leader login (an Event organiser linked to the group) sees **Roster** in the organiser portal at `/my-roster`. They can roster and remove people for their own group's roles only. See [Groups](/parishcrm/docs/groups/#volunteer-roster).

## Who can do what

| | ADMIN / PASTOR / OFFICE_ADMIN | VIEWER / AUDITOR | EVENT_ORGANISER |
|---|---|---|---|
| Manage roles and services | Yes | No | No |
| Roster and remove people | Yes | No | Own group's roles only |
| Clear a declined entry | Yes | No | No |
| Record unavailable dates | Yes | No | No (no screen yet) |
| Create or rotate a calendar link | Yes | No | No |

Every change (role created, archived or restored; service created, generated or deleted; place added, resized or removed; person rostered or removed; unavailable dates added or removed; confirm or decline; calendar link rotated) writes an audit-log row in the same database transaction as the change.

## Not in this version

SMS reminders, self-service unavailability and swap requests are out of scope for now.
