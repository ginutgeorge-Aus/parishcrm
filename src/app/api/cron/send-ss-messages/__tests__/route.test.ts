/** @jest-environment node */
jest.mock("@/lib/sundaySchoolMessageDeliver", () => ({ runSsMessageSweep: jest.fn() }))
import { POST } from "../route"
import { runSsMessageSweep } from "@/lib/sundaySchoolMessageDeliver"

/** Builds a POST request with an optional Authorization header. */
function req(auth?: string) {
  return new Request("http://x/api/cron/send-ss-messages", { method: "POST", headers: auth ? { authorization: auth } : {} })
}

describe("POST /api/cron/send-ss-messages", () => {
  const OLD = { ...process.env }
  afterEach(() => { process.env = { ...OLD }; jest.clearAllMocks() })

  it("503 when CRON_SECRET unset", async () => {
    delete process.env.CRON_SECRET
    expect((await POST(req("Bearer x"))).status).toBe(503)
    expect(runSsMessageSweep).not.toHaveBeenCalled()
  })
  it("401 with no or a bad bearer", async () => {
    process.env.CRON_SECRET = "s"
    expect((await POST(req())).status).toBe(401)
    expect((await POST(req("Bearer nope"))).status).toBe(401)
    expect(runSsMessageSweep).not.toHaveBeenCalled()
  })
  it("200 + counts on a good bearer", async () => {
    process.env.CRON_SECRET = "s"
    ;(runSsMessageSweep as jest.Mock).mockResolvedValue({ sent: 2, failed: 0, unknown: 0, inFlight: 0, messages: 1, closed: 0 })
    const res = await POST(req("Bearer s"))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ sent: 2, messages: 1 })
    expect(runSsMessageSweep).toHaveBeenCalledWith(expect.any(Date))
  })
  it("500 with a tagged log when the sweep throws", async () => {
    process.env.CRON_SECRET = "s"
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    ;(runSsMessageSweep as jest.Mock).mockRejectedValue(new Error("boom"))
    expect((await POST(req("Bearer s"))).status).toBe(500)
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("[send-ss-messages]"))
    spy.mockRestore()
  })
})
