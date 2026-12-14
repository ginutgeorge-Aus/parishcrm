/** @jest-environment node */
import fs from "node:fs"
import path from "node:path"

// Audit rows are append-only and outlive the event, so view-audit metadata
// must carry IDs only: an event title can hold personal information.
const PAGES = [
  "src/app/(dashboard)/events/[id]/registrations/page.tsx",
  "src/app/(dashboard)/events/[id]/waitlist/page.tsx",
]

describe("event registrant view audit", () => {
  it.each(PAGES)("%s logs the view without the event title", (file) => {
    const src = fs.readFileSync(path.join(process.cwd(), file), "utf8")
    const call = src.match(/logAudit\([^\n]*VIEW_EVENT_[A-Z_]+[^\n]*\)/)
    expect(call).not.toBeNull()
    expect(call![0]).not.toMatch(/title/i)
  })
})
