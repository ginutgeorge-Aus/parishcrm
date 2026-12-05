import { redirect } from "next/navigation"
import Link from "next/link"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { isAdmin } from "@/lib/roleGuard"
import { TEST_CHECKPOINTS } from "@/lib/testCheckpoints"
import { CheckpointRow } from "@/components/settings/CheckpointRow"
import { PageHeader } from "@/components/shared/PageHeader"
import { cn } from "@/lib/utils"

type Status = "PENDING" | "WORKING" | "BROKEN"
const FILTERS = ["pending", "working", "broken", "all"] as const
type Filter = (typeof FILTERS)[number]

const TAB_LABEL: Record<Filter, string> = {
  pending: "Pending",
  working: "Working",
  broken: "Not working",
  all: "All",
}

export const metadata = { title: "Release Checks" }

/** Release Checks: admin checklist for confirming each release's changes work. */
export default async function VerifyPage({
  searchParams,
}: Readonly<{
  searchParams: Promise<{ filter?: string }>
}>) {
  const session = await auth()
  if (!isAdmin(session?.user?.role)) redirect("/")

  const { filter: rawFilter } = await searchParams
  const filter: Filter = (FILTERS as readonly string[]).includes(rawFilter ?? "")
    ? (rawFilter as Filter)
    : "pending"

  const results = await prisma.checkpointResult.findMany({
    select: { checkpointId: true, status: true, issueNumber: true },
  })
  const byId = new Map(results.map((r) => [r.checkpointId, r]))

  const rows = TEST_CHECKPOINTS.map((c) => {
    const r = byId.get(c.id)
    const status: Status = r ? (r.status as "WORKING" | "BROKEN") : "PENDING"
    return { checkpoint: c, status, issueNumber: r?.issueNumber ?? null }
  })

  const pendingCount = rows.filter((r) => r.status === "PENDING").length

  const visible = rows.filter((r) => {
    if (filter === "all") return true
    if (filter === "pending") return r.status === "PENDING"
    if (filter === "working") return r.status === "WORKING"
    return r.status === "BROKEN"
  })

  // Group visible rows by version, preserving the (newest-first) authoring order.
  const versions: string[] = []
  const grouped = new Map<string, typeof visible>()
  for (const row of visible) {
    const v = row.checkpoint.version
    if (!grouped.has(v)) {
      grouped.set(v, [])
      versions.push(v)
    }
    grouped.get(v)!.push(row)
  }

  return (
    <div className="max-w-3xl">
      <PageHeader
        className="mb-4"
        title="Release Checks"
        description={`Check each change works. ${pendingCount} pending verification.`}
      />

      <nav aria-label="Filter checkpoints" className="mb-6 flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <Link
            key={f}
            href={f === "pending" ? "/verify" : `/verify?filter=${f}`}
            aria-current={f === filter ? "page" : undefined}
            className={cn(
              "inline-flex min-h-11 items-center rounded-full border px-3 py-1 text-sm transition-colors",
              f === filter
                ? "border-primary bg-primary text-primary-foreground"
                : "border-input text-muted-foreground hover:bg-muted",
            )}
          >
            {TAB_LABEL[f]}
          </Link>
        ))}
      </nav>

      {visible.length === 0 ? (
        <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
          Nothing here.
        </p>
      ) : (
        <div className="space-y-6">
          {versions.map((v) => (
            <section key={v}>
              <h2 className="mb-2 text-sm font-semibold text-muted-foreground">{v}</h2>
              <div className="space-y-2">
                {grouped.get(v)!.map((row) => (
                  <CheckpointRow
                    key={row.checkpoint.id}
                    checkpoint={row.checkpoint}
                    status={row.status}
                    issueNumber={row.issueNumber}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  )
}
