import { Sidebar } from "@/components/layout/Sidebar"
import { TopBar } from "@/components/layout/TopBar"
import { ShellProvider } from "@/components/layout/ShellContext"
import { SiteFooter } from "@/components/SiteFooter"
import { IdleTimeout } from "@/components/auth/IdleTimeout"
import { getIdleTimeoutMinutes } from "@/lib/actions/settings"
import { REMEMBERED_IDLE_MINUTES } from "@/lib/sessionWindows"
import { getSession } from "@/auth"
import { prisma } from "@/lib/prisma"
import { canEdit, canManageGroups, isAdmin } from "@/lib/roleGuard"
import { countDueFollowUpsFor } from "@/lib/pastoralQueries"
import { countPendingFamilyUpdates, countPendingGroupRequests, countPendingMemberships } from "@/lib/pendingUpdates"
import { TEST_CHECKPOINTS } from "@/lib/testCheckpoints"
import { getChurchSettings } from "@/lib/churchSettings"
import { getEnabledFeatures } from "@/lib/featureFlags"
import { isVenueUsageEnabled } from "@/lib/venueUsageSettings"

/**
 * Number of verify checkpoints with no recorded result. Uses a DB-side
 * groupBy over the current checkpoint ids instead of loading every row.
 */
async function countUntestedCheckpoints(): Promise<number> {
  const tested = await prisma.checkpointResult.groupBy({
    by: ["checkpointId"],
    where: { checkpointId: { in: TEST_CHECKPOINTS.map((c) => c.id) } },
  })
  return TEST_CHECKPOINTS.length - tested.length
}

export default async function DashboardLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const [idleMinutes, session, { name: churchName }, features] = await Promise.all([
    getIdleTimeoutMinutes(),
    getSession(),
    getChurchSettings(),
    getEnabledFeatures(),
  ])
  const role = session?.user?.role

  const [pendingUpdates, verifyPending, membershipPending, groupRequestPending, venueUsage, dueFollowUps] = await Promise.all([
    canEdit(role) && features.has("familyUpdates") ? countPendingFamilyUpdates() : Promise.resolve(0),
    isAdmin(role)
      ? countUntestedCheckpoints()
      : Promise.resolve(0),
    canEdit(role) && features.has("memberships")
      ? countPendingMemberships()
      : Promise.resolve(0),
    // Leader add requests are gated by the memberships flag too (#1193).
    canManageGroups(role) && features.has("memberships") ? countPendingGroupRequests() : Promise.resolve(0),
    canEdit(role) ? isVenueUsageEnabled().catch(() => false) : Promise.resolve(false),
    canEdit(role) ? countDueFollowUpsFor(session).catch(() => 0) : Promise.resolve(0),
  ])
  return (
    <div className="flex min-h-screen flex-col">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-primary focus:px-4 focus:py-2 focus:text-primary-foreground"
      >
        Skip to main content
      </a>
      <ShellProvider>
        <div className="flex flex-1">
          <Sidebar churchName={churchName} pendingUpdates={pendingUpdates} verifyPending={verifyPending} membershipPending={membershipPending} groupRequestPending={groupRequestPending} dueFollowUps={dueFollowUps} features={[...features]} venueUsage={venueUsage} />
          <div id="shell-content" className="flex min-w-0 flex-1 flex-col">
            <TopBar churchName={churchName} role={role} pendingUpdates={pendingUpdates} membershipPending={membershipPending} groupRequestPending={groupRequestPending} dueFollowUps={dueFollowUps} features={[...features]} />
            <main id="main-content" className="min-w-0 flex-1 scroll-mt-14 bg-muted p-4 md:p-8">{children}</main>
          </div>
        </div>
      </ShellProvider>
      <SiteFooter churchName={churchName} compactOnMobile className="border-t bg-background px-4 py-1 sm:px-8 sm:py-3" />
      <IdleTimeout idleMinutes={session?.remember ? REMEMBERED_IDLE_MINUTES : idleMinutes} />
    </div>
  )
}
