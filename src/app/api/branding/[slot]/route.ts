import { NextResponse } from "next/server"
import { getBrandingAsset, getBrandingEtag, lookupImageSlot } from "@/lib/branding"
import { rateLimit } from "@/lib/rateLimit"
import { rateKeyFromRequest } from "@/lib/clientIp"

export const dynamic = "force-dynamic"

export async function GET(req: Request, { params }: { params: Promise<{ slot: string }> }) {
  const { slot: param } = await params
  const slot = lookupImageSlot(param)
  if (!slot) return new NextResponse("Not found", { status: 404 })

  // Revalidation only needs updatedAt; skip loading the bytes on an ETag hit.
  const ifNoneMatch = req.headers.get("if-none-match")
  if (ifNoneMatch) {
    const cachedEtag = await getBrandingEtag(slot)
    if (ifNoneMatch === cachedEtag) {
      return new NextResponse(null, { status: 304, headers: { ETag: cachedEtag } })
    }
  }
  // Byte loads are the expensive path. Generous cap: every page shows these
  // images and clients behind one NAT share a bucket.
  if (!await rateLimit(`branding:${rateKeyFromRequest(req)}`, 600, 60_000)) {
    return new NextResponse("Too many requests", { status: 429 })
  }
  const { bytes, mimeType, etag, fromDb } = await getBrandingAsset(slot)
  // Uploaded assets: short cache + revalidate (updatedAt changes the ETag on re-upload).
  // Placeholders: same headers — cheap to re-serve, keeps logic simple.
  return new NextResponse(new Uint8Array(bytes), {
    status: 200,
    headers: {
      "Content-Type": mimeType,
      // Stop the browser MIME-sniffing an asset into an executable type.
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=300, must-revalidate",
      ETag: etag,
      "X-Branding-Source": fromDb ? "db" : "default",
    },
  })
}
