/** @jest-environment node */
import { GET } from "@/app/api/health/route"
import { bearerOk } from "@/lib/cronAuth"

jest.mock("@/lib/prisma", () => ({ prisma: { $queryRaw: jest.fn().mockResolvedValue([1]) } }))
jest.mock("@/lib/jobStatus", () => ({ schedulerHealth: jest.fn().mockResolvedValue("ok") }))

const PLAIN = { status: "ok", scheduler: "ok" }
const req = (qs: string, auth?: string) =>
  new Request(`http://x/api/health${qs}`, { headers: auth ? { authorization: auth } : {} })

beforeEach(() => {
  process.env.CRON_SECRET = "s".repeat(32)
  process.env.NEXT_PUBLIC_APP_VERSION = "v9.9.9"
  process.env.NEXT_PUBLIC_GIT_SHA = "abc1234"
})

describe("GET /api/health", () => {
  it("unauthenticated plain probe unchanged", async () => {
    const res = await GET(req(""))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(PLAIN)
  })
  it("no-arg call unchanged", async () => {
    expect(await (await GET()).json()).toEqual(PLAIN)
  })
  it("detail=1 without bearer is plain", async () => {
    expect(await (await GET(req("?detail=1"))).json()).toEqual(PLAIN)
  })
  it("detail=1 with bad bearer is plain", async () => {
    const res = await GET(req("?detail=1", "Bearer wrong"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(PLAIN)
  })
  it("good bearer without detail is plain", async () => {
    expect(await (await GET(req("", `Bearer ${"s".repeat(32)}`))).json()).toEqual(PLAIN)
  })
  it("unset CRON_SECRET never grants detail", async () => {
    delete process.env.CRON_SECRET
    expect(await (await GET(req("?detail=1", "Bearer x"))).json()).toEqual(PLAIN)
  })
  it("bearerOk rejects an empty secret even with an empty token", () => {
    expect(bearerOk("Bearer ", "")).toBe(false)
    expect(bearerOk("Bearer x", "")).toBe(false)
  })
  it("detail=1 with good bearer returns version + commit", async () => {
    const res = await GET(req("?detail=1", `Bearer ${"s".repeat(32)}`))
    expect(await res.json()).toEqual({ ...PLAIN, version: "v9.9.9", commit: "abc1234" })
  })
})
