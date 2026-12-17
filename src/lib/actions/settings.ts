"use server"

import { auth } from "@/auth"
import { requireRole } from "@/lib/requireRole"
import { testSendRecipient } from "@/lib/actorEmail"
import { isAdmin, canEdit, canViewAccounting } from "@/lib/roleGuard"
import { prisma } from "@/lib/prisma"
import { logAudit } from "@/lib/audit"
import { logAuditGuardedTx, runAuditedWrite, auditTxErrorResult } from "@/lib/auditGuard"
import { revalidatePath, updateTag } from "next/cache"
import { z } from "zod"
import { CARD_FEE_COST, exceedsCardFeeCost } from "@/lib/cardFeeCost"

import type { ActionResultWithSuccess } from "./types"

import { IDLE_TIMEOUT_OPTIONS_LIST } from "@/lib/settingsConstants"
import { sendEmail } from "@/lib/email"
import { pronouns } from "@/lib/pronouns"
import { DEFAULT_BIRTHDAY_TEMPLATE, renderBirthdayEmail, type BirthdayTemplate } from "@/lib/birthdayTemplate"
import { DEFAULT_ANNIVERSARY_TEMPLATE, renderAnniversaryEmail, type AnniversaryTemplate } from "@/lib/anniversaryTemplate"
import { getChurchSettings } from "@/lib/churchSettings"
import { LETTER_SETTING_KEYS } from "@/lib/letterSettings"
import { VENUE_CALENDAR_TOKEN_KEY } from "@/lib/venueCalendar"
import { VENUE_USAGE_SETTING_KEYS, normaliseCcList } from "@/lib/venueUsage"
import { parseMoneyInput } from "@/lib/moneyInput"
import { BANK_FIELD_PATTERN, MAX_FEE_PER_CHILD, SUNDAY_SCHOOL_PAYMENT_KEYS } from "@/lib/sundaySchoolPayment"
import { AUTO_EMAIL_KEYS, readAutoEmailFlags, type AutoEmailFlags } from "@/lib/celebrationSettings"
import { EMAIL_FOOTER_KEY, EMAIL_FOOTER_MAX } from "@/lib/emailTemplates"
import { isHttpUrl } from "@/lib/httpUrl"
import { rateLimit } from "@/lib/rateLimit"
import { assertNotDemo } from "@/lib/demoMode"
import { featureGuard } from "@/lib/featureFlags"
import type { FeatureKey } from "@/lib/features"

const TEST_SEND_LIMITED = { error: "Too many test emails. Wait a minute and try again." }

/**
 * Per-admin throttle for test emails (AUD-5-47): 5 per minute.
 * @param actor acting user id
 */
function testSendAllowed(actor: number | null): boolean {
  return rateLimit(`test-email:${actor ?? "none"}`, 5, 60_000)
}

/**
 * Upsert AppSetting rows and write the SETTING_UPDATED audit row in ONE transaction, so a failed
 * audit write rolls the settings back (and a failed upsert leaves no audit row). Keys only are
 * audited: values can hold PII (emails) or long HTML.
 * @param userId acting user id
 * @param entries setting key/value pairs to upsert (callers allowlist the keys first)
 */
async function writeSettingsTx(userId: number | null, entries: { key: string; value: string }[]): Promise<void> {
  await prisma.$transaction(async (tx) => {
    for (const e of entries) {
      await tx.appSetting.upsert({ where: { key: e.key }, create: { key: e.key, value: e.value }, update: { value: e.value } })
    }
    await logAuditGuardedTx(tx, userId, "SETTING_UPDATED", "AppSetting", undefined, { keys: entries.map((e) => e.key) })
  })
}

/**
 * {@link writeSettingsTx} mapped to an action result: a rolled-back audit write returns the audit-failed
 * error instead of a 500.
 * @param userId acting user id
 * @param entries setting key/value pairs to upsert
 * @returns an error result, or null on success
 */
async function saveSettingsAudited(userId: number | null, entries: { key: string; value: string }[]): Promise<{ error: string } | null> {
  return runAuditedWrite("saveSettings", () => writeSettingsTx(userId, entries))
}

// Single source of truth for every key any settings action may write.
const CHURCH_INFO_KEYS = ["churchName", "churchAddress", "churchABN", "churchEmail", "churchWebsite"] as const
const BIRTHDAY_TEMPLATE_KEYS = ["birthdayEmailSubject", "birthdayEmailBody"] as const
const ANNIVERSARY_TEMPLATE_KEYS = ["anniversaryEmailSubject", "anniversaryEmailBody"] as const
// Keys owned by a dedicated action that applies its own checks (feature guard, bounds, existence, cache refresh).
// The generic upsertSetting refuses them (AUD-5-41); they stay in ALLOWED_KEYS for those actions' own allowlist check.
const DEDICATED_ACTION_KEYS = new Set<string>([
  ...LETTER_SETTING_KEYS,
  ...BIRTHDAY_TEMPLATE_KEYS,
  ...ANNIVERSARY_TEMPLATE_KEYS,
  ...AUTO_EMAIL_KEYS,
  "pettyCashDefaultCustodianId",
  "churchWebsite",
])
const CHURCH_INFO_KEY_SET = new Set<string>(CHURCH_INFO_KEYS)

const ALLOWED_KEYS = new Set<string>([
  "ownerNotificationEmail",
  "membershipSecretaryEmail",
  "SESSION_IDLE_TIMEOUT_MINUTES",
  "pettyCashDefaultCustodianId",
  "cardFeePercent",
  "cardFeeFixed",
  EMAIL_FOOTER_KEY,
  ...CHURCH_INFO_KEYS,
  ...BIRTHDAY_TEMPLATE_KEYS,
  ...ANNIVERSARY_TEMPLATE_KEYS,
  ...AUTO_EMAIL_KEYS,
  ...LETTER_SETTING_KEYS,
  ...VENUE_USAGE_SETTING_KEYS,
  ...SUNDAY_SCHOOL_PAYMENT_KEYS,
])
// Generic-path keys owned by a feature: upsertSetting refuses them while it's
// off, matching the dedicated actions (updateAutoEmailFlags etc.).
const KEY_FEATURE = new Map<string, FeatureKey>([
  ["membershipSecretaryEmail", "memberships"],
  // Card surcharge applies to event card payments.
  ["cardFeePercent", "events"],
  ["cardFeeFixed", "events"],
  ...SUNDAY_SCHOOL_PAYMENT_KEYS.map((k) => [k, "sundaySchoolRegistration"] as const),
])
const IDLE_TIMEOUT_OPTIONS = new Set(IDLE_TIMEOUT_OPTIONS_LIST.map(String))
const EMAIL_KEYS = new Set([
  "ownerNotificationEmail", "churchEmail", "venueUsage.contactEmail", "venueUsage.replyToEmail",
])
// Numeric-valued settings and their sane bounds. Card surcharge rate: a blended
// domestic percent + a fixed AUD component. Reader lives in cardFeeSettings.ts
// (cached, busted via the "card-fee" tag below).
const NUMERIC_KEY_BOUNDS: Record<string, { min: number; max: number }> = {
  cardFeePercent: { min: 0, max: 10 },
  cardFeeFixed: { min: 0, max: 5 },
}
// The card-fee keys ARE the numeric keys — derive rather than maintain a
// second list that must stay in sync.
const CARD_FEE_KEYS = new Set(Object.keys(NUMERIC_KEY_BOUNDS))
// Keys that accept a comma-separated list of recipients (nodemailer `to` takes a
// comma-joined string). Membership alerts can go to several people (#secretary + admin).
const MULTI_EMAIL_KEYS = new Set(["membershipSecretaryEmail"])
const MAX_RECIPIENTS = 10

// Per-field bounds for the church-info keys, shared by upsertSetting (single-key
// generic writes) and updateChurchInfo (the dedicated form) — upsertSetting
// previously only ran the allowlist + email-format checks, so it could write a
// blank churchName or an arbitrarily long churchAddress/churchABN that the
// dedicated form's ChurchInfoSchema would have rejected.
const CHURCH_INFO_FIELD_SCHEMAS = {
  // No quotes or control characters: the name is the display name of every outgoing email's From line (AUD-5-44).
  churchName: z.string().trim().min(1, "Church name is required").max(200)
    .refine((v) => !/["\u0000-\u001f\u007f]/.test(v), "Church name cannot contain quotes or control characters"),
  churchAddress: z.string().max(500),
  churchABN: z.string().max(20),
} as const

// Validate + normalise a comma-separated recipient list to "a@x.com, b@y.com".
// Returns null when any address is invalid or the count is out of range.
function normaliseRecipientList(value: string): string | null {
  const parts = value.split(",").map((s) => s.trim()).filter(Boolean)
  if (parts.length === 0 || parts.length > MAX_RECIPIENTS) return null
  if (parts.some((p) => !z.string().email().max(255).safeParse(p).success)) return null
  return parts.join(", ")
}

// Key-only checks: unknown/blank keys and keys with a dedicated action (which apply their own
// bounds, feature guard and cache refresh) are rejected before any value is looked at.
function validateSettingKey(key: string): string | null {
  if (!key) return "Missing key"
  if (!ALLOWED_KEYS.has(key)) return "Invalid setting key"
  if (DEDICATED_ACTION_KEYS.has(key)) return "Invalid setting key"
  return null
}

/**
 * Sunday School fee keys: the fee is dollars with at most two decimals (blank = no fee); bank fields hold digits, spaces and dashes.
 * @param key setting key
 * @param value trimmed value
 * @returns an error result, a normalised value (fee), or null when the key is not a Sunday School payment key
 */
function validateSundaySchoolPaymentValue(key: string, value: string): { error: string } | { value: string } | null {
  if (key === "sundaySchoolFeePerChild") {
    if (value === "") return { value }
    const parsed = parseMoneyInput(value)
    if (!parsed.ok || parsed.cents > MAX_FEE_PER_CHILD * 100) return { error: `Enter an amount from 0 to ${MAX_FEE_PER_CHILD}, e.g. 25.00` }
    return { value: parsed.normalized }
  }
  if ((key === "sundaySchoolBankBsb" || key === "sundaySchoolBankAccount") && !BANK_FIELD_PATTERN.test(value)) {
    return { error: "Use digits, spaces and dashes only (20 characters at most)" }
  }
  return null
}

// Numeric keys (card-fee rate): reject non-numeric / out-of-bounds so checkout
// never grosses up against a garbage rate.
function validateNumericSettingValue(key: string, value: string): string | null {
  const bound = NUMERIC_KEY_BOUNDS[key]
  if (!bound) return null
  const n = Number(value)
  if (value === "" || !Number.isFinite(n) || n < bound.min || n > bound.max) {
    return "Invalid value"
  }
  return null
}

/**
 * AUD-4-18: a card-fee value above Stripe's cost of acceptance (1.7% + $0.30) is only saved when the admin
 * explicitly confirmed it (`confirmAboveCost`). Assumes the value already passed numeric validation.
 * @param key setting key
 * @param value validated value string
 * @param confirmed whether the confirm flag was sent
 * @returns an error message, or null when allowed
 */
function validateCardFeeConfirmation(key: string, value: string, confirmed: boolean): string | null {
  if (confirmed || !CARD_FEE_KEYS.has(key) || !exceedsCardFeeCost(key, Number(value))) return null
  const limit = key === "cardFeePercent" ? `${CARD_FEE_COST.percent}%` : `$${CARD_FEE_COST.fixed.toFixed(2)}`
  return `Above Stripe's cost of acceptance (${limit}). A surcharge over cost may breach ACCC rules: tick the confirmation box to save it anyway.`
}

// Church-info keys carry the same min/max bounds here as the dedicated
// updateChurchInfo form — this generic action must not be a bypass.
function validateChurchInfoSettingValue(key: string, value: string): { error: string } | { value: string } {
  const churchInfoField = CHURCH_INFO_FIELD_SCHEMAS[key as keyof typeof CHURCH_INFO_FIELD_SCHEMAS]
  if (!churchInfoField) return { value }
  const parsed = churchInfoField.safeParse(value)
  if (!parsed.success) return { error: parsed.error.issues[0].message }
  return { value: parsed.data }
}

// Validates + normalises a value against its key's type-specific rules.
// Assumes `key` already passed validateSettingKey.
function validateSettingValue(key: string, value: string): { error: string } | { value: string } {
  if (key === "SESSION_IDLE_TIMEOUT_MINUTES" && !IDLE_TIMEOUT_OPTIONS.has(value)) {
    return { error: "Invalid timeout value" }
  }
  if (key === "venueUsage.enabled" && value !== "true" && value !== "false") return { error: "Invalid value" }
  if (key === "venueUsage.bookingCcEmails" || key === "venueUsage.ccEmail") {
    if (value.length > 1000) return { error: "Value is too long" }
    const list = normaliseCcList(value)
    return list.ok ? { value: list.value } : { error: list.error }
  }
  // Blank is valid: it stores "" = footer off (same as no row).
  // Form posts textarea newlines as CRLF; normalise first so the length matches the browser's maxLength count.
  if (key === EMAIL_FOOTER_KEY) {
    const footer = value.replace(/\r\n?/g, "\n")
    if (footer.length > EMAIL_FOOTER_MAX) return { error: `Footer must be ${EMAIL_FOOTER_MAX} characters or fewer` }
    return { value: footer }
  }
  if (key.startsWith("venueUsage.") && value.length > 254) return { error: "Value is too long" }
  const paymentError = validateSundaySchoolPaymentValue(key, value)
  if (paymentError) return paymentError
  // Email-valued keys must hold a real address (blank clears) — a bad value
  // causes silent sendEmail delivery failures later.
  if (EMAIL_KEYS.has(key) && value !== "" && !z.string().email().max(255).safeParse(value).success) {
    return { error: "Invalid email address" }
  }
  // Multi-recipient keys hold a comma-separated list — validate each address and
  // store a normalised "a@x.com, b@y.com" string that nodemailer's `to` accepts.
  if (MULTI_EMAIL_KEYS.has(key) && value !== "") {
    const normalised = normaliseRecipientList(value)
    if (normalised === null) return { error: "Invalid email address" }
    value = normalised
  }
  const numericError = validateNumericSettingValue(key, value)
  if (numericError) return { error: numericError }
  return validateChurchInfoSettingValue(key, value)
}

/**
 * Generic single-key settings write (allowlisted keys). ADMIN; a feature-owned key is refused while its feature is off.
 * Card-fee values above Stripe's cost (1.7% / $0.30) also need `confirmAboveCost=true` (AUD-4-18).
 * Enabling `venueUsage.enabled` is refused while no venue contact email is stored. Saving that key reads its prior
 * value FOR UPDATE inside the transaction so the calendar-token cleanup cannot race a concurrent save or link reset (#1226).
 */
export async function upsertSetting(_prev: ActionResultWithSuccess, formData: FormData): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate

  const key = ((formData.get("key") as string) ?? "").trim()
  const rawValue = ((formData.get("value") as string) ?? "").trim()

  const keyError = validateSettingKey(key)
  if (keyError) return { error: keyError }
  const feature = KEY_FEATURE.get(key)
  if (feature) {
    const off = await featureGuard(feature)
    if (off) return off
  }

  const validated = validateSettingValue(key, rawValue)
  if ("error" in validated) return { error: validated.error }
  const { value } = validated

  const confirmError = validateCardFeeConfirmation(key, value, formData.get("confirmAboveCost") === "true")
  if (confirmError) return { error: confirmError }

  // Same rule as the venue settings form (AUD-4-34): the job and send need a contact email, so enabling without one is refused.
  if (key === "venueUsage.enabled" && value === "true") {
    const contact = await prisma.appSetting.findUnique({ where: { key: "venueUsage.contactEmail" }, select: { value: true } })
    if (!contact?.value?.trim()) return { error: "Enter the venue contact email to enable venue usage" }
  }

  // Blanking the contact email while venue usage is on recreates the same state.
  if (key === "venueUsage.contactEmail" && !value.trim()) {
    const on = await prisma.appSetting.findUnique({ where: { key: "venueUsage.enabled" }, select: { value: true } })
    if (on?.value === "true") return { error: "Venue usage is enabled: keep a contact email or disable it first" }
  }

  const userId = gate.actor
  // Log the key only — raw values can hold PII (emails) or 5000-char HTML. The audit row commits with the upsert.
  const saveFailed = await runAuditedWrite("upsertSetting", () => prisma.$transaction(async (tx) => {
    // FOR UPDATE: a concurrent enable save or calendar-link reset waits for this commit, so the token cleanup below
    // is decided on the committed state and never deletes a link minted in between (#1226).
    let wasEnabled = false
    if (key === "venueUsage.enabled") {
      // Known limit: when the enabled row does not exist yet (first-ever save), FOR UPDATE locks nothing, so two
      // concurrent first saves are not serialised here. Acceptable: with no row, wasEnabled is false and a link can
      // only be minted while the row reads "true" (resetVenueCalendarLink re-checks under its own lock), so the
      // worst case is a redundant token delete; both upserts converge on the same row. An advisory lock would
      // close it but adds a lock class for a state reachable once per install.
      const prior = await tx.$queryRaw<{ value: string }[]>`SELECT value FROM "AppSetting" WHERE key = 'venueUsage.enabled' FOR UPDATE` // nosemgrep: crm-no-raw-sql
      wasEnabled = prior[0]?.value === "true"
    }
    await tx.appSetting.upsert({
      where: { key },
      create: { key, value },
      update: { value },
    })
    // #78: the public calendar link dies when venue usage is switched off, and also on the off-to-on flip
    // (clears a link left by a site disabled before this rule existed), so turning it on never revives an old URL.
    if (key === "venueUsage.enabled" && (value !== "true" || !wasEnabled)) {
      await tx.appSetting.deleteMany({ where: { key: VENUE_CALENDAR_TOKEN_KEY } })
    }
    // Card-fee numbers are not PII: record a confirmed over-cost value so a compliance review can see it.
    const overCost = CARD_FEE_KEYS.has(key) && exceedsCardFeeCost(key, Number(value))
    await logAuditGuardedTx(tx, userId, "SETTING_UPDATED", "AppSetting", undefined, overCost ? { key, value, aboveCost: true } : { key })
  }))
  if (saveFailed) return saveFailed

  // updateTag (not SWR revalidateTag) — the very next checkout must gross up at
  // the new rate, or the church absorbs the difference.
  if (CARD_FEE_KEYS.has(key)) updateTag("card-fee")
  // AUD-5-42: church details are cached under this tag; refresh so emails and public pages show the new value now.
  if (CHURCH_INFO_KEY_SET.has(key)) updateTag("church-settings")
  revalidatePath("/settings")
  return { success: "Settings saved" }
}

export async function getIdleTimeoutMinutes(): Promise<number> {
  // Every "use server" export is client-callable; gate it. Called from
  // the authenticated dashboard layout, so a no-session caller just gets the
  // default rather than reading the configured value.
  const session = await auth()
  if (!session?.user) return 60
  try {
    const setting = await prisma.appSetting.findUnique({ where: { key: "SESSION_IDLE_TIMEOUT_MINUTES" } })
    if (!setting || !IDLE_TIMEOUT_OPTIONS.has(setting.value)) return 60
    return Number.parseInt(setting.value, 10)
  } catch {
    return 60
  }
}

const ChurchInfoSchema = z.object({
  ...CHURCH_INFO_FIELD_SCHEMAS,
  // Optional: blank clears it (getChurchSettings falls back to env), otherwise must be a valid email.
  churchEmail: z.union([z.literal(""), z.string().email().max(255)]).optional(),
  // Optional: blank clears it (getChurchSettings falls back to env / hides the
  // link), otherwise must be a valid URL. Drives the membership + family-update
  // "visit our website" / opt-out links.
  churchWebsite: z.union([z.literal(""), z.string().url("Enter a valid website URL (including https://)").max(500).refine(isHttpUrl, "Website must start with http:// or https://")]).optional(),
})

export async function updateChurchInfo(_prev: ActionResultWithSuccess, formData: FormData): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate

  const parsed = ChurchInfoSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  const { churchName, churchAddress, churchABN, churchEmail, churchWebsite } = parsed.data

  const entries: { key: string; value: string }[] = [
    { key: "churchName", value: churchName },
    { key: "churchAddress", value: churchAddress },
    { key: "churchABN", value: churchABN },
  ]
  if (churchEmail !== undefined) entries.push({ key: "churchEmail", value: churchEmail })
  if (churchWebsite !== undefined) entries.push({ key: "churchWebsite", value: churchWebsite })

  // Enforce the allowlist as the single source of truth — no settings action writes a key outside it.
  for (const { key } of entries) {
    if (!ALLOWED_KEYS.has(key)) return { error: "Invalid setting key" }
  }

  const saveFailed = await saveSettingsAudited(gate.actor, entries)
  if (saveFailed) return saveFailed

  // updateTag (not SWR revalidateTag) so receipts/emails read the new details on
  // the very next request instead of one stale render.
  updateTag("church-settings")
  revalidatePath("/settings")
  return { success: "Church information saved" }
}

export async function getBirthdayTemplate(): Promise<BirthdayTemplate> {
  // Every "use server" export is client-callable; gate it. Called from
  // the settings page and birthday sends (both canEdit roles); a no-session or
  // read-only/teaching-role caller just gets the default template (AUD-1-11).
  const session = await auth()
  if (!session?.user || !canEdit(session.user.role)) return DEFAULT_BIRTHDAY_TEMPLATE
  try {
    const rows = await prisma.appSetting.findMany({
      where: { key: { in: ["birthdayEmailSubject", "birthdayEmailBody"] } },
    })
    const get = (key: string, fallback: string) => rows.find((r) => r.key === key)?.value || fallback
    return {
      subject: get("birthdayEmailSubject", DEFAULT_BIRTHDAY_TEMPLATE.subject),
      body: get("birthdayEmailBody", DEFAULT_BIRTHDAY_TEMPLATE.body),
    }
  } catch {
    return DEFAULT_BIRTHDAY_TEMPLATE
  }
}

const BirthdayTemplateSchema = z.object({
  birthdayEmailSubject: z.string().min(1, "Subject required").max(200),
  birthdayEmailBody: z.string().min(1, "Body required").max(5000),
})

/** Save the birthday email template. ADMIN; Celebrations must be on. */
export async function updateBirthdayTemplate(_prev: ActionResultWithSuccess, formData: FormData): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const off = await featureGuard("celebrations")
  if (off) return off

  const parsed = BirthdayTemplateSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  const entries = [
    { key: "birthdayEmailSubject", value: parsed.data.birthdayEmailSubject },
    { key: "birthdayEmailBody", value: parsed.data.birthdayEmailBody },
  ]
  for (const { key } of entries) {
    if (!ALLOWED_KEYS.has(key)) return { error: "Invalid setting key" }
  }

  const saveFailed = await saveSettingsAudited(gate.actor, entries)
  if (saveFailed) return saveFailed

  revalidatePath("/settings/email")
  return { success: "Birthday email template saved" }
}

/**
 * Sends the CURRENT (possibly unsaved) draft to the signed-in admin, rendered
 * with sample data — mirrors emailTemplates.ts::sendTestEmail. Never touches
 * members or their consent.
 */
export async function sendTestBirthdayEmail(draft: BirthdayTemplate): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const { session } = gate
  const off = await featureGuard("celebrations")
  if (off) return off
  if (!testSendAllowed(gate.actor)) return TEST_SEND_LIMITED

  const parsed = BirthdayTemplateSchema.safeParse({ birthdayEmailSubject: draft.subject, birthdayEmailBody: draft.body })
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  const { name: churchName } = await getChurchSettings()
  const { subject, html, text } = renderBirthdayEmail(
    { subject: parsed.data.birthdayEmailSubject, body: parsed.data.birthdayEmailBody },
    { firstName: "Sample Member", ...pronouns(null), churchName },
  )
  const recipient = await testSendRecipient(session)
  if ("error" in recipient) return recipient
  const { to } = recipient
  try {
    await sendEmail(to, `[TEST] ${subject}`, html, text, undefined, { alertOwner: false })
  } catch {
    return { error: "Failed to send test email — check email configuration" }
  }

  await logAudit(gate.actor, "BIRTHDAY_EMAIL_TEST_SENT", "AppSetting", undefined)
  return { success: `Test birthday email sent to ${to}` }
}

export async function getAnniversaryTemplate(): Promise<AnniversaryTemplate> {
  // Every "use server" export is client-callable; gate it. Called from
  // the settings page and anniversary sends (both canEdit roles); a no-session
  // or read-only/teaching-role caller just gets the default template (AUD-1-11).
  const session = await auth()
  if (!session?.user || !canEdit(session.user.role)) return DEFAULT_ANNIVERSARY_TEMPLATE
  try {
    const rows = await prisma.appSetting.findMany({
      where: { key: { in: ["anniversaryEmailSubject", "anniversaryEmailBody"] } },
    })
    const get = (key: string, fallback: string) => rows.find((r) => r.key === key)?.value || fallback
    return {
      subject: get("anniversaryEmailSubject", DEFAULT_ANNIVERSARY_TEMPLATE.subject),
      body: get("anniversaryEmailBody", DEFAULT_ANNIVERSARY_TEMPLATE.body),
    }
  } catch {
    return DEFAULT_ANNIVERSARY_TEMPLATE
  }
}

const AnniversaryTemplateSchema = z.object({
  anniversaryEmailSubject: z.string().min(1, "Subject required").max(200),
  anniversaryEmailBody: z.string().min(1, "Body required").max(5000),
})

/** Save the anniversary email template. ADMIN; Celebrations must be on. */
export async function updateAnniversaryTemplate(_prev: ActionResultWithSuccess, formData: FormData): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const off = await featureGuard("celebrations")
  if (off) return off

  const parsed = AnniversaryTemplateSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  const entries = [
    { key: "anniversaryEmailSubject", value: parsed.data.anniversaryEmailSubject },
    { key: "anniversaryEmailBody", value: parsed.data.anniversaryEmailBody },
  ]
  for (const { key } of entries) {
    if (!ALLOWED_KEYS.has(key)) return { error: "Invalid setting key" }
  }

  const saveFailed = await saveSettingsAudited(gate.actor, entries)
  if (saveFailed) return saveFailed

  revalidatePath("/settings/email")
  return { success: "Anniversary email template saved" }
}

/**
 * Sends the CURRENT (possibly unsaved) draft to the signed-in admin, rendered
 * with sample data — mirror of sendTestBirthdayEmail.
 */
export async function sendTestAnniversaryEmail(draft: AnniversaryTemplate): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const { session } = gate
  const off = await featureGuard("celebrations")
  if (off) return off
  if (!testSendAllowed(gate.actor)) return TEST_SEND_LIMITED

  const parsed = AnniversaryTemplateSchema.safeParse({ anniversaryEmailSubject: draft.subject, anniversaryEmailBody: draft.body })
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  const { name: churchName } = await getChurchSettings()
  const { subject, html, text } = renderAnniversaryEmail(
    { subject: parsed.data.anniversaryEmailSubject, body: parsed.data.anniversaryEmailBody },
    { names: "Alex & Sam Sample", years: "25", churchName },
  )
  const recipient = await testSendRecipient(session)
  if ("error" in recipient) return recipient
  const { to } = recipient
  try {
    await sendEmail(to, `[TEST] ${subject}`, html, text, undefined, { alertOwner: false })
  } catch {
    return { error: "Failed to send test email — check email configuration" }
  }

  await logAudit(gate.actor, "ANNIVERSARY_EMAIL_TEST_SENT", "AppSetting", undefined)
  return { success: `Test anniversary email sent to ${to}` }
}

export async function getAutoEmailFlags(): Promise<AutoEmailFlags> {
  // Every "use server" export is client-callable; gate it. The cron sweep
  // reads the flags via the auth-free readAutoEmailFlags directly — this gated
  // wrapper is for the settings page. A no-session caller reads both as off.
  const session = await auth()
  if (!session?.user || !canEdit(session.user.role)) return { birthday: false, anniversary: false }
  try {
    return await readAutoEmailFlags()
  } catch {
    return { birthday: false, anniversary: false }
  }
}

// Two independent auto-send toggles. Absent checkbox ⇒ off (HTML omits unchecked
// boxes), so read each key explicitly rather than trusting presence.
const AutoEmailSchema = z.object({
  autoBirthdayEmail: z.string().optional().transform((v) => v === "on" || v === "true"),
  autoAnniversaryEmail: z.string().optional().transform((v) => v === "on" || v === "true"),
  // Optional single-key mode: only this key is written, so a stale snapshot of
  // the other toggle (second tab / admin) can never overwrite it.
  only: z.enum(["autoBirthdayEmail", "autoAnniversaryEmail"]).optional(),
})

/** Result of {@link updateAutoEmailFlags}; `flags` carries the persisted values when a write failed part-way, so the UI can resync. */
export type AutoEmailResult = ({ error: string; flags?: AutoEmailFlags } | { success: string }) | undefined

/**
 * Turn the automatic birthday/anniversary emails on or off. ADMIN; Celebrations must be on.
 * Without `only` both keys are written (absent checkbox ⇒ off); with `only` just that key is.
 * If a write fails, the error result includes the persisted flags (when readable) to resync from.
 */
export async function updateAutoEmailFlags(_prev: ActionResultWithSuccess, formData: FormData): Promise<AutoEmailResult> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const off = await featureGuard("celebrations")
  if (off) return off

  const parsed = AutoEmailSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  const all = [
    { key: "autoBirthdayEmail", value: parsed.data.autoBirthdayEmail ? "true" : "false" },
    { key: "autoAnniversaryEmail", value: parsed.data.autoAnniversaryEmail ? "true" : "false" },
  ]
  const entries = parsed.data.only ? all.filter((e) => e.key === parsed.data.only) : all
  for (const { key } of entries) {
    if (!ALLOWED_KEYS.has(key)) return { error: "Invalid setting key" }
  }

  // allSettled, not all: wait for every write so the resync read below sees the final state.
  // One transaction per key: each key's SETTING_UPDATED audit row commits with its own upsert, so a
  // failed sibling write neither loses nor duplicates the audit row of one that committed.
  const userId = gate.actor
  const results = await Promise.allSettled(entries.map((e) => writeSettingsTx(userId, [e])))
  const saved = entries.filter((_, i) => results[i].status === "fulfilled")
  if (saved.length > 0) {
    revalidatePath("/settings/email")
  }
  if (saved.length < entries.length) {
    // Server-side trace of each failed write: setting key + error code only, never the raw
    // error (Prisma messages can echo query arguments).
    results.forEach((r, i) => {
      if (r.status !== "rejected") return
      const code = (r.reason as { code?: unknown })?.code ?? (r.reason as Error)?.name ?? "unknown"
      console.error(`updateAutoEmailFlags: failed to save ${entries[i].key} (${String(code)})`)
    })
    // One upsert may have committed while another failed: report what is actually stored.
    const flags = await readAutoEmailFlags().catch(() => undefined)
    // A rolled-back audit write (or serialization conflict) keeps its specific message.
    const mapped = results.flatMap((r) => (r.status === "rejected" ? [auditTxErrorResult(r.reason, "updateAutoEmailFlags", "Another change was in progress. Please try again.")] : [])).find((m) => m !== null)
    return { error: mapped?.error ?? "Could not save the automatic email setting", flags }
  }

  return { success: "Automated email settings saved" }
}

// Empty string clears the setting (auto-open then skips + banners). Otherwise a
// positive integer Person id; existence is verified before write.
const PettyCashCustodianSchema = z.object({
  custodianId: z
    .string()
    .refine((v) => v === "" || /^\d+$/.test(v), "Invalid custodian")
    .transform((v) => (v === "" ? ("" as const) : Number.parseInt(v, 10))),
})

/** Set the default petty cash custodian. ADMIN; Petty cash must be on. */
export async function updatePettyCashCustodian(_prev: ActionResultWithSuccess, formData: FormData): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const off = await featureGuard("pettyCash")
  if (off) return off

  const parsed = PettyCashCustodianSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  const value = parsed.data.custodianId
  if (value !== "") {
    // An archived person must not be assignable as custodian — mirrors
    // the createSession/updateSessionCustodian guard in pettyCashSession.ts.
    const person = await prisma.person.findFirst({ where: { id: value, archivedAt: null }, select: { id: true } })
    if (!person) return { error: "Selected person not found" }
  }

  const saveFailed = await runAuditedWrite("updatePettyCashCustodian", () => prisma.$transaction(async (tx) => {
    await tx.appSetting.upsert({
      where: { key: "pettyCashDefaultCustodianId" },
      create: { key: "pettyCashDefaultCustodianId", value: value === "" ? "" : String(value) },
      update: { value: value === "" ? "" : String(value) },
    })
    await logAuditGuardedTx(tx, gate.actor, "SETTING_UPDATED", "AppSetting", undefined, { key: "pettyCashDefaultCustodianId" })
  }))
  if (saveFailed) return saveFailed

  revalidatePath("/accounting/settings")
  revalidatePath("/accounting/petty-cash")
  return { success: "Default custodian saved" }
}

// Reader for the petty-cash page + ensureWeeklySession. Returns the configured
// Person id, or null when unset/blank/invalid or the caller cannot view accounting
// (AUD-1-11). Gated like the other readers.
export async function getPettyCashDefaultCustodianId(): Promise<number | null> {
  const session = await auth()
  if (!session?.user || !canViewAccounting(session.user.role)) return null
  try {
    const row = await prisma.appSetting.findUnique({ where: { key: "pettyCashDefaultCustodianId" } })
    if (!row || !/^\d+$/.test(row.value)) return null
    const id = Number.parseInt(row.value, 10)
    return id > 0 ? id : null
  } catch {
    return null
  }
}

const LetterSettingsSchema = z.object({
  bankGeneralBank: z.string().max(100),
  bankGeneralBsb: z.string().max(20),
  bankGeneralAccount: z.string().max(30),
  bankGeneralAccountName: z.string().max(120),
  bankBuildingBank: z.string().max(100),
  bankBuildingBsb: z.string().max(20),
  bankBuildingAccount: z.string().max(30),
  bankBuildingAccountName: z.string().max(120),
  letterSignerName: z.string().max(120),
  letterSignerTitle: z.string().max(120),
  letterIntro: z.string().max(4000),
  letterContributions: z.string().max(4000),
  letterClosing: z.string().max(4000),
  bankGeneralFundLabel: z.string().max(120),
  bankBuildingFundLabel: z.string().max(120),
})

/** Save the welcome letter templates and fund labels. ADMIN; Welcome letter must be on. */
export async function updateLetterSettings(
  _prev: ActionResultWithSuccess,
  formData: FormData
): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const off = await featureGuard("welcomeLetter")
  if (off) return off

  const parsed = LetterSettingsSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  const entries = Object.entries(parsed.data).map(([key, value]) => ({ key, value: value.trim() }))
  for (const { key } of entries) {
    if (!ALLOWED_KEYS.has(key)) return { error: "Invalid setting key" }
  }

  const saveFailed = await saveSettingsAudited(gate.actor, entries)
  if (saveFailed) return saveFailed

  // Immediate expiry — the next welcome-letter draft must use the copy just saved.
  updateTag("letter-settings")
  revalidatePath("/settings/members")
  return { success: "Welcome letter settings saved" }
}

const MembershipSettingsSchema = z.object({
  membershipParishFields: z.literal("on").optional(),
  membershipMinDues: z
    .string()
    .trim()
    .max(20)
    .refine(
      (v) => v === "" || (/^\d+(\.\d{1,2})?$/.test(v) && Number(v) <= 100_000),
      "Minimum dues must be a number between 0 and 100000 (max 2 decimals)"
    ),
  membershipHomeAddressLabel: z.string().trim().max(80, "Field labels must be 80 characters or fewer"),
  membershipArrivalDateLabel: z.string().trim().max(80, "Field labels must be 80 characters or fewer"),
})

/**
 * Membership toggles (OSS Phase 3 item 5). Not in ALLOWED_KEYS on purpose —
 * the generic upsertSetting path would otherwise write unvalidated values.
 */
export async function updateMembershipSettings(
  _prev: ActionResultWithSuccess,
  formData: FormData
): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const off = await featureGuard("memberships")
  if (off) return off

  const parsed = MembershipSettingsSchema.safeParse({
    membershipParishFields: formData.get("membershipParishFields") ?? undefined,
    membershipMinDues: formData.get("membershipMinDues") ?? "",
    membershipHomeAddressLabel: formData.get("membershipHomeAddressLabel") ?? "",
    membershipArrivalDateLabel: formData.get("membershipArrivalDateLabel") ?? "",
  })
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  const entries = [
    { key: "membershipParishFields", value: parsed.data.membershipParishFields ? "true" : "false" },
    { key: "membershipMinDues", value: parsed.data.membershipMinDues },
    { key: "membershipHomeAddressLabel", value: parsed.data.membershipHomeAddressLabel },
    { key: "membershipArrivalDateLabel", value: parsed.data.membershipArrivalDateLabel },
  ]
  const saveFailed = await saveSettingsAudited(gate.actor, entries)
  if (saveFailed) return saveFailed
  // updateTag (not SWR revalidateTag) — the submit action enforces minDues, so a
  // raised floor must apply to the very next application, not after a refresh.
  updateTag("membership-settings")
  revalidatePath("/settings/members")
  revalidatePath("/membershipform")
  return { success: "Membership settings saved" }
}
