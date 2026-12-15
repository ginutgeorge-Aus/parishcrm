import { toCents } from "@/lib/formatting"

export type StatementBalances = { opening: string | null; closing: string | null }

/** Validate the `statementBalances` field of the upload response (signed dollar strings or null). */
export function parseStatementBalances(v: unknown): StatementBalances | null {
  if (!v || typeof v !== "object") return null
  const { opening, closing } = v as Record<string, unknown>
  const ok = (x: unknown): x is string => typeof x === "string" && /^-?\d+\.\d{2}$/.test(x)
  if (!ok(opening) && !ok(closing)) return null
  return { opening: ok(opening) ? opening : null, closing: ok(closing) ? closing : null }
}

export type BalanceCheck = {
  opening: string | null
  closing: string | null
  inCents: number
  outCents: number
  /** opening + in - out equals closing; null when either balance is missing. */
  reconciles: boolean | null
}

/** Compare the statement's own opening/closing balance with the file's row totals (completeness check). */
export function checkStatementBalances(
  rows: { type: "INCOME" | "EXPENSE"; amount: string }[],
  balances: StatementBalances,
): BalanceCheck {
  let inCents = 0
  let outCents = 0
  for (const r of rows) {
    if (r.type === "INCOME") inCents += toCents(r.amount)
    else outCents += toCents(r.amount)
  }
  const reconciles =
    balances.opening !== null && balances.closing !== null
      ? toCents(balances.opening) + inCents - outCents === toCents(balances.closing)
      : null
  return { ...balances, inCents, outCents, reconciles }
}
