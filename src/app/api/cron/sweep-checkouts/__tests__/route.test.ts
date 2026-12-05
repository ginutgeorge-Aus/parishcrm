/** @jest-environment node */
// StMarkCRM#3331 PR 3 (iii): sweep-checkouts cron auth. The sweep itself is
// mocked; only the bearer gate and fail-closed secret handling are under test.
const mockSweep = jest.fn()
jest.mock("@/lib/checkoutSweep", () => ({ sweepExpiredCheckouts: (...a: unknown[]) => mockSweep(...a) }))

import { NextRequest } from "next/server"
import { POST } from "../route"

/**
 * Builds a cron POST request.
 * @param authorization optional Authorization header value
 */
function req(authorization?: string): NextRequest {
  return new NextRequest("http://localhost/api/cron/sweep-checkouts", {
    method: "POST",
    headers: authorization ? { authorization } : {},
  })
}

const OLD_SECRET = process.env.CRON_SECRET
beforeEach(() => {
  jest.clearAllMocks()
  process.env.CRON_SECRET = "cron-secret"
  mockSweep.mockResolvedValue({ expired: 2, scrubbed: 1 })
  jest.spyOn(console, "error").mockImplementation(() => {})
})
afterAll(() => {
  if (OLD_SECRET === undefined) delete process.env.CRON_SECRET
  else process.env.CRON_SECRET = OLD_SECRET
})

it("returns 401 without a bearer and does not sweep", async () => {
  expect((await POST(req())).status).toBe(401)
  expect(mockSweep).not.toHaveBeenCalled()
})

it("returns 401 with a wrong bearer", async () => {
  expect((await POST(req("Bearer nope"))).status).toBe(401)
  expect(mockSweep).not.toHaveBeenCalled()
})

it("returns 503 when CRON_SECRET is unset (fails closed, even with a bearer)", async () => {
  delete process.env.CRON_SECRET
  expect((await POST(req("Bearer "))).status).toBe(503)
  expect(mockSweep).not.toHaveBeenCalled()
})

it("returns 200 with the sweep counts for the right bearer", async () => {
  const res = await POST(req("Bearer cron-secret"))
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ expired: 2, scrubbed: 1 })
  expect(mockSweep).toHaveBeenCalledTimes(1)
})
