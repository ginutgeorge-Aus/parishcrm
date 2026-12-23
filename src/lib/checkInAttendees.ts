import { owesPayment } from "@/lib/registrationPayment"

/**
 * Shared Prisma `select` for the check-in pages. select (not include) so no
 * email/phone PII reaches the view.
 */
export const CHECK_IN_REGISTRATION_SELECT = {
  publicToken: true,
  paymentStatus: true,
  totalAmount: true,
  firstName: true,
  lastName: true,
  items: {
    select: {
      ticketType: { select: { name: true } },
      attendees: { select: { id: true, name: true, checkedInAt: true } },
    },
  },
} as const

type CheckInRegistration = {
  publicToken: string
  paymentStatus: string
  totalAmount: Parameters<typeof owesPayment>[0]["totalAmount"]
  firstName: string
  lastName: string
  items: {
    ticketType: { name: string }
    attendees: { id: number; name: string; checkedInAt: Date | null }[]
  }[]
}

/** Flatten registrations into one row per attendee for CheckInList. */
export function toCheckInAttendees(registrations: CheckInRegistration[]) {
  return registrations.flatMap(r =>
    r.items.flatMap(it =>
      it.attendees.map(a => ({
        attendeeId: a.id,
        name: a.name,
        ticketName: it.ticketType.name,
        registrantName: `${r.firstName} ${r.lastName}`,
        ref: r.publicToken,
        checkedIn: a.checkedInAt !== null,
        unpaid: owesPayment(r),
      })),
    ),
  )
}
