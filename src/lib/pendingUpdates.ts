import { cache } from "react"
import { prisma } from "@/lib/prisma"

// React cache dedupes within a single render pass. The dashboard layout
// (Sidebar badge) and the dashboard page ("Needs attention" tile) both need the
// pending family-update count on every "/" load — without this they each issue
// an identical DB count, doubling the round-trip.
// Filter out submissions for archived families to match the inbox listing
// (FamilyUpdatesInbox), so the sidebar badge / dashboard tile count can't
// exceed the number of rows an admin can actually action.
export const countPendingFamilyUpdates = cache(() =>
  prisma.familyUpdateSubmission.count({
    where: { status: "PENDING", family: { archivedAt: null } },
  })
)

/**
 * Pending membership applications — the same PENDING count the /memberships
 * inbox shows. React-cached like countPendingFamilyUpdates so the layout's
 * Sidebar badge and the dashboard "Needs attention" row share one DB count
 * per render. A plain count: no encrypted column is read.
 */
export const countPendingMemberships = cache(() =>
  prisma.membershipApplication.count({ where: { status: "PENDING" } })
)

/**
 * Pending leader add requests for group members (#1193), all groups: the queue lives on each group
 * page and staff can still reject a request for an archived group or person, so none are excluded.
 * React-cached like the other pending counts. A plain count: no encrypted column is read.
 */
export const countPendingGroupRequests = cache(() => prisma.groupMemberRequest.count())
