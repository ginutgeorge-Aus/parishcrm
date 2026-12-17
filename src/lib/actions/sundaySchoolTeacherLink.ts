"use server"

// AUD-5-37: link a teacher login to its Person record so the class page can warn when the person
// taking the roll has no current clearance. Informational: nothing here (or in roll marking) blocks.
// Gate: canManageSundaySchool, same as roll-marker assignment.

import { revalidatePath } from "next/cache"
import { z } from "zod"
import { actorId } from "@/lib/actor"
import { guardedAction, pgIdArg } from "@/lib/guardedAction"
import { logAuditGuardedTx, runAuditedWrite } from "@/lib/auditGuard"
import { prisma } from "@/lib/prisma"
import { UserRole } from "@/lib/generated/prisma/enums"
import { canManageSundaySchool } from "@/lib/roleGuard"
import type { ActionResult } from "./types"

/** Person id, or null to unlink. */
const nullablePgIdArg = pgIdArg.nullable()

/**
 * Link a TEACHER / EVENT_ORGANISER login to a live Person tagged SUNDAY_SCHOOL_TEACHER, or unlink
 * with `personId` null. Idempotent: no change = success with no audit row.
 */
/**
 * Link a TEACHER / EVENT_ORGANISER login to a live Person tagged SUNDAY_SCHOOL_TEACHER, or unlink
 * with `personId` null. Idempotent: no change = success with no audit row.
 */
export async function linkLoginToPerson(userId: number, personId: number | null): Promise<ActionResult> {
  return guardedAction(
    { guard: canManageSundaySchool, feature: "sundaySchool", blockInDemo: true, args: z.tuple([pgIdArg, nullablePgIdArg]) },
    [userId, personId],
    async ({ session }, [userId, personId]) => {
      const user = await prisma.user.findFirst({ where: { id: userId, archivedAt: null }, select: { role: true, personId: true } })
      if (!user) return { error: "User not found" }
      if (user.role !== UserRole.TEACHER && user.role !== UserRole.EVENT_ORGANISER) {
        return { error: "User is not a teacher or event organiser" }
      }
      if (personId !== null) {
        const person = await prisma.person.findFirst({
          where: { id: personId, archivedAt: null, ministryRoles: { has: "SUNDAY_SCHOOL_TEACHER" } },
          select: { id: true },
        })
        if (!person) return { error: "Only a Sunday school teacher on the People list can be linked" }
      }
      if (user.personId === personId) return

      const failed = await runAuditedWrite("linkLoginToPerson", () => prisma.$transaction(async (tx) => {
        await tx.user.update({ where: { id: userId }, data: { personId } })
        await logAuditGuardedTx(tx, actorId(session), "SS_LOGIN_PERSON_LINKED", "User", userId, { personId })
      }))
      if (failed) return failed
      revalidatePath("/sunday-school", "layout")
      revalidatePath("/my-classes")
    },
  )
}
