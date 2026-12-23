import Link from "next/link"
import { RetentionGate } from "@/components/shared/RetentionGate"
import { SignedMoney } from "@/components/shared/SignedMoney"
import { isDateLocked } from "@/lib/accountingLock"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { ReverseTransactionButton } from "@/components/accounting/ReverseTransactionButton"
import { DeleteTransactionButton } from "@/components/accounting/DeleteTransactionButton"
import { ReconcileToggleButton } from "@/components/accounting/ReconcileToggleButton"
import { RiskFlagBadges } from "@/components/accounting/RiskFlagBadges"
import { fmtAUD, formatDMY } from "@/lib/formatting"
import type { TransactionRow, TransactionsData } from "@/lib/reports/transactionsQuery"
import { transactionEditHref } from "@/lib/transactionFilters"

type Props = {
  transactions: TransactionRow[]
  lockDate: TransactionsData["lockDate"]
  userCanEdit: boolean
  userIsAdmin: boolean
  total: number
  income: number
  expense: number
  net: number
  /** Current list filter query, carried into Edit links so save/cancel returns here. */
  listQuery?: string
}

export function TransactionMobileList({
  transactions,
  lockDate,
  userCanEdit,
  userIsAdmin,
  total,
  income,
  expense,
  net,
  listQuery = "",
}: Readonly<Props>) {
  return (
    // Mobile: card per transaction (avoids sideways table scroll)
    <ul className="space-y-2 md:hidden">
      {transactions.length === 0 && (
        <li className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground">
          No transactions found
        </li>
      )}
      {transactions.map((tx) => {
        const isPettyCash = tx.pettyCashReceiptId != null || tx.pettyCashExpenseId != null || tx.pettyCashTransferId != null
        const pcSessionId = tx.pettyCashReceipt?.sessionId ?? tx.pettyCashExpense?.sessionId ?? tx.pettyCashTransfer?.sessionId
        const locked = isDateLocked(tx.date, lockDate)
        const meta = [
          tx.paymentAccountRel?.name ?? null,
          tx.family?.name ?? null,
        ].filter(Boolean).join(" · ")
        return (
          <li key={tx.id} className="rounded-lg border bg-card p-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="font-medium">
                  {tx.description}
                  {isPettyCash && <Badge variant="secondary" className="ml-2 text-xs">Petty Cash</Badge>}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {formatDMY(tx.date)} · {tx.account.code} {tx.account.name}
                </p>
                <RiskFlagBadges tx={tx} className="mt-1" />
              </div>
              <SignedMoney type={tx.type} amount={Number(tx.amount)} className="shrink-0 font-semibold" />
            </div>
            <div className="mt-2 flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-xs text-muted-foreground">{meta || "—"}</span>
              {userCanEdit && tx.paymentAccountId ? (
                <ReconcileToggleButton id={tx.id} reconciled={tx.reconciled} paymentAccountId={tx.paymentAccountId} />
              ) : tx.reconciled ? (
                <Badge variant="default">Reconciled</Badge>
              ) : (
                <Badge variant="outline">Pending</Badge>
              )}
            </div>
            <div className="mt-2 flex flex-wrap gap-2 border-t pt-2 print:hidden">
              <Button variant="ghost" size="sm" asChild>
                <Link href={`/accounting/transactions/${tx.id}`}>View</Link>
              </Button>
              {isPettyCash ? (
                pcSessionId != null && (
                  <Button variant="ghost" size="sm" asChild>
                    <Link href={`/accounting/petty-cash/sessions/${pcSessionId}`}>View session</Link>
                  </Button>
                )
              ) : (
                <>
                  {userCanEdit && (
                    locked ? (
                      <Button variant="ghost" size="sm" disabled aria-label="Edit — period locked">Edit</Button>
                    ) : (
                      <Button variant="ghost" size="sm" asChild>
                        <Link href={transactionEditHref(tx.id, listQuery)}>Edit</Link>
                      </Button>
                    )
                  )}
                  {userCanEdit && !locked && !tx.reconciled && tx.invoiceId == null && Number(tx.amount) > 0 && <ReverseTransactionButton id={tx.id} />}
                  {userIsAdmin && <RetentionGate date={tx.date}><DeleteTransactionButton id={tx.id} locked={locked} /></RetentionGate>}
                  {locked && !userIsAdmin && <span className="text-xs text-muted-foreground">Period locked</span>}
                </>
              )}
            </div>
          </li>
        )
      })}
      {transactions.length > 0 && (
        <li className="rounded-lg border bg-secondary p-3 text-sm">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">{total.toLocaleString()} transaction{total !== 1 ? "s" : ""}</span>
            <span className={`tabular font-semibold ${net >= 0 ? "text-income" : "text-expense"}`}>
              {net >= 0 ? "+" : "-"}{fmtAUD(Math.abs(net))}
            </span>
          </div>
          <div className="mt-1 flex justify-end gap-4 text-xs">
            <span className="text-income tabular">+{fmtAUD(income)}</span>
            <span className="text-expense tabular">-{fmtAUD(expense)}</span>
          </div>
        </li>
      )}
    </ul>
  )
}
