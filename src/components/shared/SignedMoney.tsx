import { cn } from "@/lib/utils"
import { fmtAUD } from "@/lib/formatting"

/**
 * The one money cell for a ledger amount: `+$1,234.56` in the income colour for
 * INCOME, `-$1,234.56` in the expense colour for everything else (including a negative INCOME). Tabular digits,
 * never wraps, so columns line up and a phone row does not break mid-amount.
 * @param props `type` is the transaction type, `amount` the unsigned amount.
 */
export function SignedMoney({
  type,
  amount,
  className,
}: Readonly<{ type: string; amount: number; className?: string }>) {
  // A negative INCOME (refund/reversal) reduces the ledger, so it reads as money out.
  const income = type === "INCOME" && amount >= 0
  return (
    <span
      data-tone={income ? "income" : "expense"}
      className={cn("tabular whitespace-nowrap", income ? "text-income" : "text-expense", className)}
    >
      {income ? "+" : "-"}
      {fmtAUD(Math.abs(amount))}
    </span>
  )
}
