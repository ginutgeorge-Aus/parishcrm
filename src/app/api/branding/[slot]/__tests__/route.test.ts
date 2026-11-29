/** @jest-environment node */
import { GET } from "../route"
import { getBrandingAsset, getBrandingEtag } from "@/lib/branding"
import { rateLimit } from "@/lib/rateLimit"

jest.mock("@/lib/branding", () => ({
  getBrandingAsset: jest.fn(),
  getBrandingEtag: jest.fn(),
  lookupImageSlot: (p: string) => (p === "logo" ? "LOGO" : undefined),
}))
jest.mock("@/lib/rateLimit", () => ({ rateLimit: jest.fn(() => true) }))
jest.mock("@/lib/clientIp", () => ({ rateKeyFromRequest: () => "ip" }))

const params = (slot: string) => ({ params: Promise.resolve({ slot }) })

beforeEach(() => {
  jest.clearAllMocks()
  ;(rateLimit as jest.Mock).mockReturnValue(true)
  ;(getBrandingAsset as jest.Mock).mockResolvedValue({
    bytes: Buffer.from("x"),
    mimeType: "image/png",
    etag: '"LOGO-1"',
    fromDb: true,
  })
})

it("404s an unknown slot", async () => {
  const res = await GET(new Request("http://x/api/branding/nope"), params("nope"))
  expect(res.status).toBe(404)
})

it("304s on an ETag match without loading the bytes", async () => {
  ;(getBrandingEtag as jest.Mock).mockResolvedValue('"LOGO-1"')
  const res = await GET(new Request("http://x", { headers: { "if-none-match": '"LOGO-1"' } }), params("logo"))
  expect(res.status).toBe(304)
  expect(getBrandingAsset).not.toHaveBeenCalled()
})

it("serves the bytes on an ETag miss", async () => {
  ;(getBrandingEtag as jest.Mock).mockResolvedValue('"LOGO-2"')
  const res = await GET(new Request("http://x", { headers: { "if-none-match": '"LOGO-1"' } }), params("logo"))
  expect(res.status).toBe(200)
})

it("429s when rate-limited", async () => {
  ;(rateLimit as jest.Mock).mockReturnValue(false)
  const res = await GET(new Request("http://x"), params("logo"))
  expect(res.status).toBe(429)
})
