import { buildReenterPrefill } from "@/lib/transactionReenter"

const source = {
  amount: { toString: () => "42.50" },
  type: "EXPENSE" as const,
  accountId: 5,
  paymentAccountId: 2,
  fundId: 3,
  familyId: 7,
  personId: 70,
  description: "Printer paper",
  reference: "REF-1",
  notes: "n",
}
const options = {
  accounts: [{ id: 5 }],
  families: [{ id: 7, people: [{ id: 70 }] }],
  funds: [{ id: 3 }],
  paymentAccounts: [{ id: 2 }],
}

describe("buildReenterPrefill", () => {
  it("copies every field the new-entry form offers", () => {
    expect(buildReenterPrefill(source, options)).toEqual({
      amount: "42.50", type: "EXPENSE", accountId: 5, paymentAccountId: 2, fundId: 3, familyId: 7, personId: 70,
      description: "Printer paper", reference: "REF-1", notes: "n",
    })
  })
  it("does not carry a date or id, so the form starts on today and stays a create", () => {
    const out = buildReenterPrefill(source, options)
    expect(out).not.toHaveProperty("date")
    expect(out).not.toHaveProperty("id")
  })
  it("drops selections the new-entry form no longer lists", () => {
    const out = buildReenterPrefill(source, { accounts: [], families: [], funds: [], paymentAccounts: [] })
    expect(out).toMatchObject({ accountId: null, paymentAccountId: null, fundId: null, familyId: null, personId: null })
  })
  it("drops a person who is no longer in the family", () => {
    const out = buildReenterPrefill(source, { ...options, families: [{ id: 7, people: [] }] })
    expect(out).toMatchObject({ familyId: 7, personId: null })
  })
})
