import { redirect } from "next/navigation"
import { PageHeader } from "@/components/shared/PageHeader"
import Link from "next/link"
import { auth } from "@/auth"
import { isAdmin } from "@/lib/roleGuard"
import { prisma } from "@/lib/prisma"
import { PERSON_PICKER_CAP } from "@/lib/constants"
import { Button } from "@/components/ui/button"
import { OpeningBalanceForm } from "@/components/accounting/OpeningBalanceForm"
import { PettyCashCustodianForm } from "@/components/accounting/PettyCashCustodianForm"
import { PeriodLockForm } from "@/components/accounting/PeriodLockForm"
import { PaymentAccountsManager } from "@/components/accounting/PaymentAccountsManager"
import { getPettyCashDefaultCustodianId } from "@/lib/actions/settings"
import { getAccountingLockDate } from "@/lib/accountingLock"
import { getPaymentAccounts } from "@/lib/paymentAccounts"
import { getInvoiceSettings } from "@/lib/invoiceSettings"
import { InvoiceSettingsForm } from "@/components/accounting/InvoiceSettingsForm"
import { getEnabledFeatures } from "@/lib/featureFlags"
import { formatSydneyDateTime } from "@/lib/dates"

/** Accounting settings (ADMIN). Petty cash and invoice sections show only while their feature is on. */
export default async function AccountingSettingsPage() {
  const session = await auth()
  if (!isAdmin(session?.user?.role)) redirect("/")

  const [balances, people, custodianId, lockDate, accounts, invoiceSettings, features] = await Promise.all([
    prisma.accountOpeningBalance.findMany(),
    prisma.person.findMany({
      where: { archivedAt: null },
      orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
      select: { id: true, firstName: true, lastName: true },
      take: PERSON_PICKER_CAP,
    }),
    getPettyCashDefaultCustodianId(),
    getAccountingLockDate(),
    getPaymentAccounts(),
    getInvoiceSettings(),
    getEnabledFeatures(),
  ])

  // What the lock covers and who set it (latest audit row for the setting), only when a lock is set.
  const lockNextDay = lockDate ? new Date(Date.UTC(lockDate.getUTCFullYear(), lockDate.getUTCMonth(), lockDate.getUTCDate() + 1)) : null
  const [lockedCount, lockSetBy] = lockNextDay
    ? await Promise.all([
        prisma.transaction.count({ where: { date: { lt: lockNextDay } } }),
        prisma.auditLog.findFirst({
          where: { action: "ACCOUNTING_LOCK_DATE_SET", resourceType: "AppSetting" },
          orderBy: { createdAt: "desc" },
          select: { createdAt: true, user: { select: { name: true } } },
        }),
      ])
    : [0, null]

  const balancesByAccountId = new Map(
    balances.map((b) => [b.paymentAccountId, { amount: b.amount.toString(), asOfDate: b.asOfDate }])
  )

  let allPeople = people
  if (custodianId && !people.some((p) => p.id === custodianId)) {
    const custodian = await prisma.person.findUnique({
      where: { id: custodianId },
      select: { id: true, firstName: true, lastName: true },
    })
    if (custodian) allPeople = [...people, custodian]
  }

  return (
    <div className="max-w-xl space-y-6">
      <PageHeader title="Accounting settings" />

      <div className="bg-card rounded-lg border border-border p-6">
        <h2 className="text-sm font-semibold text-muted-foreground mb-1">
          Opening balances
        </h2>
        <p className="text-sm text-muted-foreground mb-5">
          Set the starting balance and as-of date for each payment account.
          The dashboard will show: opening balance + all income − all expenses recorded on or after that date (enter the balance as at the start of that day).
        </p>
        <div className="flex gap-3 text-xs font-medium text-muted-foreground mb-1 ml-24">
          <span className="w-36">Opening amount</span>
          <span>As-of date</span>
        </div>
        <OpeningBalanceForm accounts={accounts} balancesByAccountId={balancesByAccountId} />
      </div>

      {features.has("pettyCash") && (
      <div className="bg-card rounded-lg border border-border p-6">
        <h2 className="text-sm font-semibold text-muted-foreground mb-1">
          Petty cash auto-open
        </h2>
        <p className="text-sm text-muted-foreground mb-5">
          A petty cash session for each Sunday is opened automatically (zero opening balance)
          under this custodian when someone opens the Petty Cash page. Set to &ldquo;None&rdquo; to disable.
        </p>
        <PettyCashCustodianForm people={allPeople} currentId={custodianId} />
      </div>
      )}

      <div className="bg-card rounded-lg border border-border p-6">
        <h2 className="text-sm font-semibold text-muted-foreground mb-1">Period lock</h2>
        <p className="text-sm text-muted-foreground mb-5">
          Transactions dated on or before this date become read-only — no create, edit, or delete.
          Leave blank to remove the lock. ADMIN only.
        </p>
        {lockDate && (
          <p className="text-sm mb-4" data-testid="lock-summary">
            Currently locks {lockedCount} transaction{lockedCount === 1 ? "" : "s"}
            {lockSetBy ? ` · set by ${lockSetBy.user?.name ?? "System"} on ${formatSydneyDateTime(lockSetBy.createdAt)}` : ""}.
          </p>
        )}
        <PeriodLockForm currentLockDate={lockDate ? lockDate.toISOString().slice(0, 10) : null} />
      </div>

      <div className="bg-card rounded-lg border border-border p-6">
        <h2 className="text-sm font-semibold text-muted-foreground mb-1">
          Payment accounts
        </h2>
        <p className="text-sm text-muted-foreground mb-5">
          Manage the bank and cash accounts used across transactions, reconciliation, and reports.
        </p>
        <PaymentAccountsManager accounts={accounts} />
      </div>

      {features.has("invoices") && (
      <div className="bg-card rounded-lg border border-border p-6">
        <h2 className="text-sm font-semibold text-muted-foreground mb-1">
          Invoices
        </h2>
        <p className="text-sm text-muted-foreground mb-5">
          GST registration switches new invoices to Tax Invoices with GST lines. Payment details
          are printed on every invoice.
        </p>
        <InvoiceSettingsForm initial={invoiceSettings} />
      </div>
      )}

      <div className="bg-card rounded-lg border border-border p-6">
        <h2 className="text-sm font-semibold text-muted-foreground mb-1">
          Funds
        </h2>
        <p className="text-sm text-muted-foreground mb-5">
          Fund / ministry tracking — split transactions, petty cash receipts, and expenses across
          funds (e.g. General, Building). Manage the fund list, active status, and sort order here.
        </p>
        <Button asChild>
          <Link href="/accounting/settings/funds">Manage funds</Link>
        </Button>
      </div>
    </div>
  )
}
