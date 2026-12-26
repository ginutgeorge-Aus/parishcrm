import type { TransactionType } from "@/lib/generated/prisma/enums"

type Source = {
  amount: { toString(): string }
  type: TransactionType
  accountId: number
  paymentAccountId: number | null
  fundId: number | null
  familyId: number | null
  personId: number | null
  description: string
  reference: string | null
  notes: string | null
}

type Options = {
  accounts: { id: number }[]
  families: { id: number; people: { id: number }[] }[]
  funds: { id: number }[]
  paymentAccounts: { id: number; kind: "BANK" | "CASH" }[]
}

/** What `safeDecrypt` returns for a value it cannot decrypt. Never copied into a new entry. */
export const DECRYPT_ERROR_MARKER = "[decryption error]"

/** True when any copied text field could not be decrypted (so the form shows a warning). */
export function hasUnreadableText(source: Pick<Source, "description" | "reference" | "notes">): boolean {
  return [source.description, source.reference, source.notes].includes(DECRYPT_ERROR_MARKER)
}

function readable<T extends string | null>(v: T): T | "" {
  return v === DECRYPT_ERROR_MARKER ? "" : v
}

/**
 * Defaults for the new-transaction form when re-entering a reversed row. Selections that the new-entry form
 * cannot offer (a deactivated category or fund, a deactivated or CASH payment account, an archived family or person) are dropped
 * so the user picks again, instead of submitting a value the form no longer lists. The date is not copied:
 * the form starts on today. Text that could not be decrypted is blanked, never copied as the error marker.
 * @param source decrypted fields of the reversed row
 * @param options what the new-entry form currently offers
 */
export function buildReenterPrefill(source: Source, options: Options) {
  const family = options.families.find((f) => f.id === source.familyId)
  const personOk = family != null && source.personId != null && family.people.some((p) => p.id === source.personId)
  return {
    // Amounts are stored as Decimal; the original is positive (only positive rows can be reversed), so no sign handling.
    amount: source.amount.toString(),
    type: source.type,
    accountId: options.accounts.some((a) => a.id === source.accountId) ? source.accountId : null,
    paymentAccountId: options.paymentAccounts.some((a) => a.id === source.paymentAccountId && a.kind === "BANK") ? source.paymentAccountId : null,
    fundId: options.funds.some((f) => f.id === source.fundId) ? source.fundId : null,
    familyId: family ? family.id : null,
    personId: personOk ? source.personId : null,
    description: readable(source.description),
    reference: readable(source.reference),
    notes: readable(source.notes),
  }
}
