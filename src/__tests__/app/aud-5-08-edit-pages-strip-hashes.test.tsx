/** @jest-environment node */

// AUD-5-08: the person/family edit pages must not pass blind-index hashes to the client form.

jest.mock("@/lib/featureFlags", () => ({ isFeatureOn: jest.fn().mockResolvedValue(true) }))
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: { family: { findUnique: jest.fn() }, person: { findUnique: jest.fn() } },
}))
jest.mock("@/lib/crypto", () => ({ safeDecrypt: jest.fn((v: string) => v.replace(/^enc:/, "")) }))
jest.mock("@/lib/actions/family", () => ({ updateFamily: jest.fn() }))
jest.mock("@/lib/actions/person", () => ({ updatePerson: jest.fn() }))
jest.mock("next/navigation", () => ({
  notFound: jest.fn(() => { throw new Error("NOT_FOUND") }),
  redirect: jest.fn(() => { throw new Error("REDIRECT") }),
}))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import EditFamilyPage from "@/app/(dashboard)/families/[id]/edit/page"
import EditPersonPage from "@/app/(dashboard)/people/[id]/edit/page"
import { findComponent } from "@/test-utils/reactTree"

const props = { params: Promise.resolve({ id: "5" }) }

beforeEach(() => {
  jest.clearAllMocks()
  ;(auth as jest.Mock).mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
})

it("family edit page omits suburbHash but still decrypts the suburb", async () => {
  ;(prisma.family.findUnique as jest.Mock).mockResolvedValue({
    id: 5, name: "Smith", archivedAt: null, address: null, suburb: "enc:Richmond", suburbHash: "secret-hash",
    state: null, postcode: null, homePhone: null, notes: null, monthlyDues: null,
  })
  const ui = await EditFamilyPage(props)
  const family = findComponent(ui, "FamilyForm")?.props.family as Record<string, unknown>
  expect(family).not.toHaveProperty("suburbHash")
  expect(family.suburb).toBe("Richmond")
})

it("person edit page omits emailHash and mobileHash", async () => {
  ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({
    id: 5, familyId: 2, firstName: "A", lastName: "B", title: null, middleName: null, suffix: null, archivedAt: null,
    email: "enc:a@b.c", emailHash: "eh", mobile: "enc:0400", mobileHash: "mh",
    dateOfBirth: null, workPhone: null, homePhone: null, notes: null,
    pastoralNotes: null, emergencyContactName: null, emergencyContactPhone: null,
  })
  const ui = await EditPersonPage(props)
  const person = findComponent(ui, "PersonForm")?.props.person as Record<string, unknown>
  expect(person).not.toHaveProperty("emailHash")
  expect(person).not.toHaveProperty("mobileHash")
  expect(person.email).toBe("a@b.c")
})
