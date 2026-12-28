import type { Prisma } from "@/lib/generated/prisma/client"

/**
 * Family `where` fragment: no live HEAD/SPOUSE is marked deceased. Anniversary emails and lists
 * use it so a couple is never congratulated after a spouse has died (#3475).
 */
export const COUPLE_NOT_DECEASED: Prisma.FamilyWhereInput = {
  NOT: { people: { some: { archivedAt: null, role: { in: ["HEAD", "SPOUSE"] }, deceasedAt: { not: null } } } },
}
