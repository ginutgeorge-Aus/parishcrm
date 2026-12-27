/** @jest-environment node */
jest.mock("@/lib/rateLimit", () => jest.requireActual("@/test-utils/memoryRateLimit"))

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/github", () => ({ createIssue: jest.fn(), getIssue: jest.fn() }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn().mockResolvedValue(undefined), logAuditTx: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/prisma", () => ({
  prisma: (() => {
    const m = { report: { create: jest.fn(), findMany: jest.fn(), update: jest.fn() }, $transaction: jest.fn() }
    m.$transaction.mockImplementation((fn: (tx: typeof m) => unknown) => fn(m))
    return m
  })(),
}))

import { submitFeedback, syncMyReports } from "@/lib/actions/feedback"
import { auth } from "@/auth"
import { createIssue, getIssue } from "@/lib/github"
import { logAuditTx } from "@/lib/audit"
import { prisma } from "@/lib/prisma"

const mockAuth = auth as jest.Mock
const mockCreateIssue = createIssue as jest.Mock
const mockGetIssue = getIssue as jest.Mock
const mockLogAudit = logAuditTx as jest.Mock
const mockReportCreate = prisma.report.create as jest.Mock
const mockReportFindMany = prisma.report.findMany as jest.Mock
const mockReportUpdate = prisma.report.update as jest.Mock

const bugInput = {
  type: "BUG" as const,
  whatDoing: "Adding a new family",
  whatExpected: "The family to be saved",
  whatHappened: "Got a red error saying something went wrong",
  pageUrl: "/families",
  client: { userAgent: "Chrome/126.0", language: "en-AU", viewport: "1280×720" },
}

function session(over: Record<string, unknown> = {}) {
  return { user: { id: "7", role: "VIEWER", name: "Sam", ...over } }
}

describe("submitFeedback", () => {
  // Distinct session ids per test — the module-level rate-limit map persists across tests.
  beforeEach(() => {
    jest.clearAllMocks()
    mockCreateIssue.mockResolvedValue({ number: 99 })
    mockReportCreate.mockResolvedValue({})
  })

  it("rejects an unauthenticated request", async () => {
    mockAuth.mockResolvedValue(null)
    const result = await submitFeedback(bugInput)
    expect(result).toEqual({ error: "Unauthorized" })
    expect(mockCreateIssue).not.toHaveBeenCalled()
    expect(mockReportCreate).not.toHaveBeenCalled()
  })

  it.each(["whatDoing", "whatExpected", "whatHappened"] as const)(
    "rejects an empty bug %s",
    async (field) => {
      mockAuth.mockResolvedValue(session({ id: "10" }))
      const result = await submitFeedback({ ...bugInput, [field]: "  " })
      expect(result).toHaveProperty("error")
      expect(mockCreateIssue).not.toHaveBeenCalled()
    }
  )

  it("files a BUG with a derived title, guided body, bug label, and mirror row", async () => {
    mockAuth.mockResolvedValue(session({ id: "12" }))
    const result = await submitFeedback(bugInput)
    expect(result).toEqual({ success: "Reported as issue #99" })

    const call = mockCreateIssue.mock.calls[0][0]
    expect(call.labels).toEqual(["bug"])
    expect(call.title).toBe("Bug: Got a red error saying something went wrong")
    expect(call.body).toContain("**What they were doing:** Adding a new family")
    expect(call.body).toContain("**What happened:** Got a red error saying something went wrong")
    expect(call.body).toContain("Chrome/126.0")

    expect(mockReportCreate).toHaveBeenCalledWith({
      data: {
        userId: 12,
        type: "BUG",
        title: "Bug: Got a red error saying something went wrong",
        summary: "Got a red error saying something went wrong",
        issueNumber: 99,
        pageUrl: "/families",
      },
    })
    expect(mockLogAudit).toHaveBeenCalledWith(prisma, 12, "FEEDBACK_SUBMITTED", "Report", 99, {
      type: "BUG",
      pageUrl: "/families",
    })
  })

  it("files a FEATURE with an enhancement label and request body", async () => {
    mockAuth.mockResolvedValue(session({ id: "30" }))
    const result = await submitFeedback({
      type: "FEATURE",
      what: "Add a dark mode",
      why: "Easier on the eyes at night",
      pageUrl: "/",
    })
    expect(result).toHaveProperty("success")
    const call = mockCreateIssue.mock.calls[0][0]
    expect(call.labels).toEqual(["enhancement"])
    expect(call.title).toBe("Feature: Add a dark mode")
    expect(call.body).toContain("**Request:** Add a dark mode")
    expect(call.body).toContain("**Why it helps:** Easier on the eyes at night")
    expect(mockReportCreate.mock.calls[0][0].data.type).toBe("FEATURE")
    expect(mockReportCreate.mock.calls[0][0].data.summary).toBe("Add a dark mode")
  })

  it("files a SUGGESTION with a suggestion label; why is optional", async () => {
    mockAuth.mockResolvedValue(session({ id: "31" }))
    const result = await submitFeedback({ type: "SUGGESTION", what: "Rename the menu" })
    expect(result).toHaveProperty("success")
    const call = mockCreateIssue.mock.calls[0][0]
    expect(call.labels).toEqual(["suggestion"])
    expect(call.title).toBe("Suggestion: Rename the menu")
    expect(call.body).toContain("**Request:** Rename the menu")
    expect(call.body).not.toContain("**Why it helps:**")
  })

  it("rejects an empty idea request", async () => {
    mockAuth.mockResolvedValue(session({ id: "32" }))
    const result = await submitFeedback({ type: "FEATURE", what: "   " })
    expect(result).toHaveProperty("error")
    expect(mockCreateIssue).not.toHaveBeenCalled()
  })

  it("AUD-5-54: sends only `user #<id>` to GitHub: no name, email or role", async () => {
    mockAuth.mockResolvedValue(session({ id: "22", name: "Sam Secret", email: "sam@example.org", role: "TREASURER" }))
    await submitFeedback(bugInput)
    const { title, body } = mockCreateIssue.mock.calls[0][0] as { title: string; body: string }
    expect(body).toContain("- Reporter: user #22\n")
    for (const leaked of ["Sam", "Secret", "sam@example.org", "TREASURER", "@"]) {
      expect(body).not.toContain(leaked)
      expect(title).not.toContain(leaked)
    }
  })

  it("rejects a pageUrl that is not an app-relative path", async () => {
    mockAuth.mockResolvedValue(session({ id: "20" }))
    const result = await submitFeedback({ ...bugInput, pageUrl: "![x](http://evil)" })
    expect(result).toEqual({ error: "Invalid page URL" })
    expect(mockCreateIssue).not.toHaveBeenCalled()
  })

  it("returns a generic error and writes no mirror row when createIssue throws", async () => {
    mockAuth.mockResolvedValue(session({ id: "13" }))
    mockCreateIssue.mockRejectedValue(new Error("GitHub issue creation failed: 401"))
    const result = await submitFeedback(bugInput)
    expect(result).toEqual({ error: "Could not file report. Try again later." })
    expect(mockReportCreate).not.toHaveBeenCalled()
    expect(mockLogAudit).not.toHaveBeenCalled()
  })

  it("returns the audit error when the in-transaction audit write fails (issue already filed)", async () => {
    mockAuth.mockResolvedValue(session({ id: "14" }))
    mockLogAudit.mockRejectedValueOnce(new Error("db down"))
    expect(await submitFeedback(bugInput)).toEqual({
      error: "Issue #99 was filed, but the report could not be recorded here. Please don't submit it again; contact an administrator.",
    })
  })

  it("rate-limits after 5 submits in the window for one user", async () => {
    mockAuth.mockResolvedValue(session({ id: "99" }))
    for (let i = 0; i < 5; i++) {
      expect(await submitFeedback(bugInput)).toHaveProperty("success")
    }
    expect(await submitFeedback(bugInput)).toEqual({ error: "Too many reports. Try again later." })
  })

  // a session that passed the `!session?.user` guard but carries a
  // malformed/missing id used to silently write NaN into the rate-limit key
  // and the Report row. actorId() now throws instead of parsing to NaN.
  it("throws instead of silently writing a NaN userId when the session id is malformed", async () => {
    mockAuth.mockResolvedValue(session({ id: "not-a-number" }))
    await expect(submitFeedback(bugInput)).rejects.toThrow(
      "Authenticated session is missing a valid user id"
    )
    expect(mockReportCreate).not.toHaveBeenCalled()
  })
})

describe("syncMyReports", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAuth.mockResolvedValue(session({ id: "7" }))
    mockReportUpdate.mockResolvedValue({})
  })

  it("does nothing when unauthenticated", async () => {
    mockAuth.mockResolvedValue(null)
    await syncMyReports()
    expect(mockReportFindMany).not.toHaveBeenCalled()
  })

  it("updates a closed-as-completed open report to RESOLVED", async () => {
    mockReportFindMany.mockResolvedValue([{ id: 1, issueNumber: 50, status: "OPEN", syncedAt: null }])
    mockGetIssue.mockResolvedValue({ state: "closed", stateReason: "completed" })

    await syncMyReports()

    expect(mockReportUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 1 }, data: expect.objectContaining({ status: "RESOLVED" }) })
    )
  })

  it("updates a closed-as-not-planned open report to DECLINED", async () => {
    mockReportFindMany.mockResolvedValue([{ id: 2, issueNumber: 51, status: "OPEN", syncedAt: null }])
    mockGetIssue.mockResolvedValue({ state: "closed", stateReason: "not_planned" })

    await syncMyReports()

    expect(mockReportUpdate.mock.calls[0][0].data.status).toBe("DECLINED")
  })

  it("leaves a still-open issue unchanged but stamps syncedAt", async () => {
    mockReportFindMany.mockResolvedValue([{ id: 3, issueNumber: 52, status: "OPEN", syncedAt: null }])
    mockGetIssue.mockResolvedValue({ state: "open", stateReason: null })

    await syncMyReports()

    expect(mockReportUpdate.mock.calls[0][0].data.status).toBe("OPEN")
  })

  it("swallows a GitHub error and does not update that row", async () => {
    mockReportFindMany.mockResolvedValue([{ id: 4, issueNumber: 53, status: "OPEN", syncedAt: null }])
    mockGetIssue.mockRejectedValue(new Error("GitHub issue fetch failed: 404"))

    await expect(syncMyReports()).resolves.toBeUndefined()
    expect(mockReportUpdate).not.toHaveBeenCalled()
  })

  it("queries only the session user's newest listed reports", async () => {
    mockReportFindMany.mockResolvedValue([])
    await syncMyReports()
    expect(mockReportFindMany.mock.calls[0][0]).toMatchObject({
      where: { userId: 7 },
      orderBy: { createdAt: "desc" },
      take: 50,
    })
    expect(mockGetIssue).not.toHaveBeenCalled()
  })

  it("polls only OPEN, stale rows, never-synced and oldest-synced first", async () => {
    const now = Date.now()
    mockReportFindMany.mockResolvedValue([
      { id: 1, issueNumber: 61, status: "OPEN", syncedAt: new Date(now - 120_000) },
      { id: 2, issueNumber: 62, status: "RESOLVED", syncedAt: null },
      { id: 3, issueNumber: 63, status: "OPEN", syncedAt: new Date(now - 1_000) },
      { id: 4, issueNumber: 64, status: "OPEN", syncedAt: null },
      { id: 5, issueNumber: 65, status: "OPEN", syncedAt: new Date(now - 600_000) },
    ])
    mockGetIssue.mockResolvedValue({ state: "open", stateReason: null })

    await syncMyReports()

    expect(mockGetIssue.mock.calls.map((c) => c[0])).toEqual([64, 65, 61])
  })

  it("polls up to 5 issues at once instead of one after another", async () => {
    mockReportFindMany.mockResolvedValue(
      Array.from({ length: 12 }, (_, i) => ({ id: i + 1, issueNumber: 100 + i, status: "OPEN", syncedAt: null })),
    )
    let inFlight = 0
    let peak = 0
    mockGetIssue.mockImplementation(async () => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise((r) => setTimeout(r, 5))
      inFlight--
      return { state: "open", stateReason: null }
    })

    await syncMyReports()

    expect(mockGetIssue).toHaveBeenCalledTimes(12)
    expect(mockReportUpdate).toHaveBeenCalledTimes(12)
    expect(peak).toBe(5)
  })

  it("shares the 5-call cap across overlapping loads and never re-polls a queued row", async () => {
    jest.useFakeTimers()
    try {
      const rows = (base: number) =>
        Array.from({ length: 8 }, (_, i) => ({ id: base + i, issueNumber: base + i, status: "OPEN", syncedAt: null }))
      let inFlight = 0
      let peak = 0
      mockGetIssue.mockImplementation(async () => {
        inFlight++
        peak = Math.max(peak, inFlight)
        await new Promise((r) => setTimeout(r, 4_000)) // outlives the page budget
        inFlight--
        return { state: "open", stateReason: null }
      })
      mockReportFindMany.mockResolvedValueOnce(rows(200))
      const first = syncMyReports()
      await jest.advanceTimersByTimeAsync(3_000)
      await first // returned on budget: 5 polls in flight, 3 queued
      mockReportFindMany.mockResolvedValueOnce([...rows(200), ...rows(300)]) // another user's/tab's load
      const second = syncMyReports()
      await jest.advanceTimersByTimeAsync(20_000)
      await second
      expect(peak).toBe(5)
      expect(mockGetIssue).toHaveBeenCalledTimes(16) // rows 200-207 once each, never re-polled
    } finally {
      jest.useRealTimers()
    }
  })

  it("returns after the time budget even if GitHub hangs, so the page still renders", async () => {
    jest.useFakeTimers()
    try {
      mockReportFindMany.mockResolvedValue([{ id: 70, issueNumber: 70, status: "OPEN", syncedAt: null }])
      let hang: (e: Error) => void = () => {}
      mockGetIssue.mockReturnValue(new Promise((_, reject) => { hang = reject })) // hangs past the budget
      let done = false
      const p = syncMyReports().then(() => { done = true })
      await jest.advanceTimersByTimeAsync(2_999)
      expect(done).toBe(false)
      await jest.advanceTimersByTimeAsync(1)
      await p
      expect(done).toBe(true)
      expect(mockReportUpdate).not.toHaveBeenCalled()
      // Settle the hung poll so row 70 and its process-wide sync slot don't leak into later tests.
      hang(new Error("timeout"))
      await jest.advanceTimersByTimeAsync(0)
    } finally {
      jest.useRealTimers()
    }
  })

  it("does not re-poll a row whose poll from an earlier load is still in flight", async () => {
    jest.useFakeTimers()
    try {
      mockReportFindMany.mockResolvedValue([{ id: 9, issueNumber: 90, status: "OPEN", syncedAt: null }])
      let release: (v: unknown) => void = () => {}
      mockGetIssue.mockReturnValueOnce(new Promise((r) => { release = r }))
      const first = syncMyReports()
      await jest.advanceTimersByTimeAsync(3_000)
      await first // returned on budget; poll still in flight
      await syncMyReports() // overlapping load
      expect(mockGetIssue).toHaveBeenCalledTimes(1)
      release({ state: "open", stateReason: null })
      await jest.advanceTimersByTimeAsync(0)
      expect(mockReportUpdate).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })

  it("retries a row on the next load after its poll fails", async () => {
    mockReportFindMany.mockResolvedValue([{ id: 9, issueNumber: 90, status: "OPEN", syncedAt: null }])
    mockGetIssue
      .mockRejectedValueOnce(new Error("GitHub failure"))
      .mockResolvedValueOnce({ state: "open", stateReason: null })
    await syncMyReports()
    expect(mockReportUpdate).not.toHaveBeenCalled()
    await syncMyReports() // failed poll released its sync slot
    expect(mockGetIssue).toHaveBeenCalledTimes(2)
    expect(mockReportUpdate).toHaveBeenCalledTimes(1)
  })

  it("throws instead of silently querying with a NaN userId when the session id is malformed", async () => {
    mockAuth.mockResolvedValue(session({ id: "" }))
    await expect(syncMyReports()).rejects.toThrow("Authenticated session is missing a valid user id")
    expect(mockReportFindMany).not.toHaveBeenCalled()
  })
})
