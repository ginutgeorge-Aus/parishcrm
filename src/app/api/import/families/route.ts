import { NextRequest, NextResponse } from "next/server"
import { readUploadFile } from "@/lib/readUploadFile"
import { logger } from "@/lib/logger"
import { auth } from "@/auth"
import type { Session } from "next-auth"
import { prisma } from "@/lib/prisma"
import type { Prisma } from "@/lib/generated/prisma/client"
import { parseCsv } from "@/lib/csv"
import { isAdmin } from "@/lib/roleGuard"
import { logAudit } from "@/lib/audit"
import { auditIpFromRequest } from "@/lib/clientIp"
import { encrypt, hmacSuburb } from "@/lib/crypto"
import { encryptPersonFields } from "@/lib/personFields"
import { actorId } from "@/lib/actor"
import { rateLimit, auditGate } from "@/lib/rateLimit"
import { exceedsBodyLimit } from "@/lib/bodyLimit"
import { isDemoMode, DEMO_ERROR } from "@/lib/demoMode"

// A 5 MB file can hold tens of thousands of rows — unbounded rows.length meant
// a huge import did per-row sequential DB round trips and risked a request
// timeout / partial import. Reject oversized files up front.
const MAX_IMPORT_ROWS = 5000

type ParsedRows = ReturnType<typeof parseCsv>["rows"]

/**
 * Save one family and its new members atomically: if the member insert fails,
 * the family upsert rolls back too, so a family is never saved without its people.
 * Re-import never overwrites an existing person, so a match is a skip.
 * @param rows every parsed row of one family (first row carries the family fields)
 * @param rowIdxs indexes of those rows in the original CSV
 * @returns counts of members imported and skipped, the family id, and whether this import created the family
 */
async function importFamilyGroup(
  rows: ParsedRows,
  rowIdxs: number[]
): Promise<{ imported: number; skipped: number; familyId: number; createdFamily: boolean }> {
  const { family } = rows[rowIdxs[0]]
  return prisma.$transaction(async (tx) => {
    // createMany + skipDuplicates is INSERT ... ON CONFLICT DO NOTHING: count 1 proves this
    // statement inserted the family, so `createdFamily` is exact even when two imports race
    // (the loser gets count 0). A lookup before the write could not prove that.
    // Family.name is globally unique and the match excludes archived rows, so an archived
    // family holding the name conflicts here and is not found below -> "duplicate record" row error
    // instead of silently resurrecting new members under a frozen, invisible family.
    const inserted = await tx.family.createMany({
      data: [
        {
          name: family.name,
          memberNo: family.memberNo,
          address: family.address ? encrypt(family.address) : undefined,
          // Whitespace-only suburb counts as absent, so value and index agree.
          suburb: family.suburb?.trim() ? encrypt(family.suburb) : undefined,
          suburbHash: family.suburb?.trim() ? hmacSuburb(family.suburb) : undefined,
          state: family.state ? encrypt(family.state) : undefined,
          postcode: family.postcode ? encrypt(family.postcode) : undefined,
        },
      ],
      skipDuplicates: true,
    })
    const createdFamily = inserted.count === 1
    const match = await tx.family.findFirst({ where: { name: family.name, archivedAt: null }, select: { id: true } })
    if (!match) {
      // Nothing inserted and no active family of that name: a unique clash with an archived
      // family (name) or another family's member number. Same messages the row-error path keys on.
      const memberNoTaken = family.memberNo
        ? await tx.family.findFirst({ where: { memberNo: family.memberNo }, select: { id: true } })
        : null
      throw new Error(`Unique constraint failed on the fields: (\`${memberNoTaken ? "memberNo" : "name"}\`)`)
    }
    const familyId = match.id

    const existing = await tx.person.findMany({
      where: {
        OR: rowIdxs.map((i) => ({
          familyId,
          firstName: rows[i].person.firstName,
          lastName: rows[i].person.lastName,
        })),
      },
      select: { familyId: true, firstName: true, lastName: true },
    })
    const seen = new Set(existing.map((p) => `${p.firstName}|${p.lastName}`))

    let skipped = 0
    const createData: Prisma.PersonCreateManyInput[] = []
    for (const i of rowIdxs) {
      const { person } = rows[i]
      const key = `${person.firstName}|${person.lastName}`
      if (seen.has(key)) {
        skipped++
        continue
      }
      seen.add(key)
      const personData: Prisma.PersonCreateManyInput = {
        familyId,
        firstName: person.firstName,
        lastName: person.lastName,
        dateOfBirth: person.dateOfBirth ? person.dateOfBirth.toISOString().slice(0, 10) : undefined,
        gender: person.gender,
        role: person.role,
        classification: person.classification,
        email: person.email || undefined,
        mobile: person.mobile || undefined,
        consentUpdatedAt: new Date(), // match the normal create path
      }
      // shared helper encrypts + sets the blind indexes (same as the form path)
      encryptPersonFields(personData)
      createData.push(personData)
    }

    let imported = 0
    if (createData.length > 0) {
      const result = await tx.person.createMany({ data: createData, skipDuplicates: true })
      imported = result.count
      // skipDuplicates silently drops any row that still collided on a unique
      // constraint (e.g. a concurrent import) — count those as skipped too.
      skipped += createData.length - result.count
    }
    return { imported, skipped, familyId, createdFamily }
  })
}

/**
 * Audit and log a refused import, then build its JSON error response. Every
 * rejection after authentication goes through here so none is silent.
 * @param session the admin session making the request
 * @param ip client address for the audit row
 * @param status HTTP status to return
 * @param error client-facing message
 * @param reason short audit reason (no PII)
 * @param extra optional non-PII audit fields (e.g. row counts)
 * @param writeAudit false to log only (used to throttle repeat 429 audit rows)
 */
async function rejectImport(
  session: Session,
  ip: string | undefined,
  status: number,
  error: string,
  reason: string,
  extra: Record<string, unknown> = {},
  writeAudit = true
): Promise<NextResponse> {
  logger.warn(`CSV import rejected: ${reason}`, { actor: actorId(session), ...extra })
  if (writeAudit) await logAudit(actorId(session), "IMPORT_CSV_REJECTED", "Family", undefined, { reason, ...extra }, ip)
  return NextResponse.json({ error }, { status })
}

/**
 * True when a failed family transaction hit the Prisma interactive-transaction
 * time limit (code P2028), so it can be reported apart from data errors.
 * Matches the code only: message matching misclassified unrelated errors.
 * @param e the caught error
 */
function isTransactionTimeout(e: unknown): boolean {
  return (e as { code?: unknown } | null)?.code === "P2028"
}

/**
 * POST /api/import/families — admin-only CSV import. Each family (with its
 * members) is saved in its own transaction; failures are reported per row.
 * @param req multipart request with a `file` field
 */
export async function POST(req: NextRequest) {
  // Live demo: preview works, committing rows does not.
  if (isDemoMode()) return NextResponse.json({ error: DEMO_ERROR }, { status: 403 })

  const session = await auth()
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const ip = auditIpFromRequest(req)
  if (!isAdmin(session.user?.role)) {
    // Same once-per-window gate as the 429 below: any signed-in user can hit this.
    const firstDenial = await auditGate(`import:families:forbidden-audit:${actorId(session)}`, 60_000)
    return rejectImport(session, ip, 403, "Forbidden", "not an admin", {}, firstDenial)
  }

  if (!await rateLimit(`import:families:${actorId(session)}`, 10, 60_000)) {
    // Audit only the first throttled request per window: a second 1-per-window (60s, same as the main window)
    // bucket is true once, then false, so a flood writes one row not thousands.
    const firstThrottle = await auditGate(`import:families:throttle-audit:${actorId(session)}`, 60_000)
    return rejectImport(session, ip, 429, "Too many requests", "rate limited", {}, firstThrottle)
  }

  // Reject before formData() streams the whole multipart body into memory.
  // 5MB file budget + multipart/encoding overhead; file.size is re-checked below.
  if (exceedsBodyLimit(req, 6 * 1024 * 1024)) {
    return rejectImport(session, ip, 413, "File too large (max 5 MB)", "request body too large")
  }

  const upload = await readUploadFile(req)
  if ("error" in upload) return rejectImport(session, ip, 400, upload.error, "invalid upload", { detail: upload.error })
  const { file } = upload
  if (file.size > 5 * 1024 * 1024) {
    return rejectImport(session, ip, 413, "File too large (max 5 MB)", "file too large", { bytes: file.size })
  }

  const content = await file.text()
  const { rows, errors } = parseCsv(content)

  if (rows.length > MAX_IMPORT_ROWS) {
    return rejectImport(
      session,
      ip,
      413,
      `File has too many rows (max ${MAX_IMPORT_ROWS}). Split it into smaller files.`,
      "row cap exceeded",
      { rows: rows.length, max: MAX_IMPORT_ROWS }
    )
  }

  let imported = 0
  let skipped = 0
  let familiesProcessed = 0
  const createdFamilyIds: number[] = []
  const importErrors = [...errors]

  // Group rows by family name — parseCsv already inherits family fields across
  // a group, so the first row's family object is representative of the whole
  // group. Each distinct family is upserted once instead of once per member.
  const familyRowIndexes = new Map<string, number[]>()
  for (let i = 0; i < rows.length; i++) {
    const name = rows[i].family.name
    const idxs = familyRowIndexes.get(name)
    if (idxs) idxs.push(i)
    else familyRowIndexes.set(name, [i])
  }

  for (const rowIdxs of familyRowIndexes.values()) {
    try {
      const result = await importFamilyGroup(rows, rowIdxs)
      imported += result.imported
      skipped += result.skipped
      familiesProcessed++
      if (result.createdFamily) createdFamilyIds.push(result.familyId)
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Unknown error"
      // Log the full error server-side for diagnosis; return a friendly,
      // PII-free reason to the client. Admin-only route, but raw Prisma
      // messages echo field values, so don't surface them. The family
      // surname is PII too — log the CSV row range (enough to find the row),
      // never the name itself.
      logger.error("CSV import DB error (family)", { rows: rowIdxs.map((i) => i + 2), error: msg })
      let detail = "record could not be saved"
      if (msg.includes("Unique constraint") && msg.includes("memberNo")) detail = "member number already in use"
      else if (msg.includes("Unique constraint")) detail = "duplicate record"
      else if (isTransactionTimeout(e)) detail = "import timed out, nothing saved for this family; retry or split the file"
      for (const idx of rowIdxs) {
        const { person } = rows[idx]
        importErrors.push({ row: idx + 2, message: `${person.firstName} ${person.lastName}: ${detail}` })
      }
    }
  }

  // Run summary, so it stays on best-effort logAudit: each family commits in its own transaction above (a
  // partial import is by design), so there is no single mutation transaction to join.
  await logAudit(
    actorId(session),
    "IMPORT_CSV",
    "Family",
    undefined,
    { imported, skipped, familiesProcessed, createdFamilyIds, errorCount: importErrors.length },
    ip
  )

  return NextResponse.json({ imported, skipped, errors: importErrors })
}
