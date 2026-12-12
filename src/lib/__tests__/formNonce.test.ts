/** @jest-environment node */
jest.mock("server-only", () => ({}))
jest.mock("@/lib/prisma", () => ({ prisma: { formNonce: { deleteMany: jest.fn() } } }))

import { spendFormNonce, purgeExpiredFormNonces } from "@/lib/formNonce"
import { prisma } from "@/lib/prisma"

describe("spendFormNonce", () => {
  it("spends once, then a replay loses (insert-or-ignore on the unique key)", async () => {
    const seen = new Set<string>()
    const client = {
      formNonce: {
        createMany: jest.fn(async ({ data }: { data: { nonce: string }[] }) => {
          if (seen.has(data[0].nonce)) return { count: 0 }
          seen.add(data[0].nonce)
          return { count: 1 }
        }),
      },
    }
    expect(await spendFormNonce(client, "a")).toBe(true)
    expect(client.formNonce.createMany).toHaveBeenCalledWith(expect.objectContaining({ skipDuplicates: true }))
    expect(await spendFormNonce(client, "a")).toBe(false)
    expect(await spendFormNonce(client, "b")).toBe(true)
  })

  it("keeps a spent row past the token lifetime plus a margin, so the purge cannot reopen an in-flight replay", async () => {
    const createMany = jest.fn().mockResolvedValue({ count: 1 })
    const before = Date.now()
    await spendFormNonce({ formNonce: { createMany } }, "c")
    const expiresAt: Date = createMany.mock.calls[0][0].data[0].expiresAt
    expect(expiresAt.getTime() - before).toBeGreaterThan(2 * 60 * 60 * 1000 + 30 * 60 * 1000)
  })

  it("purge logs a failure instead of throwing", async () => {
    const err = jest.spyOn(console, "error").mockImplementation(() => undefined)
    ;(prisma.formNonce.deleteMany as jest.Mock).mockRejectedValue(new Error("db down"))
    purgeExpiredFormNonces()
    await new Promise((r) => setImmediate(r))
    expect(err).toHaveBeenCalledWith("formNonce purge failed", expect.any(Error))
    err.mockRestore()
  })
})
