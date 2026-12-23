/** @jest-environment node */
import { parseEventForm, eventData } from "@/lib/actions/eventForm"

function form(fields: Record<string, string>): FormData {
  const fd = new FormData()
  for (const [k, v] of Object.entries(fields)) fd.set(k, v)
  return fd
}

const base = { title: "Camp", category: "youth", date: "2026-08-01T10:00", location: "Hall", kind: "one_off" }

function persisted(extra: Record<string, string>) {
  const r = parseEventForm(form({ ...base, ...extra }))
  if ("error" in r) throw new Error(r.error)
  return eventData(r.parsed, [])
}

describe("event bankAccountName", () => {
  it("persists a trimmed name", () => {
    expect(persisted({ bankAccountName: "  St Mark Youth  " }).bankAccountName).toBe("St Mark Youth")
  })

  it.each([["blank", ""], ["whitespace only", "   "]])("stores null for %s", (_n, v) => {
    expect(persisted({ bankAccountName: v }).bankAccountName).toBeNull()
  })

  it("stores null when the field is absent", () => {
    expect(persisted({}).bankAccountName).toBeNull()
  })

  it("rejects a name over 60 characters", () => {
    const r = parseEventForm(form({ ...base, bankAccountName: "x".repeat(61) }))
    expect(r).toEqual({ error: expect.stringContaining("60 characters") })
  })
})
