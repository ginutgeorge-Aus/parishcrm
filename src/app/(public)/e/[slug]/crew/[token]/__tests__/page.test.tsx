import { renderToStaticMarkup } from "react-dom/server"

jest.mock("@/lib/prisma", () => ({ prisma: { event: { findFirst: jest.fn() } } }))
const notFound = jest.fn(() => { throw new Error("NEXT_NOT_FOUND") })
jest.mock("next/navigation", () => ({ notFound: () => notFound() }))
jest.mock("next/headers", () => ({ headers: jest.fn().mockResolvedValue(new Map()) }))
jest.mock("@/lib/clientIp", () => ({ rateKeyFromHeaders: () => "ip" }))
jest.mock("@/lib/rateLimit", () => ({ rateLimit: jest.fn() }))

import { prisma } from "@/lib/prisma"
import { rateLimit } from "@/lib/rateLimit"
import CrewPage from "@/app/(public)/e/[slug]/crew/[token]/page"

/** Valid-shape volunteer token (24 base64url chars). */
const TOK = "T".repeat(24)

const event = {
  title: "Picnic",
  date: null,
  endDate: null,
  slug: "picnic",
  ticketTypes: [{ name: "Adult", capacity: 10, registrationItems: [{ quantity: 8 }] }],
  registrations: [
    { firstName: "Ann", lastName: "Bell", paymentStatus: "PAID", totalAmount: "50",
      items: [{ quantity: 2, ticketType: { name: "Adult" } }] },
  ],
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(rateLimit as jest.Mock).mockReturnValue(true)
})

it("rate limited → 404 without a DB lookup (#3312)", async () => {
  ;(rateLimit as jest.Mock).mockReturnValue(false)
  await expect(
    CrewPage({ params: Promise.resolve({ slug: "picnic", token: "tok" }) }),
  ).rejects.toThrow("NEXT_NOT_FOUND")
  expect(prisma.event.findFirst).not.toHaveBeenCalled()
  expect(rateLimit).toHaveBeenCalledWith("crew-page:ip", 20, 60_000)
})

it("renders the view for a valid token+slug", async () => {
  ;(prisma.event.findFirst as jest.Mock).mockResolvedValue(event)
  const ui = await CrewPage({ params: Promise.resolve({ slug: "picnic", token: TOK }) })
  const html = renderToStaticMarkup(ui)
  expect(html).toContain("Picnic")
  expect(html).toContain("Ann Bell")
  expect(html).toContain("Paid")
})

it("404s when the token matches no event", async () => {
  ;(prisma.event.findFirst as jest.Mock).mockResolvedValue(null)
  await expect(
    CrewPage({ params: Promise.resolve({ slug: "picnic", token: "B".repeat(24) }) }),
  ).rejects.toThrow("NEXT_NOT_FOUND")
  expect(notFound).toHaveBeenCalled()
})

it("404s when the slug does not match the token's event", async () => {
  ;(prisma.event.findFirst as jest.Mock).mockResolvedValue(event)
  await expect(
    CrewPage({ params: Promise.resolve({ slug: "wrong-slug", token: TOK }) }),
  ).rejects.toThrow("NEXT_NOT_FOUND")
})

it("looks up by digest of the URL token; a 64-hex digest is not a valid token shape and 404s unqueried", async () => {
  const { hashToken } = await import("@/lib/tokenHash")
  ;(prisma.event.findFirst as jest.Mock).mockResolvedValue(event)
  await CrewPage({ params: Promise.resolve({ slug: "picnic", token: TOK }) })
  expect((prisma.event.findFirst as jest.Mock).mock.calls[0][0].where).toEqual({ volunteerToken: hashToken(TOK) })
  const digest = hashToken(TOK)
  await expect(CrewPage({ params: Promise.resolve({ slug: "picnic", token: digest }) })).rejects.toThrow("NEXT_NOT_FOUND")
  expect(prisma.event.findFirst).toHaveBeenCalledTimes(1)
})

describe("expiry (AUD-4-14)", () => {
  const DAY = 24 * 60 * 60 * 1000
  it("404s once a one-off event's end plus grace has passed", async () => {
    ;(prisma.event.findFirst as jest.Mock).mockResolvedValue({ ...event, date: new Date(Date.now() - 5 * DAY), endDate: null })
    await expect(CrewPage({ params: Promise.resolve({ slug: "picnic", token: TOK }) })).rejects.toThrow("NEXT_NOT_FOUND")
  })
  it("uses endDate over date", async () => {
    ;(prisma.event.findFirst as jest.Mock).mockResolvedValue({ ...event, date: new Date(Date.now() - 5 * DAY), endDate: new Date(Date.now() + DAY) })
    expect(renderToStaticMarkup(await CrewPage({ params: Promise.resolve({ slug: "picnic", token: TOK }) }))).toContain("Picnic")
  })
  it("still renders on the event day", async () => {
    ;(prisma.event.findFirst as jest.Mock).mockResolvedValue({ ...event, date: new Date(Date.now() - 2 * 60 * 60 * 1000) })
    expect(renderToStaticMarkup(await CrewPage({ params: Promise.resolve({ slug: "picnic", token: TOK }) }))).toContain("Picnic")
  })
  it("404s for an empty or malformed token without querying", async () => {
    for (const token of ["", "tok", "T".repeat(23), "T".repeat(25), "../x"]) {
      await expect(CrewPage({ params: Promise.resolve({ slug: "picnic", token }) })).rejects.toThrow("NEXT_NOT_FOUND")
    }
    expect(prisma.event.findFirst).not.toHaveBeenCalled()
  })
})
