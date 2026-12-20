import "server-only"
import { prisma } from "@/lib/prisma"
import { decrypt } from "@/lib/crypto"

/** Messages per history page (newest first). */
const HISTORY_PAGE_SIZE = 20

/** One sent parent email with its delivery tally. Never carries an address. */
export type SsHistoryMessage = {
  id: number
  subject: string
  body: string
  createdAt: Date
  sentBy: string
  counts: Record<string, number>
}

/** Decrypt a stored subject or body (a legacy plaintext subject passes through); an unreadable one (key not yet rotated) shows a placeholder rather than failing the page. */
function safeDecrypt(v: string): string {
  try { return decrypt(v) } catch { return "(message text unavailable)" }
}

/**
 * One page of the class's parent emails, newest first, each with a per-status
 * recipient count from one grouped query.
 * @param classId the class (caller has already checked access)
 * @param before only messages with an id below this (cursor from the previous page's `nextBefore`)
 * @returns the page and `nextBefore` (cursor for older messages, or null when there are none)
 */
export async function loadSsMessageHistory(
  classId: number,
  before?: number,
): Promise<{ messages: SsHistoryMessage[]; nextBefore: number | null }> {
  const found = await prisma.sundaySchoolMessage.findMany({
    where: { classId, ...(before ? { id: { lt: before } } : {}) },
    orderBy: { id: "desc" },
    take: HISTORY_PAGE_SIZE + 1,
    select: { id: true, subject: true, body: true, createdAt: true, sentBy: { select: { name: true } } },
  })
  const hasMore = found.length > HISTORY_PAGE_SIZE
  const rows = hasMore ? found.slice(0, HISTORY_PAGE_SIZE) : found
  if (rows.length === 0) return { messages: [], nextBefore: null }
  const grouped = await prisma.sundaySchoolMessageRecipient.groupBy({
    by: ["messageId", "status"],
    where: { messageId: { in: rows.map((m) => m.id) } },
    _count: { _all: true },
  })
  const messages = rows.map((m) => {
    const counts: Record<string, number> = {}
    for (const g of grouped) if (g.messageId === m.id) counts[g.status] = g._count._all
    return { id: m.id, subject: safeDecrypt(m.subject), body: safeDecrypt(m.body), createdAt: m.createdAt, sentBy: m.sentBy?.name ?? "Removed user", counts }
  })
  return { messages, nextBefore: hasMore ? rows[rows.length - 1].id : null }
}
