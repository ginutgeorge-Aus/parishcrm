"use server"

// Group email (#303). Sending = canManageGroupMembers: group managers on any
// group, a linked EVENT_ORGANISER only on their own groups (role re-checked in
// canManageGroupMembers). The message, its PENDING recipient rows and the audit
// row commit in ONE transaction; delivery happens afterwards and its failure
// never rolls the queued message back (the scheduler sweep retries).

import { after } from "next/server"
import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import { encrypt } from "@/lib/crypto"
import { requireRole } from "@/lib/requireRole"
import { logAuditTx } from "@/lib/audit"
import { assertNotDemo } from "@/lib/demoMode"
import { dbRateLimit, dbRateLimitCharge, dbRateLimitRefund } from "@/lib/dbRateLimit"
import { logger } from "@/lib/logger"
import { prisma } from "@/lib/prisma"
import { canEditOrOrganise, canManageGroups } from "@/lib/roleGuard"
import { canManageGroupMembers } from "@/lib/groupAccess"
import { selectRecipients } from "@/lib/groupRecipients"
import { deliverGroupMessage } from "@/lib/groupMessageDeliver"
import { GROUP_MESSAGE_USER_LIMIT, GROUP_MESSAGE_USER_WINDOW_MS, GROUP_MESSAGE_WINDOW_MS, GroupMessageSchema } from "@/lib/groups"
import { isValidPgId } from "@/lib/validation"
import { z } from "zod"
import { DeliveryStatus } from "@/lib/generated/prisma/enums"
import { actorId } from "@/lib/actor"
import { guardedAction, pgIdArg } from "@/lib/guardedAction"
import type { ActionResult, ActionResultWithSuccess } from "./types"

const UNAUTHORIZED = "Unauthorized"
/** Minimum gap between retries of the same message. */
const GROUP_MESSAGE_RETRY_WINDOW_MS = 60 * 1000

/**
 * Send a plain-text email to a group's consenting members with an address.
 * Guards: demo block, coarse role, valid id, per-group access (see header),
 * live group, validated subject/body, at least one recipient, then one send per
 * group per 5 minutes (checked last so a refused send does not burn the slot).
 * On success redirects to the group's message history (organiser portal for an
 * organiser, dashboard otherwise).
 * @param groupId the group to email
 * @param _prev previous action state (useActionState)
 * @param formData `subject` and `body`
 */
export async function sendGroupMessage(groupId: number, _prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(canEditOrOrganise)
  if ("error" in gate) return gate
  const role = gate.session.user?.role
  if (!isValidPgId(groupId)) return { error: "Invalid group" }
  const userId = gate.actor
  if (!(await canManageGroupMembers(userId, groupId, role))) return { error: UNAUTHORIZED }

  const parsed = GroupMessageSchema.safeParse({ subject: formData.get("subject") ?? "", body: formData.get("body") ?? "" })
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input" }

  const group = await prisma.group.findFirst({ where: { id: groupId, archivedAt: null }, select: { id: true } })
  if (!group) return { error: "Group not found" }

  const { recipients, skipped } = await selectRecipients(groupId)
  if (recipients.length === 0) return { error: "No members can receive email: every member is opted out or has no address" }

  const attemptedAt = Date.now()
  if (!(await dbRateLimit(`group-message:${groupId}`, 1, GROUP_MESSAGE_WINDOW_MS))) {
    return { error: "A message was already sent to this group in the last 5 minutes. Please wait and try again." }
  }
  // Give the group slot back. Fenced on resetAt so a replacement window (opened after ours expired) is never deleted:
  // ours ends at about attemptedAt + window, a replacement's strictly later than attemptedAt + 2 x window.
  const releaseGroupSlot = () => prisma.rateLimit.deleteMany({
    where: { key: `group-message:${groupId}`, resetAt: { lte: new Date(attemptedAt + GROUP_MESSAGE_WINDOW_MS + 60_000) } },
  }).catch(() => {})
  let userOk: boolean
  let userWindow: Date | null = null
  try {
    const userCharge = await dbRateLimitCharge(`group-message-user:${userId}`, GROUP_MESSAGE_USER_LIMIT, GROUP_MESSAGE_USER_WINDOW_MS)
    userOk = userCharge.allowed
    userWindow = userCharge.windowResetAt
  } catch (err) {
    // The limiter itself failed: nothing was sent, so the group must not stay charged.
    await releaseGroupSlot()
    throw err
  }
  if (!userOk) {
    await releaseGroupSlot()
    return { error: "You have sent several group messages in the last hour. Please wait and try again." }
  }

  let messageId: number
  try {
    messageId = await prisma.$transaction(async (tx) => {
      const msg = await tx.groupMessage.create({
        data: { groupId, sentById: userId, subject: parsed.data.subject, body: encrypt(parsed.data.body) },
        select: { id: true },
      })
      await tx.groupMessageRecipient.createMany({ data: recipients.map((r) => ({ messageId: msg.id, personId: r.personId })) })
      await logAuditTx(tx, userId, "GROUP_MESSAGE_SENT", "Group", groupId, {
        messageId: msg.id, recipients: recipients.length, skipped: skipped.length,
      })
      return msg.id
    })
  } catch (err) {
    // A commit error can be ambiguous (the commit landed but the reply was lost). Refunding then would let a duplicate
    // send through, so refund only when no message from this sender exists since the attempt began. If that check itself
    // fails, keep the slots charged (fail closed): a 5-minute wait beats a duplicate email.
    const committed = await prisma.groupMessage
      .findFirst({ where: { groupId, sentById: userId, createdAt: { gte: new Date(attemptedAt - 60_000) } }, select: { id: true } })
      .then((m) => m !== null, () => true)
    if (!committed) {
      await releaseGroupSlot()
      await dbRateLimitRefund(`group-message-user:${userId}`, userWindow).catch(() => {})
    }
    throw err
  }

  // Best-effort immediate drain, after the response. A failure leaves the rows
  // PENDING/FAILED for the scheduler sweep; it never undoes the committed message.
  after(async () => {
    try {
      await deliverGroupMessage(messageId)
    } catch (err) {
      logger.error(`[groupMessage] immediate drain failed for message ${messageId}: ${err instanceof Error ? err.name : "error"}`)
    }
  })

  revalidatePath(`/groups/${groupId}/messages`)
  revalidatePath(`/my-groups/${groupId}/messages`)
  redirect(canManageGroups(role) ? `/groups/${groupId}/messages` : `/my-groups/${groupId}/messages`)
}

/**
 * Re-queue one message's FAILED recipients (attempts used up, or the automatic retry
 * window passed) and drain them again. Only FAILED rows are touched: that status means
 * a clean pre-delivery failure (nothing went out), so this cannot duplicate a send.
 * UNKNOWN (mail may be out) and SENT rows are never re-queued. Same guards as sending,
 * plus the message must belong to the group and the group must be live.
 * @param groupId the group the message was sent to
 * @param messageId the message whose failed recipients to retry
 */
export async function retryFailedGroupMessageRecipients(groupId: number, messageId: number): Promise<ActionResultWithSuccess> {
  return guardedAction(
    { guard: canEditOrOrganise, blockInDemo: true, args: z.tuple([pgIdArg, pgIdArg]) },
    [groupId, messageId],
    async ({ session }, [groupId, messageId]): Promise<ActionResultWithSuccess> => {
      const userId = actorId(session)
      if (!(await canManageGroupMembers(userId, groupId, session.user.role))) return { error: UNAUTHORIZED }

      // IDOR guard: the message must belong to this group, and the group must be live.
      const msg = await prisma.groupMessage.findFirst({ where: { id: messageId, groupId, group: { archivedAt: null } }, select: { id: true } })
      if (!msg) return { error: "Message not found" }

      // One retry per message per minute: stops repeat clicks and double submits from hammering the mail server.
      const retryKey = `group-message-retry:${messageId}`
      const charge = await dbRateLimitCharge(retryKey, 1, GROUP_MESSAGE_RETRY_WINDOW_MS)
      if (!charge.allowed) {
        return { error: "A retry for this message just started. Please wait a minute and try again." }
      }
      // Give back only THIS request's slot (fenced on its window), never a newer window another request opened.
      const releaseSlot = () => dbRateLimitRefund(retryKey, charge.windowResetAt).catch(() => {})

      // Rows stay FAILED with attempts reset (not PENDING): the drain claims FAILED rows with attempts left, and
      // the scheduler sweep only closes never-claimed PENDING rows, so it cannot close them before the drain runs.
      let requeued: number
      try {
        requeued = await prisma.$transaction(async (tx) => {
          const r = await tx.groupMessageRecipient.updateMany({
            where: { messageId, status: DeliveryStatus.FAILED },
            data: { attempts: 0, claimedAt: null },
          })
          if (r.count > 0) await logAuditTx(tx, userId, "GROUP_MESSAGE_RETRIED", "Group", groupId, { messageId, recipients: r.count })
          return r.count
        })
      } catch (err) {
        // The transaction failed, so nothing was queued: do not burn the retry slot.
        await releaseSlot()
        throw err
      }
      if (requeued === 0) {
        // Nothing was sent: give the slot back so the next real retry is not blocked.
        await releaseSlot()
        return { error: "No failed recipients to retry" }
      }

      after(async () => {
        try {
          await deliverGroupMessage(messageId)
        } catch (err) {
          logger.error(`[groupMessage] retry drain failed for message ${messageId}: ${err instanceof Error ? err.name : "error"}`)
        }
      })
      revalidatePath(`/groups/${groupId}/messages`)
      revalidatePath(`/my-groups/${groupId}/messages`)
      return { success: `Retrying ${requeued} failed ${requeued === 1 ? "recipient" : "recipients"}. Refresh in a minute to see the result.` }
    },
  )
}
