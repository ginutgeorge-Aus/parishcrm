"use server"

// Sunday School parent email (OSS-14). Manual send only. Sending = canMarkRoll
// (managers + HEADMASTER on any class, an assigned TEACHER/EVENT_ORGANISER on
// their classes). The message, its PENDING recipient rows and the audit row
// commit in ONE transaction that also holds the class's year lock (withLiveClass),
// so a locked (rolled-over) or archived class is refused. Delivery runs after the
// response; the scheduler sweep retries anything left queued or failed. The
// recipient list is chosen once for early errors and AGAIN inside the transaction
// (enrolment rows locked), so a child archived or unenrolled in the gap is not queued.

import { after } from "next/server"
import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import { z } from "zod"
import { actorId } from "@/lib/actor"
import { logAuditGuardedTx } from "@/lib/auditGuard"
import { encrypt } from "@/lib/crypto"
import { dbRateLimit, dbRateLimitCharge, dbRateLimitRefund } from "@/lib/dbRateLimit"
import { formDataArg, guardedAction, pgIdArg, prevStateArg } from "@/lib/guardedAction"
import { GROUP_MESSAGE_USER_LIMIT, GROUP_MESSAGE_USER_WINDOW_MS } from "@/lib/groups"
import { logger } from "@/lib/logger"
import { prisma } from "@/lib/prisma"
import { canManageSundaySchool, canMarkSomeSundaySchool } from "@/lib/roleGuard"
import { canMarkRoll } from "@/lib/sundaySchoolAccess"
import { selectParentRecipients } from "@/lib/sundaySchoolParents"
import { deliverSsMessage } from "@/lib/sundaySchoolMessageDeliver"
import {
  SS_MESSAGE_MAX_RECIPIENTS, SS_MESSAGE_USER_DAILY_LIMIT, SS_MESSAGE_USER_DAILY_WINDOW_MS, SS_MESSAGE_WINDOW_MS, SsMessageSchema,
} from "@/lib/sundaySchoolMessageSchema"
import { lockEnrolled, withAuditedLiveClass } from "@/lib/sundaySchoolYearLock"
import type { ActionResult } from "./types"

const UNAUTHORIZED = "Unauthorized"

/** @param n parents the selection would reach */
const tooManyRecipients = (n: number) =>
  `This would email ${n} parents; one message may reach at most ${SS_MESSAGE_MAX_RECIPIENTS}. Select fewer children.`

/**
 * Email the parents (HEAD/SPOUSE, consenting, usable address, deduped) of the
 * selected children of a class. Each parent gets their own individual email, so
 * no parent ever sees another's address. Guards (guardedAction): demo block,
 * coarse role, feature on, argument shapes; then canMarkRoll, validated
 * subject/body/children, at least one reachable parent, one send per class per
 * 5 minutes, at most SS_MESSAGE_MAX_RECIPIENTS parents per send and per-sender caps of
 * GROUP_MESSAGE_USER_LIMIT sends per hour and SS_MESSAGE_USER_DAILY_LIMIT sends per day
 * (checked last), then a live, unlocked class inside the write transaction, where the
 * recipients are re-selected under a lock on the enrolments. The subject and body are
 * encrypted at rest. On success redirects to the compose page (dashboard or organiser
 * portal) with `?sent=1`.
 * @param classId the class
 * @param _prev previous action state (useActionState)
 * @param formData `subject`, `body` and repeated `studentId`
 */
export async function sendSsParentMessage(classId: number, _prev: ActionResult, formData: FormData): Promise<ActionResult> {
  return guardedAction(
    { guard: canMarkSomeSundaySchool, feature: "sundaySchool", blockInDemo: true, args: z.tuple([pgIdArg, prevStateArg, formDataArg]) },
    [classId, _prev, formData],
    async ({ session }, [classId, , formData]) => {
      const role = session.user.role
      const userId = actorId(session)
      if (!(await canMarkRoll(userId, classId, role))) return { error: UNAUTHORIZED }

      const parsed = SsMessageSchema.safeParse({
        subject: formData.get("subject") ?? "",
        body: formData.get("body") ?? "",
        studentIds: formData.getAll("studentId").filter((v): v is string => typeof v === "string"),
      })
      if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input" }

      const { students, recipients, skipped } = await selectParentRecipients(classId, parsed.data.studentIds)
      if (students === 0) return { error: "Select at least one child in this class" }
      if (recipients.length === 0) return { error: "None of the selected children has a parent who can receive email" }
      if (recipients.length > SS_MESSAGE_MAX_RECIPIENTS) return { error: tooManyRecipients(recipients.length) }

      const rateKey = `ss-message:${classId}`
      const attemptedAt = Date.now()
      if (!(await dbRateLimit(rateKey, 1, SS_MESSAGE_WINDOW_MS))) {
        return { error: "A message was already sent for this class in the last 5 minutes. Please wait and try again." }
      }
      // Give the class slot back, fenced on resetAt so a replacement window is never deleted.
      const releaseClassSlot = () => prisma.rateLimit.deleteMany({
        where: { key: rateKey, resetAt: { lte: new Date(attemptedAt + SS_MESSAGE_WINDOW_MS + 60_000) } },
      }).catch(() => {})
      let hourWindow: Date | null = null
      let dayWindow: Date | null = null
      const hourKey = `ss-message-user:${userId}`
      const dayKey = `ss-message-user-day:${userId}`
      // Give back both per-sender charges (best effort; each is fenced on its own window).
      const refundUser = async () => {
        await dbRateLimitRefund(hourKey, hourWindow).catch(() => {})
        if (dayWindow) await dbRateLimitRefund(dayKey, dayWindow).catch(() => {})
      }
      try {
        const hour = await dbRateLimitCharge(hourKey, GROUP_MESSAGE_USER_LIMIT, GROUP_MESSAGE_USER_WINDOW_MS)
        if (!hour.allowed) {
          await releaseClassSlot()
          return { error: "You have sent several parent messages in the last hour. Please wait and try again." }
        }
        hourWindow = hour.windowResetAt
        const day = await dbRateLimitCharge(dayKey, SS_MESSAGE_USER_DAILY_LIMIT, SS_MESSAGE_USER_DAILY_WINDOW_MS)
        if (!day.allowed) {
          await releaseClassSlot()
          await refundUser()
          return { error: "You have reached today's limit for parent messages. Please try again tomorrow." }
        }
        dayWindow = day.windowResetAt
      } catch (err) {
        await releaseClassSlot()
        await refundUser()
        throw err
      }

      let result
      try {
        result = await withAuditedLiveClass("sendSsParentMessage", classId, async (tx) => {
          // Re-select under FOR SHARE on the enrolments: a child archived or unenrolled since the first look is dropped.
          await lockEnrolled(tx, classId, parsed.data.studentIds)
          const fresh = await selectParentRecipients(classId, parsed.data.studentIds, tx)
          if (fresh.students === 0) return { ok: false, error: "Select at least one child in this class" } as const
          if (fresh.recipients.length === 0) return { ok: false, error: "None of the selected children has a parent who can receive email" } as const
          if (fresh.recipients.length > SS_MESSAGE_MAX_RECIPIENTS) return { ok: false, error: tooManyRecipients(fresh.recipients.length) } as const
          const msg = await tx.sundaySchoolMessage.create({
            data: { classId, sentById: userId, subject: encrypt(parsed.data.subject), body: encrypt(parsed.data.body) },
            select: { id: true },
          })
          await tx.sundaySchoolMessageRecipient.createMany({ data: fresh.recipients.map((r) => ({ messageId: msg.id, personId: r.personId })) })
          await logAuditGuardedTx(tx, userId, "SS_PARENT_MESSAGE_SENT", "SundaySchoolClass", classId, {
            messageId: msg.id, students: fresh.students, recipients: fresh.recipients.length, skipped: fresh.skipped.length,
          })
          return { ok: true, id: msg.id } as const
        })
      } catch (err) {
        // A commit error can be ambiguous: refund only when no message from this sender exists since the attempt began
        // (fail closed: a 5-minute wait beats a duplicate email).
        const committed = await prisma.sundaySchoolMessage
          .findFirst({ where: { classId, sentById: userId, createdAt: { gte: new Date(attemptedAt - 60_000) } }, select: { id: true } })
          .then((m) => m !== null, () => true)
        if (!committed) {
          await releaseClassSlot()
          await refundUser()
        }
        throw err
      }
      const outcome = "error" in result ? { ok: false, error: result.error } as const : result.value
      if (!outcome.ok) {
        await releaseClassSlot()
        await refundUser()
        return { error: outcome.error }
      }
      const messageId = outcome.id

      // Best-effort immediate drain, after the response; the sweep retries what is left.
      after(async () => {
        try {
          await deliverSsMessage(messageId)
        } catch (err) {
          logger.error(`[ssMessage] immediate drain failed for message ${messageId}: ${err instanceof Error ? err.name : "error"}`)
        }
      })

      revalidatePath(`/sunday-school/${classId}`)
      revalidatePath(`/sunday-school/${classId}/message`)
      revalidatePath(`/my-classes/${classId}/message`)
      redirect(canManageSundaySchool(role) ? `/sunday-school/${classId}/message?sent=1` : `/my-classes/${classId}/message?sent=1`)
    },
  )
}
