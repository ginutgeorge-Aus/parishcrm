import { redirect } from "next/navigation"
import Link from "next/link"
import { Suspense } from "react"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { PERSON_PICKER_CAP } from "@/lib/constants"
import { canAccessAccounting, canViewAccounting, isAdmin } from "@/lib/roleGuard"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { PettyCashFilters } from "@/components/petty-cash/PettyCashFilters"
import { DeleteSessionButton } from "@/components/petty-cash/DeleteSessionButton"
import { ensureWeeklySession } from "@/lib/actions/pettyCashSession"
import { calcRunningBalance, varianceLabel } from "@/lib/pettyCashLedger"
import { fmtAUD as fmt, sumCents, centsToNumber, sessionDateFromTitle, formatDMY } from "@/lib/formatting"
import { buildSessionWhere, type PettyCashSearchParams } from "@/lib/pettyCashSessionFilters"
import { APP_TIMEZONE } from "@/lib/appConfig"
import { listImportedTransferCandidates } from "@/lib/pettyCashTransferCandidates"
import { getSessionsCash, getCashLedgerCents, compareCashOnHand } from "@/lib/cashOnHand"
import { sydneyToday } from "@/lib/dates"

export default async function PettyCashPage(
  props: Readonly<{
    searchParams: Promise<PettyCashSearchParams>
  }>
) {
  const searchParams = await props.searchParams;
  const session = await auth()
  if (!canViewAccounting(session?.user?.role)) redirect("/")

  // Lazy weekly auto-open (no-op for non-editors). Run before listing so a
  // freshly-created session appears in the same render.
  const ensured = await ensureWeeklySession()

  const where = buildSessionWhere(searchParams)

  const [sessions, people] = await Promise.all([
    prisma.pettyCashSession.findMany({
      where,
      orderBy: { openedAt: "desc" },
      // Cap the number of sessions, not their child rows — children feed each
      // session's running-balance totals and must stay complete.
      take: 500,
      include: {
        custodian: { select: { firstName: true, lastName: true } },
        receipts: { select: { amount: true } },
        expenses: { select: { amount: true } },
        transfers: { select: { amount: true } },
      },
    }),
    prisma.person.findMany({
      where: { archivedAt: null },
      orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
      select: { id: true, firstName: true, lastName: true },
      take: PERSON_PICKER_CAP,
    }),
  ])

  // Sort by session (Sunday) date, newest first — the title encodes the date,
  // whereas openedAt is creation time (backfilled sessions all share one
  // instant, so an openedAt sort would scramble them). Unparseable titles fall
  // back to openedAt.
  const sessionsWithBalance = sessions
    .map((s) => ({
      ...s,
      balance: calcRunningBalance(s.openingBalance, s.receipts, s.expenses, s.transfers),
    }))
    .sort((a, b) => {
      const da = (sessionDateFromTitle(a.title) ?? a.openedAt).getTime()
      const db = (sessionDateFromTitle(b.title) ?? b.openedAt).getTime()
      return db - da
    })

  // One cash-on-hand figure (latest session's running balance, independent of the list filters) compared with the
  // CASH ledger balance so drift between the two shows up.
  // A failure here must not take the whole list down: fall back to "no figure".
  // Both reads share one repeatable-read snapshot so an entry committed between them cannot show as drift.
  const [sessionsFigure, ledgerCents] = await prisma
    .$transaction(
      async (tx) => {
        // No per-read catch: Postgres aborts the transaction after a failed statement, so the outer catch is the
        // only place a read error can be handled.
        const figure = await getSessionsCash(tx)
        const ledgerFigure = await getCashLedgerCents(sydneyToday(), tx)
        return [figure, ledgerFigure] as const
      },
      { isolationLevel: "RepeatableRead" }
    )
    .catch(() => [null, null] as const)
  // The headline is the session's own running balance; only the comparison uses the variance-adjusted basis.
  const comparison =
    sessionsFigure === null || sessionsFigure.comparableCents === null
      ? null
      : compareCashOnHand(sessionsFigure.comparableCents, ledgerCents)
  const comparisonUnavailable = sessionsFigure !== null && sessionsFigure.comparableCents === null

  const userCanEdit = canAccessAccounting(session?.user?.role)
  const userIsAdmin = isAdmin(session?.user?.role)

  // Imported cash-outs (bank-import deposits flagged "from petty cash") not yet adopted into a
  // session transfer: the ledger already has the cash-out, the sessions do not. Editors only.
  const unadopted = userCanEdit ? await listImportedTransferCandidates() : null
  const unadoptedCount = unadopted?.options.length ?? 0
  const unadoptedTotal = unadopted ? centsToNumber(sumCents(unadopted.options.map((o) => o.amount))) : 0
  const unadoptedTruncated = unadopted?.truncated === true
  // The target session must not depend on the list filters (status/date/custodian can hide the open one).
  const openSessionId = unadoptedCount > 0 || unadoptedTruncated
    ? (await prisma.pettyCashSession.findFirst({ where: { status: "OPEN" }, orderBy: { openedAt: "desc" }, select: { id: true } }))?.id
    : undefined

  return (
    <div className="space-y-4">
      {userCanEdit &&
        (ensured.status === "skipped-no-custodian" || ensured.status === "skipped-missing-custodian") && (
          <div className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm text-warning">
            {ensured.status === "skipped-no-custodian"
              ? "No default petty cash custodian is set — weekly sessions won’t open automatically."
              : "The configured default custodian no longer exists — weekly sessions won’t open automatically."}{" "}
            <Link href="/accounting/settings" className="font-medium underline">
              Configure it in Settings
            </Link>
            .
          </div>
        )}
      {userCanEdit && ensured.provisional && (
        <div className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm text-warning">
          Opening balance is provisional: last week&rsquo;s session is still open. Closing it carries the final
          figure into this week&rsquo;s opening balance.
        </div>
      )}
      {(unadoptedCount > 0 || unadoptedTruncated) && (
        <div className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm text-warning">
          {unadoptedCount > 0
            ? unadoptedTruncated
              ? `At least ${unadoptedCount} imported cash-outs (the newest ${unadoptedCount} total ${fmt(unadoptedTotal)}; older ones may exist) may not yet be recorded as a session transfer, so the sessions and the ledger may disagree.`
              : `${unadoptedCount} imported cash-out${unadoptedCount === 1 ? "" : "s"} (${fmt(unadoptedTotal)}) may not yet be recorded as a session transfer, so the sessions and the ledger may disagree. Some may already be covered by a session transfer; the transfer form rejects those.`
            : "The imported cash-out scan hit its limit, so some may not be recorded as session transfers yet and the sessions and the ledger may disagree."}{" "}
          {openSessionId !== undefined ? (
            <Link href={`/accounting/petty-cash/sessions/${openSessionId}/transfer/new`} className="font-medium underline">
              Review them in the open session
            </Link>
          ) : (
            "Open a session to review them."
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-y-2">
        <h2 className="text-2xl font-semibold text-foreground">Petty Cash</h2>
        {userCanEdit && (
          <div className="flex flex-wrap gap-2">
            {userIsAdmin && (
              <Button asChild size="sm" variant="outline">
                <Link href="/attendance/service-types">Service types</Link>
              </Button>
            )}
            {userIsAdmin && (
              <Button asChild size="sm" variant="outline">
                <Link href="/accounting/petty-cash/import">Import CSV</Link>
              </Button>
            )}
            <Button asChild size="sm">
              <Link href="/accounting/petty-cash/sessions/new">Open session</Link>
            </Button>
          </div>
        )}
      </div>

      <div className="rounded-lg border bg-card p-4 w-fit">
        <p className="text-xs text-muted-foreground">Cash on hand (latest session)</p>
        <p className="text-2xl font-semibold">
          {sessionsFigure ? fmt(centsToNumber(sessionsFigure.runningCents)) : "—"}
        </p>
        {!sessionsFigure && <p className="mt-1 text-xs text-muted-foreground">No session figure available yet.</p>}
        {comparisonUnavailable && (
          <p className="mt-1 text-xs text-muted-foreground">
            Ledger comparison unavailable: the session history is too long to trace back to a known balance.
          </p>
        )}
        {comparison?.status === "match" && (
          <p className="mt-1 text-xs text-muted-foreground">Matches the cash ledger balance.</p>
        )}
        {comparison?.status === "drift" && comparison.ledgerCents !== null && comparison.differenceCents !== null && (
          <p className="mt-1 text-xs text-warning">
            Cash ledger balance as at today is {fmt(centsToNumber(comparison.ledgerCents))} — sessions are{" "}
            {fmt(centsToNumber(Math.abs(comparison.differenceCents)))}{" "}
            {comparison.differenceCents > 0 ? "higher" : "lower"}
            {sessionsFigure !== null && sessionsFigure.comparableCents !== sessionsFigure.runningCents
              ? " (not counting counted-cash differences carried into the opening balance)"
              : ""}
            . Check for unrecorded cash-outs, future-dated
            entries or entries missing from the ledger.
          </p>
        )}
        {comparison?.status === "no-ledger" && (
          <p className="mt-1 text-xs text-muted-foreground">
            Set an opening balance for every cash account in accounting settings to compare with the ledger.
          </p>
        )}
      </div>

      <Suspense>
        <PettyCashFilters people={people} />
      </Suspense>

      {/* Mobile: card per session (avoids sideways table scroll) */}
      <ul className="space-y-2 md:hidden">
        {sessionsWithBalance.length === 0 && (
          <li className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground">
            No sessions found
          </li>
        )}
        {sessionsWithBalance.map((s) => (
          <li key={s.id} className="rounded-lg border bg-card p-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="font-medium">{s.title}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {s.custodian.firstName} {s.custodian.lastName} · opened{" "}
                  {formatDMY(s.openedAt, "/", APP_TIMEZONE)}
                </p>
              </div>
              <span className="shrink-0 tabular font-semibold whitespace-nowrap">{fmt(s.balance)}</span>
            </div>
            <div className="mt-2 flex items-center justify-between gap-2 border-t pt-2">
              <span className="flex items-center gap-2">
                <Badge variant={s.status === "OPEN" ? "default" : "outline"}>{s.status}</Badge>
                {s.status === "CLOSED" &&
                  s.closingVariance !== null &&
                  Number(s.closingVariance) !== 0 && (
                    <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-xs text-destructive">
                      {varianceLabel(Number(s.closingVariance))}
                    </span>
                  )}
              </span>
              <span className="flex items-center gap-1">
                <Button variant="ghost" size="sm" asChild>
                  <Link href={`/accounting/petty-cash/sessions/${s.id}`}>View</Link>
                </Button>
                {userIsAdmin && s.status === "OPEN" && <DeleteSessionButton id={s.id} />}
              </span>
            </div>
          </li>
        ))}
      </ul>

      {/* Desktop: table. Bank Import review table (BankReviewTable) stays scroll-only
          by design — its per-row comboboxes + split sub-rows don't reflow to cards
          cleanly (cf. dense P&L/trial-balance grids). */}
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left text-muted-foreground">
              <th scope="col" className="pb-2 font-medium">Title</th>
              <th scope="col" className="pb-2 font-medium">Custodian</th>
              <th scope="col" className="pb-2 font-medium">Opened</th>
              <th scope="col" className="pb-2 font-medium">Status</th>
              <th scope="col" className="pb-2 font-medium text-right">Balance</th>
              <th className="pb-2" />
            </tr>
          </thead>
          <tbody>
            {sessionsWithBalance.length === 0 && (
              <tr>
                <td colSpan={6} className="py-8 text-center text-muted-foreground">
                  No sessions found
                </td>
              </tr>
            )}
            {sessionsWithBalance.map((s) => (
              <tr key={s.id} className="border-b last:border-0 hover:bg-muted/30">
                <td className="py-2 pr-4">{s.title}</td>
                <td className="py-2 pr-4">
                  {s.custodian.firstName} {s.custodian.lastName}
                </td>
                <td className="py-2 pr-4 whitespace-nowrap">
                  {formatDMY(s.openedAt, "/", APP_TIMEZONE)}
                </td>
                <td className="py-2 pr-4">
                  <Badge variant={s.status === "OPEN" ? "default" : "outline"}>
                    {s.status}
                  </Badge>
                  {s.status === "CLOSED" &&
                    s.closingVariance !== null &&
                    Number(s.closingVariance) !== 0 && (
                      <span className="ml-2 rounded bg-destructive/10 px-1.5 py-0.5 text-xs text-destructive">
                        {varianceLabel(Number(s.closingVariance))}
                      </span>
                    )}
                </td>
                <td className="py-2 pr-4 text-right tabular font-medium">
                  {fmt(s.balance)}
                </td>
                <td className="py-2">
                  <Button variant="ghost" size="sm" asChild>
                    <Link href={`/accounting/petty-cash/sessions/${s.id}`}>View</Link>
                  </Button>
                  {userIsAdmin && s.status === "OPEN" && <DeleteSessionButton id={s.id} />}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
