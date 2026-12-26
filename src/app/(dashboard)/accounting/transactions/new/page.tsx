import { redirect } from "next/navigation"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { canAccessAccounting } from "@/lib/roleGuard"
import { createTransaction } from "@/lib/actions/transaction"
import { getActiveFunds } from "@/lib/actions/fund"
import { getPaymentAccounts } from "@/lib/paymentAccounts"
import { safeDecrypt } from "@/lib/crypto"
import { parseRouteId } from "@/lib/validation"
import { buildReenterPrefill } from "@/lib/transactionReenter"
import { TransactionForm } from "@/components/accounting/TransactionForm"

export default async function NewTransactionPage(props: Readonly<{ searchParams: Promise<{ from?: string | string[] }> }>) {
  const session = await auth()
  if (!canAccessAccounting(session?.user?.role)) redirect("/")
  const { from } = await props.searchParams
  const fromId = typeof from === "string" ? parseRouteId(from) : null

  const [accounts, families, funds, paymentAccounts, source] = await Promise.all([
    prisma.account.findMany({ where: { isActive: true }, orderBy: { code: "asc" } }),
    prisma.family.findMany({
      where: { archivedAt: null },
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
        people: { where: { archivedAt: null }, select: { id: true, firstName: true, lastName: true }, orderBy: { firstName: "asc" } },
      },
    }),
    getActiveFunds(),
    getPaymentAccounts({ activeOnly: true }),
    // "Reverse and re-enter": copy the reversed row into a blank new entry. Nothing is saved until the user submits.
    fromId === null
      ? null
      : prisma.transaction.findUnique({
          where: { id: fromId },
          select: {
            amount: true, type: true, accountId: true, paymentAccountId: true, fundId: true, familyId: true, personId: true,
            description: true, reference: true, notes: true,
          },
        }),
  ])

  const prefill = source
    ? buildReenterPrefill(
        {
          ...source,
          description: safeDecrypt(source.description),
          notes: source.notes ? safeDecrypt(source.notes) : null,
          reference: source.reference ? safeDecrypt(source.reference) : null,
        },
        { accounts, families, funds, paymentAccounts },
      )
    : undefined

  return (
    <div>
      <h2 className="text-2xl font-semibold text-foreground mb-6">New transaction</h2>
      {prefill && (
        <p role="status" className="mb-4 rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground">
          Pre-filled from the reversed entry. Check the details and the date, then save. Nothing is saved until you do.
        </p>
      )}
      <TransactionForm action={createTransaction} prefill={prefill} accounts={accounts} families={families} funds={funds} paymentAccounts={paymentAccounts} />
    </div>
  )
}
