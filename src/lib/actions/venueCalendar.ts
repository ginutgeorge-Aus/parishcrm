"use server"

import { revalidatePath } from "next/cache"
import { requireRole } from "@/lib/requireRole"
import { prisma } from "@/lib/prisma"
import { isAdmin } from "@/lib/roleGuard"
import { logAuditGuardedTx, runAuditedWrite } from "@/lib/auditGuard"
import { assertNotDemo } from "@/lib/demoMode"
import { readVenueUsageSettings } from "@/lib/venueUsageSettings"
import { VENUE_CALENDAR_TOKEN_KEY } from "@/lib/venueCalendar"
import { calendarUrl, mintCalendarToken } from "@/lib/venueCalendarToken"
import { hashToken } from "@/lib/tokenHash"

/**
 * Create or replace the public calendar link (ADMIN only; blocked in demo mode; feature must be on).
 * Replacing the token kills the previously shared link immediately. Only a SHA-256 digest is stored and the URL is returned once; it is never logged.
 */
export async function resetVenueCalendarLink(): Promise<{ success: string; url: string | null } | { error: string }> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const settings = await readVenueUsageSettings()
  if (!settings.enabled) return { error: "Venue usage is not enabled" }
  const token = mintCalendarToken()
  let disabledMidway = false
  const failed = await runAuditedWrite("resetVenueCalendarLink", () => prisma.$transaction(async (tx) => {
    // Lock the enabled row and re-check it here: a concurrent disable upserts the same row and then drops
    // the token, so without this a reset racing it could leave a live link on a disabled feature.
    const rows = await tx.$queryRaw<{ value: string }[]>`SELECT value FROM "AppSetting" WHERE key = 'venueUsage.enabled' FOR UPDATE` // nosemgrep: crm-no-raw-sql
    if (rows[0]?.value !== "true") {
      disabledMidway = true
      return
    }
    await tx.appSetting.upsert({
      where: { key: VENUE_CALENDAR_TOKEN_KEY },
      create: { key: VENUE_CALENDAR_TOKEN_KEY, value: hashToken(token) },
      update: { value: hashToken(token) },
    })
    await logAuditGuardedTx(tx, gate.actor, "VENUE_CALENDAR_LINK_RESET", "AppSetting", undefined, {})
  }))
  if (failed) return failed
  if (disabledMidway) return { error: "Venue usage is not enabled" }
  revalidatePath("/venue-usage")
  return { success: "Calendar link reset", url: calendarUrl(token) }
}
