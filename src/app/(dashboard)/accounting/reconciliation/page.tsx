import { redirect } from "next/navigation"
import { PageHeader } from "@/components/shared/PageHeader"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { safeDecrypt } from "@/lib/crypto"
import { canViewAccounting, canAccessAccounting } from "@/lib/roleGuard"
import { ReconciliationFilters } from "@/components/accounting/ReconciliationFilters"
import { ReconcileTable } from "@/components/accounting/ReconcileTable"
import { StatementBalanceInput } from "@/components/accounting/StatementBalanceInput"
import { computeRunningBalances } from "@/lib/reconcileRunning"
import { TransactionType } from "@/lib/generated/prisma/enums"
import { sydneyToday, endOfDayUTC } from "@/lib/dates"
import { getPaymentAccounts } from "@/lib/paymentAccounts"
import { currentFYYear, fyDateRange } from "@/lib/fiscalYear"
import { fmtAUD, MONTH_ABBR_TITLE, toCents, centsToNumber } from "@/lib/formatting"
import { fetchIf } from "@/lib/asyncOr"
import { pickDefaultAccount } from "@/lib/reports/pickDefaultAccount"
import { isRealCalendarDate } from "@/lib/validation"
import {
  resolveStatusFilter,
  statusWhereClause,
  isBeforeOpeningBalance,
  hasPeriodAnchor,
  computeBookBalance,
  shouldShowRunningBalance,
  computeOutstandingAdjustment,
} from "@/lib/reports/reconciliationWorkingCalcs"

// Cap the rendered transaction list so a wide (e.g. all-time) date range can't
// load thousands of rows into memory and the DOM. The reconciliation
// equation/summary use server-side groupBy aggregates, so they stay accurate
// regardless of this cap — only the table below is bounded.
const RECON_TX_CAP = 1000

function parseDate(s: string | undefined): Date | null {
  if (!s || !isRealCalendarDate(s)) return null
  return new Date(s)
}

// UTC getters throughout — the rest of the accounting pages read/display dates in
// UTC, so a non-UTC host must not shift a boundary-time transaction's day.
function toYMD(d: Date) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`
}

function fmtDate(d: Date) {
  return `${d.getUTCDate()} ${MONTH_ABBR_TITLE[d.getUTCMonth()]} ${d.getUTCFullYear()}`
}

// Cap on the outstanding-items list (totals come from aggregates, so they stay exact).
const OUTSTANDING_LIST_CAP = 200

type OutstandingResult = {
  rows: Array<{
    id: number
    date: Date
    description: string
    amount: { toString(): string }
    type: TransactionType
    family: { name: string } | null
  }>
  totals: Array<{ type: TransactionType; _sum: { amount: { toString(): string } | null } }>
  /** True only when more than OUTSTANDING_LIST_CAP rows matched (some are hidden). */
  truncated: boolean
}

/**
 * Loads the outstanding (not yet reconciled) items between the opening-balance
 * date and the end of the statement day, plus exact per-type totals.
 * @param paymentAccountId payment account being reconciled
 * @param asOfDate opening-balance date (inclusive lower bound)
 * @param end end-of-day upper bound (the selected statement date)
 * @returns the capped row list and per-type sums
 */
async function fetchOutstanding(paymentAccountId: number, asOfDate: Date, end: Date): Promise<OutstandingResult> {
  const where = { paymentAccountId, reconciled: false, date: { gte: asOfDate, lte: end } }
  const [rows, totals] = await Promise.all([
    prisma.transaction.findMany({
      where,
      orderBy: [{ date: "asc" }, { id: "asc" }],
      take: OUTSTANDING_LIST_CAP + 1, // one extra row tells us whether any are hidden
      select: {
        id: true,
        date: true,
        description: true,
        amount: true,
        type: true,
        family: { select: { name: true } },
      },
    }),
    prisma.transaction.groupBy({ by: ["type"], where, _sum: { amount: true } }),
  ])
  const truncated = rows.length > OUTSTANDING_LIST_CAP
  return { rows: truncated ? rows.slice(0, OUTSTANDING_LIST_CAP) : rows, totals, truncated }
}

/**
 * Verdict text beside the outstanding-items difference.
 * @param difference book minus adjusted bank balance, in dollars
 * @param hasItems whether any outstanding items exist
 * @returns the label to show
 */
function differenceLabel(difference: number, hasItems: boolean): string {
  if (difference !== 0) return "— Out of balance"
  return hasItems ? "✓ Explained by outstanding items" : "✓ Balanced"
}

/**
 * Outstanding-items panel: unreconciled items up to the statement date, with the
 * bank-side adjustment (closing + unpresented deposits − unpresented payments)
 * compared with the book balance, so a mid-month statement can be checked even
 * while some items have not cleared the bank. Display only.
 */
function OutstandingItemsPanel({
  rows,
  truncated,
  depositsTotal,
  paymentsTotal,
  adjusted,
  difference,
  hasStatement,
}: Readonly<{
  rows: Array<{ id: number; dateLabel: string; description: string; amount: number; type: TransactionType; familyName: string | null }>
  truncated: boolean
  depositsTotal: number
  paymentsTotal: number
  adjusted: number | null
  difference: number | null
  hasStatement: boolean
}>) {
  return (
    <div className="mb-4 p-4 bg-card rounded-lg border border-border" data-testid="outstanding-items">
      <h3 className="text-xs font-semibold text-muted-foreground mb-1">Outstanding items</h3>
      <p className="text-xs text-muted-foreground mb-3">
        Transactions up to the statement date that are not yet reconciled (for example cheques or deposits
        the bank has not processed). Adding unpresented deposits to, and taking unpresented payments from,
        the statement balance lets you check a mid-month statement.
      </p>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground italic">None — everything up to this date is reconciled.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm min-w-table-narrow">
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-b border-border last:border-0">
                  <td className="py-1.5 pr-3 text-muted-foreground w-28">{r.dateLabel}</td>
                  <td className="py-1.5 pr-3 text-muted-foreground">
                    {r.description}
                    {r.familyName ? ` — ${r.familyName}` : ""}
                  </td>
                  <td className={`py-1.5 text-right tabular ${r.type === TransactionType.INCOME ? "text-income" : "text-expense"}`}>
                    {r.type === TransactionType.INCOME ? "+ " : "− "}
                    {fmtAUD(r.amount)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {truncated && (
        <p className="mt-2 text-xs text-warning">
          Showing the first {OUTSTANDING_LIST_CAP} outstanding items. The totals below include all of them.
        </p>
      )}
      <div className="mt-3 space-y-1 text-sm">
        <div className="flex justify-between">
          <span className="text-muted-foreground">Outstanding deposits</span>
          <span className="tabular text-income">+ {fmtAUD(depositsTotal)}</span>
        </div>
        <div className="flex justify-between">
          <span className="text-muted-foreground">Outstanding payments</span>
          <span className="tabular text-expense">− {fmtAUD(paymentsTotal)}</span>
        </div>
        {hasStatement && adjusted !== null && difference !== null ? (
          <>
            <div className="flex justify-between border-t border-border pt-1.5 font-semibold">
              <span>Adjusted bank balance</span>
              <span className="tabular">{fmtAUD(adjusted)}</span>
            </div>
            <div className={`flex justify-between font-semibold ${difference === 0 ? "text-success" : "text-destructive"}`}>
              <span>Difference from book balance</span>
              <span className="tabular">
                {fmtAUD(difference)}{" "}
                {differenceLabel(difference, rows.length > 0)}
              </span>
            </div>
          </>
        ) : (
          <p className="text-xs text-muted-foreground pt-1">Save the statement closing balance above to see the adjusted bank balance.</p>
        )}
      </div>
    </div>
  )
}

// The reconciliation-equation panel has three mutually-exclusive states
// (book balance known / opening balance too recent for the window / no
// opening balance at all) — split into an if/else-if/else component so this
// doesn't count as nested ternaries against the page's cognitive complexity.
function ReconciliationEquationPanel({
  openingBalance,
  calculated,
  periodIn,
  periodOut,
  paymentAccountId,
  statementDateStr,
  savedStatement,
  userCanEdit,
}: Readonly<{
  openingBalance: { asOfDate: Date; amount: { toString(): string } } | null
  calculated: number | null
  periodIn: number
  periodOut: number
  paymentAccountId: number
  statementDateStr: string
  savedStatement: { closingBalance: { toString(): string } } | null
  userCanEdit: boolean
}>) {
  if (openingBalance && calculated !== null) {
    return (
      <div className="mb-4 p-4 bg-card rounded-lg border border-border">
        <h3 className="text-xs font-semibold text-muted-foreground mb-1">
          Reconciliation equation
        </h3>
        <p className="text-xs text-muted-foreground mb-3">
          Book balance — opening balance plus every transaction this period. When it matches
          the statement closing balance, saving the balance reconciles the period.
        </p>
        <div className="space-y-1.5 text-sm">
          <div className="flex items-center">
            <span className="text-muted-foreground w-52">
              Opening Balance{" "}
              <span className="text-muted-foreground text-xs">
                (since {fmtDate(openingBalance.asOfDate)})
              </span>
            </span>
            <span className="tabular">{fmtAUD(Number(openingBalance.amount))}</span>
          </div>
          <div className="flex items-center">
            <span className="text-muted-foreground w-52">+ Income (this period)</span>
            <span className="tabular text-income">+ {fmtAUD(periodIn)}</span>
          </div>
          <div className="flex items-center">
            <span className="text-muted-foreground w-52">− Expenses (this period)</span>
            <span className="tabular text-expense">− {fmtAUD(periodOut)}</span>
          </div>
          <div className="flex items-center border-t pt-1.5 font-semibold">
            <span className="w-52">Calculated balance</span>
            <span className="tabular">{fmtAUD(calculated)}</span>
          </div>
          <div className="border-t pt-2">
            <StatementBalanceInput
              key={`${paymentAccountId}-${statementDateStr}`}
              paymentAccountId={paymentAccountId}
              statementDate={statementDateStr}
              initialValue={savedStatement ? savedStatement.closingBalance.toString() : null}
              calculatedBalance={calculated}
              canEdit={userCanEdit}
            />
          </div>
        </div>
      </div>
    )
  }

  if (openingBalance) {
    return (
      <div className="mb-4 p-3 bg-warning/10 border border-warning/40 rounded text-sm text-warning">
        This account has no defined position until its opening-balance date, {fmtDate(openingBalance.asOfDate)}.
      </div>
    )
  }

  return (
    <div className="mb-4 p-3 bg-warning/10 border border-warning/40 rounded text-sm text-warning">
      Set an opening balance in{" "}
      <a href="/accounting/settings" className="underline font-medium">
        Accounting settings
      </a>{" "}
      to use the reconciliation equation.
    </div>
  )
}

export default async function ReconciliationPage(props: Readonly<{
  searchParams: Promise<{ paymentAccount?: string; from?: string; to?: string; status?: string }>
}>) {
  const session = await auth()
  if (!canViewAccounting(session?.user?.role)) redirect("/")

  const searchParams = await props.searchParams

  const today = sydneyToday()
  const fyYear = currentFYYear()
  const fyStart = fyDateRange(fyYear).start // honours the configured FY start month

  // Reports show all accounts (incl. deactivated-with-history), not just active ones.
  const accounts = await getPaymentAccounts({ activeOnly: false })
  const parsedAccountId = searchParams.paymentAccount ? Number.parseInt(searchParams.paymentAccount, 10) : Number.NaN
  const selectedAccount = pickDefaultAccount(accounts, parsedAccountId)

  const fromDate = parseDate(searchParams.from) ?? fyStart
  const toDate = parseDate(searchParams.to) ?? today

  const statusFilter = resolveStatusFilter(searchParams.status)
  const statusWhere = statusWhereClause(statusFilter)

  const fromStr = toYMD(fromDate)
  const toStr = toYMD(toDate)

  if (!selectedAccount) {
    return (
      <div>
        <PageHeader className="mb-6" title="Reconciliation" />
        <div className="p-3 bg-warning/10 border border-warning/40 rounded text-sm text-warning">
          No payment accounts configured yet. Add one in{" "}
          <a href="/accounting/settings" className="underline font-medium">
            Accounting settings
          </a>.
        </div>
      </div>
    )
  }

  // Step 1: fetch opening balance for this account (fast, single row)
  const openingBalance = await prisma.accountOpeningBalance.findUnique({
    where: { paymentAccountId: selectedAccount.id },
  })

  const beforeOpeningBalance = isBeforeOpeningBalance(openingBalance, toDate)
  const periodAnchor = hasPeriodAnchor(openingBalance, beforeOpeningBalance)

  // Step 2: parallel queries
  const txWhere = {
    paymentAccountId: selectedAccount.id,
    // lte must reach end-of-day so a transaction stamped any time on `toDate`
    // is included — matches the reconciliation report page.
    date: { gte: fromDate, lte: endOfDayUTC(toDate) },
  }

  const [
    transactions,
    reconciledByType,
    unreconciledByType,
    runningBalanceIncome,
    runningBalanceExpense,
    savedStatement,
    outstanding,
  ] = await Promise.all([
      prisma.transaction.findMany({
        where: { ...txWhere, ...statusWhere },
        orderBy: [{ date: "asc" }, { id: "asc" }],
        take: RECON_TX_CAP,
        select: {
          id: true,
          date: true,
          description: true,
          amount: true,
          type: true,
          reconciled: true,
          family: { select: { name: true } },
        },
      }),
      // Group by type so income and expense are reported separately — summing
      // amount across both types nets income against expense into a figure
      // that means nothing beside a bank statement.
      prisma.transaction.groupBy({
        by: ["type"],
        where: { ...txWhere, reconciled: true },
        _sum: { amount: true },
        _count: true,
      }),
      prisma.transaction.groupBy({
        by: ["type"],
        where: { ...txWhere, reconciled: false },
        _sum: { amount: true },
        _count: true,
      }),
      // Book balance counts ALL transactions in the period (not just reconciled):
      // saving a closing balance that matches this book balance is what marks the
      // period reconciled (reconcile-on-save). lte reaches end-of-day so a tx
      // stamped any time on `toDate` is included — must match the bound in
      // saveStatementBalance so the Difference shown here equals the save decision.
      fetchIf(
        periodAnchor,
        () =>
          prisma.transaction.aggregate({
            where: {
              paymentAccountId: selectedAccount.id,
              type: TransactionType.INCOME,
              date: { gte: openingBalance!.asOfDate, lte: endOfDayUTC(toDate) },
            },
            _sum: { amount: true },
          }),
        { _sum: { amount: null } }
      ),
      fetchIf(
        periodAnchor,
        () =>
          prisma.transaction.aggregate({
            where: {
              paymentAccountId: selectedAccount.id,
              type: TransactionType.EXPENSE,
              date: { gte: openingBalance!.asOfDate, lte: endOfDayUTC(toDate) },
            },
            _sum: { amount: true },
          }),
        { _sum: { amount: null } }
      ),
      prisma.reconciliationStatement.findUnique({
        where: {
          paymentAccountId_statementDate: {
            paymentAccountId: selectedAccount.id,
            statementDate: toDate,
          },
        },
      }),
      fetchIf(
        periodAnchor,
        () => fetchOutstanding(selectedAccount.id, openingBalance!.asOfDate, endOfDayUTC(toDate)),
        { rows: [], totals: [], truncated: false } as OutstandingResult
      ),
    ])

  const decryptedTransactions = transactions.map((tx) => ({
    ...tx,
    description: safeDecrypt(tx.description),
  }))

  const periodIn    = centsToNumber(toCents(runningBalanceIncome._sum.amount ?? 0))
  const periodOut   = centsToNumber(toCents(runningBalanceExpense._sum.amount ?? 0))
  // Compute in integer cents to match reconcileIfBalanced's server-side math —
  // a float sum here could show "Difference: $0.00" while the action's cent
  // comparison still finds diffCents >= 1 and refuses to auto-reconcile.
  const calculated = computeBookBalance(
    openingBalance,
    periodAnchor,
    runningBalanceIncome._sum.amount ?? 0,
    runningBalanceExpense._sum.amount ?? 0
  )
  // Same book balance in integer cents (no float round-trip through `calculated`).
  const bookCents =
    openingBalance && periodAnchor
      ? toCents(openingBalance.amount) +
        toCents(runningBalanceIncome._sum.amount ?? 0) -
        toCents(runningBalanceExpense._sum.amount ?? 0)
      : null
  const userCanEdit = canAccessAccounting(session?.user?.role)

  // Outstanding items: bank-side adjustment against the book balance (display only).
  const outstandingCentsOf = (t: TransactionType) =>
    toCents(outstanding.totals.find((r) => r.type === t)?._sum.amount ?? 0)
  const outstandingDepositsCents = outstandingCentsOf(TransactionType.INCOME)
  const outstandingPaymentsCents = outstandingCentsOf(TransactionType.EXPENSE)
  const { adjustedCents, differenceCents } = computeOutstandingAdjustment({
    bookCents,
    statementClosingCents: savedStatement ? toCents(savedStatement.closingBalance) : null,
    outstandingDepositsCents,
    outstandingPaymentsCents,
  })
  const outstandingRows = outstanding.rows.map((tx) => ({
    id: tx.id,
    dateLabel: fmtDate(tx.date),
    description: safeDecrypt(tx.description),
    amount: Number(tx.amount),
    type: tx.type,
    familyName: tx.family?.name ?? null,
  }))

  // No cast — let TS validate the real groupBy shape (_count: true → number).
  const sumOf = (rows: typeof reconciledByType, t: TransactionType) =>
    centsToNumber(toCents(rows.find((r) => r.type === t)?._sum.amount ?? 0))
  const countOf = (rows: typeof reconciledByType) => rows.reduce((n, r) => n + r._count, 0)

  const reconciledIn = sumOf(reconciledByType, TransactionType.INCOME)
  const reconciledOut = sumOf(reconciledByType, TransactionType.EXPENSE)
  const reconciledCount = countOf(reconciledByType)
  const pendingIn = sumOf(unreconciledByType, TransactionType.INCOME)
  const pendingOut = sumOf(unreconciledByType, TransactionType.EXPENSE)
  const unreconciledCount = countOf(unreconciledByType)

  // Running book balance down the list. Only meaningful when there is an
  // opening-balance anchor, the view isn't status-filtered (a running balance
  // that skips rows means nothing), and the window starts on or after the anchor
  // (else pre-anchor rows would double-count against the opening balance).
  const showRunningBalance = shouldShowRunningBalance(openingBalance, statusFilter, fromDate)
  let runningCents: number[] = []
  if (showRunningBalance) {
    // Balance carried into the window: opening + net movement strictly before
    // the window's start (matches the list's `gte: fromDate` lower bound).
    const preRange = { gte: openingBalance!.asOfDate, lt: fromDate }
    const [preIn, preExp] = await Promise.all([
      prisma.transaction.aggregate({
        where: { paymentAccountId: selectedAccount.id, type: TransactionType.INCOME, date: preRange },
        _sum: { amount: true },
      }),
      prisma.transaction.aggregate({
        where: { paymentAccountId: selectedAccount.id, type: TransactionType.EXPENSE, date: preRange },
        _sum: { amount: true },
      }),
    ])
    const startCents =
      toCents(openingBalance!.amount) + toCents(preIn._sum.amount) - toCents(preExp._sum.amount)
    runningCents = computeRunningBalances(
      decryptedTransactions.map((t) => ({ type: t.type, amountCents: toCents(t.amount) })),
      startCents
    )
  }

  const tableRows = decryptedTransactions.map((tx, i) => ({
    id: tx.id,
    dateLabel: fmtDate(tx.date),
    description: tx.description,
    amount: Number(tx.amount),
    familyName: tx.family?.name ?? null,
    type: tx.type as "INCOME" | "EXPENSE",
    reconciled: tx.reconciled,
    runningBalance: showRunningBalance ? centsToNumber(runningCents[i]) : null,
  }))

  return (
    <div>
      <PageHeader className="mb-6" title="Reconciliation" />

      <div className="mb-4">
        <ReconciliationFilters
          accounts={accounts}
          paymentAccountId={selectedAccount.id}
          from={fromStr}
          to={toStr}
          status={statusFilter}
        />
      </div>

      {/* Summary bar */}
      <div className="flex flex-wrap items-center gap-6 mb-4 p-4 bg-muted rounded-lg border border-border">
        <div>
          <p className="text-xs text-muted-foreground">Reconciled</p>
          <p className="text-sm font-semibold">
            {reconciledCount} transactions · <span className="text-income">{fmtAUD(reconciledIn)} in</span> · <span className="text-expense">{fmtAUD(reconciledOut)} out</span>
          </p>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">Pending</p>
          <p className="text-sm font-semibold">
            {unreconciledCount} transactions · <span className="text-income">{fmtAUD(pendingIn)} in</span> · <span className="text-expense">{fmtAUD(pendingOut)} out</span>
          </p>
        </div>
      </div>

      {/* Equation panel */}
      <ReconciliationEquationPanel
        openingBalance={openingBalance}
        calculated={calculated}
        periodIn={periodIn}
        periodOut={periodOut}
        paymentAccountId={selectedAccount.id}
        statementDateStr={toStr}
        savedStatement={savedStatement}
        userCanEdit={userCanEdit}
      />

      {periodAnchor && (
        <OutstandingItemsPanel
          rows={outstandingRows}
          truncated={outstanding.truncated}
          depositsTotal={centsToNumber(outstandingDepositsCents)}
          paymentsTotal={centsToNumber(outstandingPaymentsCents)}
          adjusted={adjustedCents === null ? null : centsToNumber(adjustedCents)}
          difference={differenceCents === null ? null : centsToNumber(differenceCents)}
          hasStatement={savedStatement !== null}
        />
      )}

      {/* Transactions table */}
      {decryptedTransactions.length === RECON_TX_CAP && (
        <div className="mb-3 p-3 bg-warning/10 border border-warning/40 rounded text-sm text-warning">
          Showing the first {RECON_TX_CAP.toLocaleString()} transactions for this date range. Narrow the date range to see the rest. The equation and summary totals above still reflect the full period.
        </div>
      )}
      <ReconcileTable
        rows={tableRows}
        userCanEdit={userCanEdit}
        paymentAccountId={selectedAccount.id}
        showRunningBalance={showRunningBalance}
      />
    </div>
  )
}
