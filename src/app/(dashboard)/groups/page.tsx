import Link from "next/link"
import { redirect } from "next/navigation"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { canManageGroups, canViewGroups } from "@/lib/roleGuard"
import { GROUP_CATEGORIES, GROUP_CATEGORY_LABELS, parseCategoryFilter } from "@/lib/groups"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { cn } from "@/lib/utils"
import { PageHeader } from "@/components/shared/PageHeader"
import { EmptyState } from "@/components/shared/EmptyState"
import { Users } from "lucide-react"

type Props = { searchParams: Promise<{ category?: string; archived?: string }> }

/** Build a /groups URL for a category filter + archived toggle. */
function href(category: string | null, archived: boolean): string {
  const p = new URLSearchParams()
  if (category) p.set("category", category)
  if (archived) p.set("archived", "1")
  const q = p.toString()
  return q ? `/groups?${q}` : "/groups"
}

/** Groups & ministries list with a category filter and member counts. canViewGroups to view; managers create. */
export default async function GroupsPage(props: Readonly<Props>) {
  const session = await auth()
  if (!session?.user) redirect("/login")
  if (!canViewGroups(session.user.role)) redirect("/")
  const sp = await props.searchParams
  const category = parseCategoryFilter(sp.category)
  const archived = sp.archived === "1"
  const manager = canManageGroups(session.user.role)

  const groups = await prisma.group.findMany({
    where: { archivedAt: archived ? { not: null } : null, ...(category ? { category } : {}) },
    orderBy: { name: "asc" },
    select: {
      id: true, name: true, category: true, description: true,
      // Pending leader add requests: staff/managers only (#1193), so the badge/bell link lands on something visible.
      _count: { select: { members: { where: { person: { archivedAt: null } } }, ...(manager ? { memberRequests: true } : {}) } },
    },
  })

  const chip = (active: boolean) => cn(
    "inline-flex min-h-11 items-center rounded-full border px-3 text-sm sm:min-h-8",
    active ? "border-primary bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted",
  )

  return (
    <div className="space-y-4">
      <PageHeader
        title={archived ? "Archived groups" : "Groups"}
        actions={manager && !archived && (groups.length > 0 || category) ? <Button asChild><Link href="/groups/new">New group</Link></Button> : undefined}
      />

      <nav aria-label="Filter by category" className="flex flex-wrap gap-2">
        <Link href={href(null, archived)} className={chip(category === null)} aria-current={category === null ? "page" : undefined}>All</Link>
        {GROUP_CATEGORIES.map((c) => (
          <Link key={c} href={href(c, archived)} className={chip(category === c)} aria-current={category === c ? "page" : undefined}>
            {GROUP_CATEGORY_LABELS[c]}
          </Link>
        ))}
      </nav>

      {groups.length === 0 ? (
        category ? (
          <EmptyState
            icon={Users}
            headingLevel={2}
            title="No groups match these filters"
            description={archived ? "No archived groups in this category." : "No groups in this category."}
            actions={[{ label: "Clear filters", href: href(null, archived), variant: "outline" }]}
          />
        ) : (
          <EmptyState
            icon={Users}
            headingLevel={2}
            title={archived ? "No archived groups" : "No groups yet"}
            description={archived ? "Groups you archive will be listed here." : "Groups and ministries your church runs, with their members, will be listed here."}
            actions={manager && !archived ? [{ label: "New group", href: "/groups/new" }] : []}
          />
        )
      ) : (
        <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
          {groups.map((g) => {
            const n = g._count.members
            const pendingN = manager ? ((g._count as { memberRequests?: number }).memberRequests ?? 0) : 0
            return (
              <Link key={g.id} href={`/groups/${g.id}`} className="block rounded-xl focus-visible:outline-2 focus-visible:outline-ring">
                <Card className="h-full transition-colors hover:bg-muted/50">
                  <CardContent className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <p className="min-w-0 truncate font-medium text-foreground">{g.name}</p>
                      <Badge variant="secondary">{GROUP_CATEGORY_LABELS[g.category]}</Badge>
                    </div>
                    {pendingN > 0 && <Badge>{pendingN} pending {pendingN === 1 ? "request" : "requests"}</Badge>}
                    <p className="text-sm text-muted-foreground">{n} {n === 1 ? "member" : "members"}</p>
                    {g.description && <p className="line-clamp-2 text-sm text-muted-foreground">{g.description}</p>}
                  </CardContent>
                </Card>
              </Link>
            )
          })}
        </div>
      )}

      <p className="text-sm">
        <Link href={href(category, !archived)} className="text-muted-foreground underline hover:text-foreground">
          {archived ? "← Back to active groups" : "Show archived groups"}
        </Link>
      </p>
    </div>
  )
}
