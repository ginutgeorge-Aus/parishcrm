/** @jest-environment node */
import { lockFamilySubmissions, lockMergeSubmissions } from "@/lib/familySubmissionLock"

type Tx = Parameters<typeof lockFamilySubmissions>[0]

/** Fake transaction recording lock and count calls in order. */
function makeTx(pending: number) {
  const calls: string[] = []
  const tx = {
    $queryRaw: jest.fn(async (_s: TemplateStringsArray, ...v: unknown[]) => { calls.push(`lock:${v[0]}`); return [] }),
    familyUpdateSubmission: { count: jest.fn(async () => { calls.push("count"); return pending }) },
  }
  return { tx: tx as unknown as Tx, raw: tx, calls }
}

describe("lockMergeSubmissions", () => {
  it("locks both families in ascending id order, then counts the source's PENDING rows", async () => {
    const { tx, raw, calls } = makeTx(2)
    expect(await lockMergeSubmissions(tx, 9, 4)).toBe(2)
    expect(calls).toEqual(["lock:4", "lock:9", "count"])
    expect(raw.familyUpdateSubmission.count).toHaveBeenCalledWith({ where: { familyId: 9, status: "PENDING" } })
  })
})

describe("lockFamilySubmissions", () => {
  it("takes one advisory lock keyed on the family id", async () => {
    const { tx, calls } = makeTx(0)
    await lockFamilySubmissions(tx, 7)
    expect(calls).toEqual(["lock:7"])
  })
})
