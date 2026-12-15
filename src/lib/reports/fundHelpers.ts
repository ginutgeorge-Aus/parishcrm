import { toCents } from "@/lib/formatting"

export type FundAggRow = { fundId: number | null; type: "INCOME" | "EXPENSE"; amount: { toString(): string } | string }
export type FundRow = { fundId: number | null; name: string; incomeCents: number; expenseCents: number; netCents: number }

/**
 * Aggregates transaction rows into one FundRow per fund (integer cents).
 * `fundId === null` collapses into a single "General (unassigned)" bucket —
 * transactions/petty-cash entries recorded without a fund. Caller pre-filters
 * rows to the target FY. When a fund named exactly "General" exists, the
 * unassigned bucket is folded into it (one "General" row instead of two).
 */
export function aggregateByFund(rows: FundAggRow[], fundNames: Map<number, string>): FundRow[] {
  const acc = new Map<number | null, { income: number; expense: number }>()
  let generalId: number | null = null
  for (const [id, name] of fundNames) {
    // Exact name, as fund create/delete protect it: a user fund "general" is a different fund.
    if (name === "General") { generalId = id; break }
  }
  for (const r of rows) {
    const key = r.fundId ?? generalId
    let a = acc.get(key)
    if (!a) {
      a = { income: 0, expense: 0 }
      acc.set(key, a)
    }
    if (r.type === "INCOME") a.income += toCents(r.amount)
    else a.expense += toCents(r.amount)
  }
  const out: FundRow[] = []
  for (const [fundId, a] of acc) {
    out.push({
      fundId,
      name: fundId === null ? "General (unassigned)" : (fundNames.get(fundId) ?? `Fund #${fundId}`),
      incomeCents: a.income,
      expenseCents: a.expense,
      netCents: a.income - a.expense,
    })
  }
  // Named funds first (by name), the General bucket (unassigned, or the real General fund it
  // was folded into) last. Equal-key branch first so the comparator stays reflexive
  // (cmp(a,a)===0) / a valid strict weak ordering.
  const isGeneral = (r: FundRow) => r.fundId === null || r.fundId === generalId
  return out.sort((x, y) => {
    if (x.fundId === y.fundId) return 0
    if (isGeneral(x) !== isGeneral(y)) return isGeneral(x) ? 1 : -1
    return x.name.localeCompare(y.name)
  })
}

/**
 * `fund` query value for a fund-report row's transactions drill-down. The folded
 * "General" row (fund named exactly "General", which also absorbs unassigned rows)
 * links `general:<id>` so the list includes the unassigned part; unassigned-only
 * is `none`; any other fund is its id.
 */
export function fundDrilldownParam(fundId: number | null, fundNames: Map<number, string>): string {
  if (fundId === null) return "none"
  return fundNames.get(fundId) === "General" ? `general:${fundId}` : String(fundId)
}

/**
 * Transactions-list href for a fund-report row, scoped to the report's FY so the
 * list matches the report total for past years. `fyEnd` is the exclusive start of
 * the next FY (as `fyDateRange` returns), so the inclusive `to` is the day before.
 */
export function fundDrilldownHref(
  fundId: number | null,
  fundNames: Map<number, string>,
  fyStart: Date,
  fyEnd: Date,
): string {
  const from = fyStart.toISOString().slice(0, 10)
  const to = new Date(fyEnd.getTime() - 86_400_000).toISOString().slice(0, 10)
  return `/accounting/transactions?fund=${fundDrilldownParam(fundId, fundNames)}&from=${from}&to=${to}`
}
