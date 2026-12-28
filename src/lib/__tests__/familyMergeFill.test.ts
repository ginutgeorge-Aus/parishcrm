/** @jest-environment node */

import { encrypt, safeDecrypt } from "@/lib/crypto"
import { FAMILY_NOTES_MAX, planFamilyMergeFill } from "@/lib/familyMergeFill"

describe("planFamilyMergeFill", () => {
  it("reports a differing source status (the target keeps its own)", () => {
    const { patch, dropped } = planFamilyMergeFill({ status: "INACTIVE" }, { status: "ACTIVE" })
    expect(patch).toEqual({})
    expect(dropped).toEqual(["Status"])
  })

  it("does not report status when both match", () => {
    expect(planFamilyMergeFill({ status: "ACTIVE" }, { status: "ACTIVE" }).dropped).toEqual([])
  })

  it("returns an empty plan when the source has nothing", () => {
    expect(planFamilyMergeFill({}, { address: encrypt("1 Main St") })).toEqual({ patch: {}, dropped: [] })
  })

  it("#1253: carries no-greetings from the source so merged members are not emailed again", () => {
    expect(planFamilyMergeFill({ noGreetings: true }, { noGreetings: false }).patch).toEqual({ noGreetings: true })
    expect(planFamilyMergeFill({ noGreetings: true }, { noGreetings: true }).patch).toEqual({})
    expect(planFamilyMergeFill({ noGreetings: false }, { noGreetings: true }).patch).toEqual({})
  })

  it("fills blank encrypted fields with the source ciphertext and carries the suburb hash", () => {
    const address = encrypt("1 Main St")
    const suburb = encrypt("Richmond")
    const { patch, dropped } = planFamilyMergeFill(
      { address, suburb, suburbHash: "hash-1", state: encrypt("VIC") },
      {},
    )
    expect(patch).toEqual({ address, suburb, suburbHash: "hash-1", state: expect.any(String) })
    expect(safeDecrypt(patch.state as string)).toBe("VIC")
    expect(dropped).toEqual([])
  })

  it("nulls the suburb hash when the source suburb has none", () => {
    const { patch } = planFamilyMergeFill({ suburb: encrypt("Richmond") }, {})
    expect(patch.suburbHash).toBeNull()
  })

  it("does not report a difference when both sides decrypt to the same value", () => {
    const { patch, dropped } = planFamilyMergeFill({ address: encrypt("1 Main St") }, { address: encrypt("1 Main St") })
    expect(patch).toEqual({})
    expect(dropped).toEqual([])
  })

  it("reports differing encrypted fields as dropped", () => {
    const { patch, dropped } = planFamilyMergeFill(
      { address: encrypt("1 Main St"), postcode: encrypt("3121"), homePhone: encrypt("111") },
      { address: encrypt("2 Other St"), postcode: encrypt("3000"), homePhone: encrypt("111") },
    )
    expect(patch).toEqual({})
    expect(dropped).toEqual(["Address", "Postcode"])
  })

  it("handles plain date and dues fields: fill, same, and differ", () => {
    const d1 = new Date("2020-01-01T00:00:00Z")
    const d2 = new Date("2021-02-02T00:00:00Z")
    const fill = planFamilyMergeFill({ joinedDate: d1, monthlyDues: { toString: () => "10" } }, {})
    expect(fill.patch).toEqual({ joinedDate: d1, monthlyDues: expect.anything() })

    const same = planFamilyMergeFill(
      { joinedDate: d1, monthlyDues: { toString: () => "10" } },
      { joinedDate: new Date(d1), monthlyDues: { toString: () => "10" } },
    )
    expect(same).toEqual({ patch: {}, dropped: [] })

    const differ = planFamilyMergeFill(
      { joinedDate: d1, marriageDate: d1, monthlyDues: { toString: () => "10" } },
      { joinedDate: d2, marriageDate: null, monthlyDues: { toString: () => "20" } },
    )
    expect(differ.dropped).toEqual(["Joined date", "Monthly dues"])
    expect(differ.patch).toEqual({ marriageDate: d1 })
  })

  it("flags the source member number as dropped", () => {
    expect(planFamilyMergeFill({ memberNo: "M-7" }, {}).dropped).toEqual(["Member number"])
  })

  it("uses the source notes when the target has none", () => {
    const { patch } = planFamilyMergeFill({ notes: encrypt("source note") }, {})
    expect(safeDecrypt(patch.notes as string)).toBe("source note")
  })

  it("appends source notes after the target notes", () => {
    const { patch, dropped } = planFamilyMergeFill({ notes: encrypt("B") }, { notes: encrypt("A") })
    expect(safeDecrypt(patch.notes as string)).toBe("A\n\nB")
    expect(dropped).toEqual([])
  })

  it("does not rewrite notes when nothing would change", () => {
    const { patch } = planFamilyMergeFill({ notes: encrypt("x") }, {})
    expect(patch.notes).toBeDefined()
    const { patch: p2 } = planFamilyMergeFill({ notes: encrypt("") }, { notes: encrypt("A") })
    expect(p2.notes).toBeUndefined()
  })

  it("caps combined notes at the form limit and warns", () => {
    const { patch, dropped } = planFamilyMergeFill(
      { notes: encrypt("b".repeat(100)) },
      { notes: encrypt("a".repeat(FAMILY_NOTES_MAX - 10)) },
    )
    // The kept family's notes stay whole; only the source's tail is cut.
    const kept = "a".repeat(FAMILY_NOTES_MAX - 10)
    expect(safeDecrypt(patch.notes as string)).toBe(`${kept}\n\n${"b".repeat(8)}`)
    expect(dropped).toEqual([expect.stringContaining("Notes")])
  })

  it("never cuts the kept family's own notes when they already exceed the form limit", () => {
    const long = "a".repeat(FAMILY_NOTES_MAX + 100)
    const { patch, dropped } = planFamilyMergeFill({ notes: encrypt("src") }, { notes: encrypt(long) })
    expect(patch.notes).toBeUndefined()
    expect(dropped.some((d) => d.startsWith("Notes"))).toBe(true)
  })

  it("does not overwrite notes when either side cannot be decrypted", () => {
    const { patch, dropped } = planFamilyMergeFill({ notes: "enc:v1:bad:bad:bad", intakeNotes: encrypt("x") }, { notes: encrypt("kept"), intakeNotes: "enc:v1:bad:bad:bad" })
    expect(patch.notes).toBeUndefined()
    expect(patch.intakeNotes).toBeUndefined()
    expect(dropped).toEqual(expect.arrayContaining([expect.stringContaining("could not be read")]))
  })

  it("never cuts the staff-only intakeNotes on merge", () => {
    const { patch, dropped } = planFamilyMergeFill({ intakeNotes: encrypt("b".repeat(500)) }, { intakeNotes: encrypt("a".repeat(FAMILY_NOTES_MAX)) })
    expect(safeDecrypt(patch.intakeNotes as string)).toHaveLength(FAMILY_NOTES_MAX + 2 + 500)
    expect(dropped).toEqual([])
  })

  it("appends source intakeNotes to the target's staff-only column, never to notes (AUD-5-09)", () => {
    const { patch } = planFamilyMergeFill({ intakeNotes: encrypt("B") }, { intakeNotes: encrypt("A") })
    expect(safeDecrypt(patch.intakeNotes as string)).toBe("A\n\nB")
    expect(patch.notes).toBeUndefined()
  })
})
