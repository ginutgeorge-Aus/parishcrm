/** @jest-environment node */
// AUD-7-08: create-admin-user must exit non-zero when creating the user fails,
// so setup automation does not report success with no admin.

export {} // module scope

const create = jest.fn()
const auditCreate = jest.fn(async () => ({}))
const disconnect = jest.fn(async () => {})

jest.mock("../../lib/generated/prisma/client", () => ({
  Prisma: { empty: "", sql: () => "" },
  PrismaClient: jest.fn(() => ({
    // No top-level user/auditLog writers: both inserts must go through the transaction client.
    $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb({ user: { create }, auditLog: { create: auditCreate } })),
    $queryRaw: jest.fn(async () => []),
    $disconnect: disconnect,
  })),
}))
jest.mock("@prisma/adapter-pg", () => ({ PrismaPg: jest.fn() }))
jest.mock("bcryptjs", () => ({ __esModule: true, default: { hash: jest.fn(async () => "hash") } }))

const flush = () => new Promise((r) => setTimeout(r, 0))

describe("create-admin-user script", () => {
  const prevExit = process.exitCode
  beforeEach(() => {
    jest.resetModules()
    create.mockReset()
    auditCreate.mockClear()
    process.env.DATABASE_URL = "postgresql://u:p@localhost:5432/db"
    process.env.USER_EMAIL = "new.admin@church.test"
    process.env.USER_PASSWORD = "Sup3r-secret-pass!"
    process.exitCode = undefined
    jest.spyOn(console, "error").mockImplementation(() => {})
    jest.spyOn(console, "log").mockImplementation(() => {})
  })
  afterEach(() => {
    process.exitCode = prevExit
    jest.restoreAllMocks()
    for (const k of ["DATABASE_URL", "USER_EMAIL", "USER_PASSWORD"]) delete process.env[k]
  })

  it("exits non-zero when create fails", async () => {
    create.mockRejectedValue(new Error("db down"))
    await import("../../../scripts/create-admin-user")
    await flush()
    expect(process.exitCode).toBe(1)
    expect(disconnect).toHaveBeenCalled()
  })

  it("exits zero on success", async () => {
    create.mockResolvedValue({ id: 1, email: "new.admin@church.test", role: "ADMIN" })
    await import("../../../scripts/create-admin-user")
    await flush()
    expect(process.exitCode).toBeUndefined()
    expect(auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: null, action: "USER_CREATED", resourceId: 1, metadata: expect.objectContaining({ role: "ADMIN" }) }),
    })
  })

  it("rolls back via the transaction: audit failure fails the run (user insert and audit share one tx)", async () => {
    create.mockResolvedValue({ id: 1, email: "new.admin@church.test", role: "ADMIN" })
    auditCreate.mockRejectedValueOnce(new Error("audit down"))
    await import("../../../scripts/create-admin-user")
    await flush()
    expect(process.exitCode).toBe(1)
    expect(disconnect).toHaveBeenCalled()
  })

  it("refuses a password that fails the app policy and creates nothing (AUD-1-10)", async () => {
    process.env.USER_PASSWORD = "Short1!"
    await import("../../../scripts/create-admin-user")
    await flush()
    expect(process.exitCode).toBe(1)
    expect(create).not.toHaveBeenCalled()
  })
})
