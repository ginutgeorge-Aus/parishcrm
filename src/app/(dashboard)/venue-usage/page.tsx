import { redirect } from "next/navigation"
import { auth } from "@/auth"
import { canEdit, isAdmin } from "@/lib/roleGuard"
import { prisma } from "@/lib/prisma"
import { nowMs, sydneyTodayYMD } from "@/lib/dates"
import { readVenueUsageSettings } from "@/lib/venueUsageSettings"
import { isValidMonth, monthRange, nextSundayYMD, previousMonth, utcDateToYmd } from "@/lib/venueUsage"
import { readCalendarToken } from "@/lib/venueCalendarToken"
import { MAX_ROWS_PER_MONTH } from "@/lib/venueInvoice"
import { PageHeader } from "@/components/shared/PageHeader"
import { VenueUsageClient } from "@/components/venue-usage/VenueUsageClient"

/** Venue bookings: bookings for a month plus the monthly invoice-request panel. */
export default async function VenueUsagePage(
  props: Readonly<{ searchParams: Promise<{ month?: string }> }>,
) {
  const session = await auth()
  if (!canEdit(session?.user?.role)) redirect("/")
  const settings = await readVenueUsageSettings()
  if (!settings.enabled) redirect("/")

  // New resets store only a digest (not a usable link), but a legacy value not yet backfilled may still be a
  // usable token. Either way the page passes on just a boolean, never the stored value. Read after the canEdit
  // gate above, so a non-editor never learns whether the calendar link is on.
  const token = await readCalendarToken()

  const today = sydneyTodayYMD()
  const { month: rawMonth } = await props.searchParams
  const month = rawMonth && isValidMonth(rawMonth) ? rawMonth : today.slice(0, 7)
  const { start, end } = monthRange(month)

  const rows = await prisma.venueUsage.findMany({
    where: { date: { gte: start, lte: end } },
    orderBy: [{ date: "asc" }, { startTime: "asc" }],
    take: MAX_ROWS_PER_MONTH, // same cap writes enforce, so a full month is never cut off
    select: { id: true, date: true, startTime: true, endTime: true, status: true, purpose: true, notes: true, bookingRequestedAt: true, bookingClaimedAt: true, venueNotifiedAt: true },
  })

  return (
    <div className="mx-auto max-w-3xl space-y-6 p-4">
      <PageHeader
        title="Venue bookings"
        description={
          <>
            Plan and confirm dates at {settings.venueName || "the venue"}, ask the venue to book them, then request the
            monthly invoice. Only confirmed bookings are counted in the invoice request.
          </>
        }
      />
      <VenueUsageClient
        month={month}
        today={today}
        serverNow={nowMs()}
        nextSunday={nextSundayYMD(today)}
        defaultRequestMonth={previousMonth(today)}
        calendarActive={token !== null}
        canResetCalendar={isAdmin(session?.user?.role)}
        rows={rows.map(({ venueNotifiedAt, bookingClaimedAt, ...r }) => ({
          ...r,
          date: utcDateToYmd(r.date),
          // "asked on" only once the request was confirmed sent; an unconfirmed claim still locks edits (AUD-4-28).
          bookingRequestedAt: bookingClaimedAt === null ? (r.bookingRequestedAt?.toISOString() ?? null) : null,
          venueKnows: venueNotifiedAt !== null || r.bookingRequestedAt !== null,
        }))}
      />
    </div>
  )
}
