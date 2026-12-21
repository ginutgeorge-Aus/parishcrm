import { headers } from "next/headers"
import { MONTH_ABBR } from "@/lib/formatting"
import { sydneyParts } from "@/lib/dates"
import { printCss } from "@/lib/printCss"

/** Wraps every print route; injects the shared print stylesheet (A4, page-number and date footer). */
export default async function PrintLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  // Production CSP nonces style-src, so the inline <style> needs the request nonce.
  const nonce = (await headers()).get("x-nonce") ?? undefined
  const { year, month, day } = sydneyParts()
  return (
    <>
      <style nonce={nonce}>{printCss(`${day} ${MONTH_ABBR[month - 1]} ${year}`)}</style>
      {children}
    </>
  )
}
