import { claimColumnLease, releaseColumnLease, renewColumnLease } from "@/lib/columnLease"

const updateMany = jest.fn()
const target = { model: { updateMany }, where: { id: 7, doneAt: null }, column: "claimedAt" }

beforeEach(() => updateMany.mockReset())

describe("claimColumnLease", () => {
  it("claims a free or stale lease and returns the stamp", async () => {
    updateMany.mockResolvedValue({ count: 1 })
    const now = new Date("2026-01-01T00:00:00Z")
    const claimAt = await claimColumnLease(target, now, 60_000)
    expect(claimAt).not.toBeNull()
    expect(claimAt!.getTime()).toBeGreaterThanOrEqual(now.getTime())
    const arg = updateMany.mock.calls[0][0]
    expect(arg.where).toMatchObject({ id: 7, doneAt: null })
    expect(arg.where.OR[0]).toEqual({ claimedAt: null })
    expect(arg.where.OR[1].claimedAt.lt.getTime()).toBe(claimAt!.getTime() - 60_000)
    expect(arg.data).toEqual({ claimedAt: claimAt })
  })

  it("returns null when another run holds a live lease", async () => {
    updateMany.mockResolvedValue({ count: 0 })
    expect(await claimColumnLease(target, new Date(), 60_000)).toBeNull()
  })

  it("never stamps earlier than the given now", async () => {
    updateMany.mockResolvedValue({ count: 1 })
    const future = new Date(Date.now() + 3_600_000)
    expect((await claimColumnLease(target, future, 1000))!.getTime()).toBe(future.getTime())
  })
})

describe("renewColumnLease", () => {
  it("keys on the held value and moves it strictly forward", async () => {
    updateMany.mockResolvedValue({ count: 1 })
    const lease = new Date(Date.now() + 10_000)
    const renewed = await renewColumnLease(target, lease)
    expect(renewed!.getTime()).toBeGreaterThan(lease.getTime())
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 7, doneAt: null, claimedAt: lease },
      data: { claimedAt: renewed },
    })
  })

  it("returns null when the lease was reclaimed", async () => {
    updateMany.mockResolvedValue({ count: 0 })
    expect(await renewColumnLease(target, new Date())).toBeNull()
  })
})

describe("releaseColumnLease", () => {
  it("clears only the lease this run holds", async () => {
    updateMany.mockResolvedValue({ count: 1 })
    const lease = new Date()
    await releaseColumnLease(target, lease)
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 7, doneAt: null, claimedAt: lease },
      data: { claimedAt: null },
    })
  })

  it("propagates database errors to the caller", async () => {
    updateMany.mockRejectedValue(new Error("db down"))
    await expect(releaseColumnLease(target, new Date())).rejects.toThrow("db down")
  })
})
