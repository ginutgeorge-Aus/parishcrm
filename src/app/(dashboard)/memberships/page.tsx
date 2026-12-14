import { auth } from "@/auth"
import { redirect } from "next/navigation"
import { fmtDateShort } from "@/lib/formatting"
import Link from "next/link"
import { prisma } from "@/lib/prisma"
import { canEdit } from "@/lib/roleGuard"
import { countPendingMemberships } from "@/lib/pendingUpdates"
import { MEMBERSHIP_STATUS_LABELS } from "@/lib/membershipLabels"
import { APP_TIMEZONE } from "@/lib/appConfig"

const STATUSES = ["PENDING", "APPROVED", "REJECTED"] as const
type Status = (typeof STATUSES)[number]

export default async function MembershipsInbox({
  searchParams,
}: Readonly<{
  searchParams: Promise<{ status?: string }>
}>) {
  const session = await auth()
  if (!session) redirect("/login")
  if (!canEdit(session.user.role)) redirect("/")

  const { status } = await searchParams
  const active: Status = STATUSES.includes(status as Status) ? (status as Status) : "PENDING"

  const [apps, totalPending, emailGroups] = await Promise.all([
    prisma.membershipApplication.findMany({
      where: { status: active },
      select: { id: true, applicantName: true, createdAt: true, status: true, emailHash: true },
      orderBy: { createdAt: "asc" },
      take: 200,
    }),
    // React-cached: shared with the sidebar badge and the dashboard.
    countPendingMemberships(),
    // Grouped over ALL pending rows (not the 200-row display window) so a match
    // outside the window is still flagged.
    active === "PENDING"
      ? prisma.membershipApplication.groupBy({
          by: ["emailHash"],
          where: { status: "PENDING", emailHash: { not: null } },
          _count: { _all: true },
        })
      : Promise.resolve([]),
  ])

  // Two pending applications with the same email (blind index) are likely one
  // household applying twice: flag them so staff merge instead of making two families.
  const duplicateHashes = new Set<string>()
  for (const g of emailGroups) if (g.emailHash && g._count._all > 1) duplicateHashes.add(g.emailHash)
  const isDuplicate = (h: string | null) => h !== null && duplicateHashes.has(h)

  return (
    <div className="max-w-3xl">
      <h2 className="text-2xl font-semibold mb-4">Membership applications</h2>

      <div className="mb-4 flex gap-2 text-sm">
        {STATUSES.map((s) => (
          <Link
            key={s}
            href={`/memberships?status=${s}`}
            className={`inline-flex items-center rounded-md border px-3 py-2 min-h-11 min-w-11 ${s === active ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}
          >
            {MEMBERSHIP_STATUS_LABELS[s]}
            {s === "PENDING" && totalPending > 0 ? ` (${totalPending})` : ""}
          </Link>
        ))}
      </div>

      {apps.length === 0 ? (
        <p className="text-muted-foreground">No {MEMBERSHIP_STATUS_LABELS[active].toLowerCase()} applications.</p>
      ) : (
        <ul className="divide-y border rounded-md">
          {apps.map((a) => (
            <li key={a.id} className="px-4 py-3 flex items-center justify-between">
              <span>
                {a.applicantName}{" "}
                <span className="text-muted-foreground text-sm">· submitted {fmtDateShort(a.createdAt, APP_TIMEZONE)}</span>
                {isDuplicate(a.emailHash) && (
                  <span className="ml-2 rounded-md border border-warning/40 bg-warning/10 px-2 py-0.5 text-xs text-foreground">
                    Same email as another pending application
                  </span>
                )}
              </span>
              <Link href={`/memberships/${a.id}`} className="inline-flex min-h-11 items-center text-success underline text-sm font-medium">
                {active === "PENDING" ? "Review" : "View"}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
