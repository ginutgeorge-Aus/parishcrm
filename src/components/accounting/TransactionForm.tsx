"use client"

import { useState, useEffect, useRef } from "react"
import Link from "next/link"
import { transactionListHref } from "@/lib/transactionFilters"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { MoneyInput } from "@/components/ui/MoneyInput"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { ActionResult } from "@/lib/actions/types"
import { AccountType, TransactionType } from "@/lib/generated/prisma/enums"
import type { PaymentAccountLite } from "@/lib/paymentAccounts"
import { APP_CURRENCY } from "@/lib/appConfig"
import {
  fromSentinel,
  idToStringOrEmpty,
  findDefaultBankAccountId,
  initialPaymentAccountId,
  initialFundId,
  deriveTransactionType,
  formatUpdatedAt,
  submitLabel,
} from "@/lib/transactionFormHelpers"
import { FormError } from "@/components/shared/FormError"
import { useRetainedForm } from "@/components/shared/useRetainedForm"

type Account = { id: number; code: string; name: string; type: AccountType }
type Family = { id: number; name: string; people: { id: number; firstName: string; lastName: string }[] }
type Transaction = {
  id: number
  date: Date
  description: string
  amount: number | { toString(): string }
  type: TransactionType
  accountId: number
  paymentAccountId: number | null
  familyId: number | null
  personId: number | null
  reference: string | null
  notes: string | null
  // reconciled is intentionally NOT read here — the edit form used to
  // render a "Reconciled" checkbox that flipped it via the plain update path,
  // bypassing the ownership + balance guards the dedicated toggle/reconcile
  // actions enforce. Reconciling only happens on the transactions list /
  // reconciliation page now.
  fundId?: number | null
  // Last-seen version for optimistic concurrency. Serialized across the
  // RSC boundary as a Date or ISO string depending on Next's transport.
  updatedAt?: Date | string
}

// Use local time getters so the date input reflects the user's browser timezone
// rather than UTC (toISOString() would show yesterday before ~10am Sydney time).
function fmtDateInput(d: Date) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

export function TransactionForm({
  action,
  transaction,
  prefill,
  accounts,
  families,
  funds,
  paymentAccounts,
  backQuery = "",
}: Readonly<{
  action: (_prev: ActionResult, formData: FormData) => Promise<ActionResult>
  transaction?: Transaction
  /** New-entry defaults copied from an existing row (void and re-enter). Never makes the form an edit; date stays today. */
  prefill?: Omit<Transaction, "id" | "updatedAt" | "date" | "accountId"> & { accountId: number | null }
  accounts: Account[]
  families: Family[]
  funds: { id: number; name: string }[]
  paymentAccounts: PaymentAccountLite[]
  /** Sanitised list filter query to return to after save/cancel (edit only). */
  backQuery?: string
}>) {
  const [state, onSubmit, isPending, errorSeq] = useRetainedForm(action)
  const seed = transaction ?? prefill

  const incomeAccounts = accounts.filter((a) => a.type === AccountType.INCOME)
  const expenseAccounts = accounts.filter((a) => a.type === AccountType.EXPENSE)

  const [selectedAccountId, setSelectedAccountId] = useState(idToStringOrEmpty(seed?.accountId))
  // New entries preselect the account flagged Default (an active BANK account);
  // edits keep the row's own account. Without this the picker starts blank and
  // the "Default" flag never actually preselects a posting account.
  const defaultBankAccountId = findDefaultBankAccountId(paymentAccounts)
  const [paymentAccountId, setPaymentAccountId] = useState<string>(
    // A re-entry keeps a dropped payment account blank (the user picks again); plain new entries get the default bank.
    transaction || !prefill ? initialPaymentAccountId(transaction?.paymentAccountId, defaultBankAccountId) : idToStringOrEmpty(prefill.paymentAccountId)
  )
  // The caller passes ALL accounts (active + inactive, both kinds) so a
  // deactivated-but-still-referenced BANK account keeps rendering here — same
  // reasoning as the edit page's accountOptions for the category picker
  //. A row's own payment account might also be CASH-kind (a legacy
  // manual entry — PETTY_CASH is excluded from this form's own picker);
  // it renders via the disabled sentinel below instead of the normal list.
  const bankAccounts = paymentAccounts.filter((a) => a.kind === "BANK")
  const currentPaymentAccount = paymentAccounts.find((a) => String(a.id) === paymentAccountId)
  const [familyId, setFamilyId] = useState(idToStringOrEmpty(seed?.familyId))
  const [personId, setPersonId] = useState(idToStringOrEmpty(seed?.personId))
  const generalFundId = funds.find((f) => f.name === "General")?.id
  // Edit mode must reflect the row's actual fundId — including genuinely null
  // (unassigned) — never fall back to General, or saving an untouched select
  // silently reassigns the transaction to General. The General default
  // only applies when creating a brand-new transaction (no `transaction` prop).
  const [fundId, setFundId] = useState(
    initialFundId(!!seed, seed?.fundId, generalFundId)
  )

  const selectedFamily = families.find((f) => String(f.id) === familyId)

  // Type is derived from the selected account, not stored — keeping it in
  // useState + syncing via useEffect was a derived-state anti-pattern.
  // No account selected → fall back to the row's stored type (edit) or INCOME
  // (new), matching the prior useState default + early-return-in-effect.
  const selectedAccount = accounts.find((a) => String(a.id) === selectedAccountId)
  const derivedType = deriveTransactionType(selectedAccount?.type, seed?.type)

  // Clear the selected member only when the user actually CHANGES the family,
  // never on the initial mount — an unconditional reset here wiped the
  // pre-selected personId when editing an existing giving transaction, silently
  // unlinking the member on save.
  const familyIdRef = useRef(familyId)
  useEffect(() => {
    if (familyIdRef.current !== familyId) {
      familyIdRef.current = familyId
       
      setPersonId("")
    }
  }, [familyId])

  return (
    <form onSubmit={onSubmit} className="max-w-lg space-y-4">
      <FormError error={state?.error} errorKey={errorSeq} className="p-3">
          {/* Likely-duplicate warning: the button's own name/value pair
              is only included in the submitted FormData when it — not the main
              submit button — triggers the form, so re-submitting via the
              regular button never silently confirms a duplicate. */}
          {state?.duplicateWarning && (
            <Button type="submit" name="confirmDuplicate" value="true" variant="outline" size="sm" disabled={isPending}>
              Post anyway
            </Button>
          )}
      </FormError>

      {/* Optimistic-concurrency token — the row's last-seen version, so
          the server can reject a save that would clobber a concurrent edit. */}
      {transaction?.updatedAt && (
        <input type="hidden" name="updatedAt" value={formatUpdatedAt(transaction.updatedAt)} />
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="space-y-1">
          <Label htmlFor="date">Date</Label>
          <Input
            id="date"
            name="date"
            type="date"
            defaultValue={transaction ? fmtDateInput(transaction.date) : fmtDateInput(new Date())}
            required
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="amount">Amount ({APP_CURRENCY})</Label>
          <MoneyInput
            id="amount"
            name="amount"
            defaultValue={seed ? Number(seed.amount).toFixed(2) : ""}
            required
          />
        </div>
      </div>

      <div className="space-y-1">
        <Label htmlFor="description">Description</Label>
        <Input id="description" name="description" defaultValue={seed?.description} required />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="space-y-1">
          <Label htmlFor="account">Category</Label>
          <Select
            name="accountId"
            value={selectedAccountId}
            onValueChange={setSelectedAccountId}
            required
          >
            <SelectTrigger id="account">
              <SelectValue placeholder="Select category" />
            </SelectTrigger>
            <SelectContent>
              {incomeAccounts.length > 0 && (
                <SelectGroup>
                  <SelectLabel>Income</SelectLabel>
                  {incomeAccounts.map((a) => (
                    <SelectItem key={a.id} value={String(a.id)}>{a.code} {a.name}</SelectItem>
                  ))}
                </SelectGroup>
              )}
              {expenseAccounts.length > 0 && (
                <SelectGroup>
                  <SelectLabel>Expense</SelectLabel>
                  {expenseAccounts.map((a) => (
                    <SelectItem key={a.id} value={String(a.id)}>{a.code} {a.name}</SelectItem>
                  ))}
                </SelectGroup>
              )}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1">
          <Label htmlFor="type">Type</Label>
          {/* Type is derived from the selected account, not user-editable — an
              editable control let the user contradict the account and hit a
              generic server error. Submit it via a hidden input. */}
          <input type="hidden" name="type" value={derivedType} />
          <div
            id="type"
            className="flex h-9 items-center rounded-md border border-input bg-muted px-3 text-sm text-muted-foreground"
            aria-readonly
          >
            {derivedType}
          </div>
        </div>
      </div>

      <div className="space-y-1">
        <Label htmlFor="fundId">Fund</Label>
        {/* Radix Select can't have a SelectItem with an empty value, so
            "unassigned" is a non-empty sentinel mapped back to "" here — same
            pattern as the familyId select below. */}
        <input type="hidden" name="fundId" value={fundId} />
        <Select value={fundId || "NONE"} onValueChange={(v: string) => setFundId(fromSentinel(v))}>
          <SelectTrigger id="fundId" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="NONE">— unassigned —</SelectItem>
            {funds.map((f) => (
              <SelectItem key={f.id} value={String(f.id)}>{f.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-1">
        <Label htmlFor="paymentAccount">Payment account</Label>
        <input type="hidden" name="paymentAccountId" value={paymentAccountId} />
        <Select value={paymentAccountId} onValueChange={setPaymentAccountId}>
          <SelectTrigger id="paymentAccount">
            <SelectValue placeholder="Select payment account" />
          </SelectTrigger>
          <SelectContent>
            {/* CASH-kind accounts excluded — petty cash rows enter the
                ledger only via petty-cash sessions, never manual entry. A
                CASH-kind row already on this transaction (blocked from editing
                server-side) still shows its value via a disabled sentinel. */}
            {currentPaymentAccount?.kind === "CASH" && (
              <SelectItem value={String(currentPaymentAccount.id)} disabled>
                {currentPaymentAccount.name} (managed by session)
              </SelectItem>
            )}
            {bankAccounts.map((a) => (
              <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="space-y-1">
          <Label htmlFor="familyId">
            Member family <span className="text-muted-foreground text-xs">(optional)</span>
            {familyId && <span className="ml-2 text-xs font-medium text-primary">· Giving transaction</span>}
          </Label>
          {/* Radix Select can't have a SelectItem with an empty value, so "no
              family" is a non-empty sentinel mapped back to "" here; the real
              form value is carried by the hidden input, not Select's own
              (unused) name prop. */}
          <input type="hidden" name="familyId" value={familyId} />
          <Select
            value={familyId || "NONE"}
            onValueChange={(v: string) => setFamilyId(fromSentinel(v))}
          >
            <SelectTrigger id="familyId" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="NONE">— none —</SelectItem>
              {families.map((f) => (
                <SelectItem key={f.id} value={String(f.id)}>{f.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1">
          <Label htmlFor="personId">Member <span className="text-muted-foreground text-xs">(optional)</span></Label>
          <input type="hidden" name="personId" value={personId} />
          <Select
            value={personId || "NONE"}
            onValueChange={(v: string) => setPersonId(fromSentinel(v))}
            disabled={!familyId}
          >
            <SelectTrigger id="personId" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="NONE">{familyId ? "— any member —" : "— select family first —"}</SelectItem>
              {selectedFamily?.people.map((p) => (
                <SelectItem key={p.id} value={String(p.id)}>
                  {p.firstName} {p.lastName}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="space-y-1">
        <Label htmlFor="reference">Reference <span className="text-muted-foreground text-xs">(optional — cheque/envelope)</span></Label>
        <Input id="reference" name="reference" defaultValue={seed?.reference ?? ""} />
      </div>

      <div className="space-y-1">
        <Label htmlFor="notes">Notes <span className="text-muted-foreground text-xs">(optional)</span></Label>
        <Textarea id="notes" name="notes" defaultValue={seed?.notes ?? ""} rows={2} />
      </div>

      {backQuery && <input type="hidden" name="back" value={backQuery} />}

      <div className="flex gap-3 pt-2">
        <Button type="submit" disabled={isPending}>{submitLabel(isPending, !!transaction)}</Button>
        <Button type="button" variant="outline" asChild>
          <Link href={transactionListHref(backQuery)}>Cancel</Link>
        </Button>
      </div>
    </form>
  )
}
