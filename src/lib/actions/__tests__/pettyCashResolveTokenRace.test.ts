/** @jest-environment node */
jest.mock("next/navigation", () => ({ redirect: jest.fn() }))
jest.mock("@/lib/auditGuard", () => ({
  AUDIT_FAILED_ERROR: "audit failed",
  AuditWriteError: class AuditWriteError extends Error {},
  auditWriteFailedResult: jest.fn(() => ({ error: "audit failed" })),
}))
jest.mock("../pettyCashEntry", () => ({
  SessionClosedError: class SessionClosedError extends Error {},
  SUBMISSION_TOKEN_REUSED_ERROR: "token-reused",
  revalidatePettyCashPaths: jest.fn(),
}))

import { resolveTokenRace } from "../pettyCashWriteErrors"

const reused = { error: "reused" }

describe("resolveTokenRace", () => {
  it("ignores errors that are not token races", async () => {
    const lookup = jest.fn()
    expect(await resolveTokenRace(new Error("boom"), "t", lookup, jest.fn(), reused)).toBeUndefined()
    expect(lookup).not.toHaveBeenCalled()
  })

  it("ignores a race when the form sent no token", async () => {
    const lookup = jest.fn()
    expect(await resolveTokenRace({ code: "P2002" }, undefined, lookup, jest.fn(), reused)).toBeUndefined()
    expect(lookup).not.toHaveBeenCalled()
  })

  it("finishes on a replay after P2002", async () => {
    const finish = jest.fn().mockResolvedValue("done")
    const res = await resolveTokenRace({ code: "P2002" }, "t", async () => ({ state: "replay" as const }), finish, reused)
    expect(finish).toHaveBeenCalled()
    expect(res).toEqual({ result: "done" })
  })

  it("returns the reuse error when the token belongs to another entry", async () => {
    const res = await resolveTokenRace({ code: "P2002" }, "t", async () => ({ state: "reused" as const }), jest.fn(), reused)
    expect(res).toEqual({ result: reused })
  })

  it("returns undefined for an unused token after P2002 without re-reading", async () => {
    const lookup = jest.fn().mockResolvedValue({ state: "unused" })
    expect(await resolveTokenRace({ code: "P2002" }, "t", lookup, jest.fn(), reused)).toBeUndefined()
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it("falls through (undefined) when the lookup throws, keeping the original error for the caller", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    const lookup = jest.fn().mockRejectedValue(new Error("db down"))
    expect(await resolveTokenRace({ code: "P2002" }, "t", lookup, jest.fn(), reused)).toBeUndefined()
    spy.mockRestore()
  })

  it("returns undefined for P2034 when the token is still unused after the re-read", async () => {
    const lookup = jest.fn().mockResolvedValue({ state: "unused" })
    expect(await resolveTokenRace({ code: "P2034" }, "t", lookup, jest.fn(), reused)).toBeUndefined()
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it("returns the reuse error for P2034 without re-reading", async () => {
    const lookup = jest.fn().mockResolvedValue({ state: "reused" })
    expect(await resolveTokenRace({ code: "P2034" }, "t", lookup, jest.fn(), reused)).toEqual({ result: reused })
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it("re-reads once after P2034 when the winner had not yet committed", async () => {
    const lookup = jest.fn().mockResolvedValueOnce({ state: "unused" }).mockResolvedValueOnce({ state: "replay" })
    const finish = jest.fn().mockResolvedValue("done")
    expect(await resolveTokenRace({ code: "P2034" }, "t", lookup, finish, reused)).toEqual({ result: "done" })
    expect(lookup).toHaveBeenCalledTimes(2)
  })
})
