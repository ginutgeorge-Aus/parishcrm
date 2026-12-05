"use server"

import { revalidatePath } from "next/cache"
import { prisma } from "@/lib/prisma"
import { actorId } from "@/lib/actor"
import { isAdmin } from "@/lib/roleGuard"
import { logAuditGuardedTx, runAuditedWrite } from "@/lib/auditGuard"
import { assertNotDemo } from "@/lib/demoMode"
import { readVenueUsageSettings } from "@/lib/venueUsageSettings"
import { VENUE_CALENDAR_TOKEN_KEY } from "@/lib/venueCalendar"
import { calendarUrl, mintCalendarToken } from "@/lib/venueCalendarToken"
import { hashToken } from "@/lib/tokenHash"
import { requireRoleOnly } from "@/lib/requireRole"

/**
 * Create or replace the public calendar link (ADMIN only; blocked in demo mode; feature must be on).
 * Replacing the token kills the previously shared link immediately. Only a SHA-256 digest is stored and the URL is returned once; it is never logged.
 */
export async function resetVenueCalendarLink(): Promise<{ success: string; url: string | null } | { error: string }> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRoleOnly(isAdmin)
  if ("error" in gate) return gate
  const { session } = gate
  const settings = await readVenueUsageSettings()
  if (!settings.enabled) return { error: "Venue usage is not enabled" }
  const token = mintCalendarToken()
  const failed = await runAuditedWrite("resetVenueCalendarLink", () => prisma.$transaction(async (tx) => {
    await tx.appSetting.upsert({
      where: { key: VENUE_CALENDAR_TOKEN_KEY },
      create: { key: VENUE_CALENDAR_TOKEN_KEY, value: hashToken(token) },
      update: { value: hashToken(token) },
    })
    await logAuditGuardedTx(tx, actorId(session), "VENUE_CALENDAR_LINK_RESET", "AppSetting", undefined, {})
  }))
  if (failed) return failed
  revalidatePath("/venue-usage")
  return { success: "Calendar link reset", url: calendarUrl(token) }
}
