import { aggregateByFund } from "@/lib/reports/fundHelpers"

const rows = [
  { fundId: 1, type: "INCOME" as const, amount: "100.00" },
  { fundId: 1, type: "EXPENSE" as const, amount: "40.00" },
  { fundId: null, type: "INCOME" as const, amount: "10.00" },
]
const names = new Map<number, string>([[1, "Building"]])

describe("aggregateByFund", () => {
  it("aggregates income/expense/net per fund with a General bucket for null", () => {
    const out = aggregateByFund(rows, names)
    const building = out.find((r) => r.fundId === 1)!
    expect(building.incomeCents).toBe(10000)
    expect(building.expenseCents).toBe(4000)
    expect(building.netCents).toBe(6000)
    const general = out.find((r) => r.fundId === null)!
    expect(general.name).toBe("General (unassigned)")
    expect(general.incomeCents).toBe(1000)
  })

  it("sorts named funds first (by name), General bucket last", () => {
    const multi = [
      { fundId: 2, type: "INCOME" as const, amount: "5.00" },
      { fundId: 1, type: "INCOME" as const, amount: "5.00" },
      { fundId: null, type: "INCOME" as const, amount: "5.00" },
    ]
    const multiNames = new Map<number, string>([
      [1, "Zeta Fund"],
      [2, "Alpha Fund"],
    ])
    const out = aggregateByFund(multi, multiNames)
    expect(out.map((r) => r.name)).toEqual(["Alpha Fund", "Zeta Fund", "General (unassigned)"])
  })

  it("folds the unassigned bucket into a fund named General", () => {
    const out = aggregateByFund(
      [
        { fundId: 3, type: "INCOME" as const, amount: "20.00" },
        { fundId: null, type: "INCOME" as const, amount: "5.00" },
        { fundId: null, type: "EXPENSE" as const, amount: "2.00" },
      ],
      new Map([[3, "General"]]),
    )
    expect(out).toEqual([{ fundId: 3, name: "General", incomeCents: 2500, expenseCents: 200, netCents: 2300 }])
  })

  it("keeps the folded General fund last among alphabetised funds", () => {
    const out = aggregateByFund(
      [
        { fundId: 1, type: "INCOME" as const, amount: "1.00" },
        { fundId: 2, type: "INCOME" as const, amount: "1.00" },
        { fundId: 3, type: "INCOME" as const, amount: "1.00" },
        { fundId: null, type: "INCOME" as const, amount: "1.00" },
      ],
      new Map([[1, "Alpha"], [2, "General"], [3, "Zeta"]]),
    )
    expect(out.map((r) => r.name)).toEqual(["Alpha", "Zeta", "General"])
  })

  it("does not alias a differently cased or padded fund name to the reserved General fund", () => {
    const out = aggregateByFund(
      [
        { fundId: 4, type: "INCOME" as const, amount: "3.00" },
        { fundId: null, type: "INCOME" as const, amount: "2.00" },
      ],
      new Map([[4, " general "]]),
    )
    expect(out).toEqual([
      { fundId: 4, name: " general ", incomeCents: 300, expenseCents: 0, netCents: 300 },
      { fundId: null, name: "General (unassigned)", incomeCents: 200, expenseCents: 0, netCents: 200 },
    ])
  })
})
