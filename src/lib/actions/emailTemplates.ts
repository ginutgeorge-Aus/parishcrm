"use server"

import * as React from "react"
import { render } from "@react-email/render"
import { z } from "zod"
import { revalidatePath } from "next/cache"
import { prisma } from "@/lib/prisma"
import { requireRole, requireRoleOnly } from "@/lib/requireRole"
import { actorId } from "@/lib/actor"
import { testSendRecipient } from "@/lib/actorEmail"
import { isAdmin } from "@/lib/roleGuard"
import { logAudit } from "@/lib/audit"
import { logAuditGuardedTx, runAuditedWrite } from "@/lib/auditGuard"
import {
  DEFAULT_EMAIL_TEMPLATES,
  EMAIL_TEMPLATE_KEYS,
  applyVars,
  emailTemplateFeature,
  isVenueTemplateKey,
  type EmailTemplateKey,
  type EmailTemplateFields,
} from "@/lib/emailTemplates"
import { WelcomeEmail } from "@/lib/emails/WelcomeEmail"
import { FamilyUpdateInviteEmail } from "@/lib/emails/FamilyUpdateInviteEmail"
import { ReceiptEmail, type ReceiptData } from "@/lib/emails/ReceiptEmail"
import { DgrReceiptEmail } from "@/lib/emails/DgrReceiptEmail"
import { sendEmail } from "@/lib/email"
import { getChurchSettings } from "@/lib/churchSettings"
import { getReceiptSettings } from "@/lib/receiptSettings"
import type { ActionResultWithSuccess } from "./types"
import { rateLimit } from "@/lib/rateLimit"
import { assertNotDemo } from "@/lib/demoMode"
import { featureGuard } from "@/lib/featureFlags"
import { isVenueUsageEnabled } from "@/lib/venueUsageSettings"
import { buildBookingRequestEmail, buildRequestEmail } from "@/lib/venueUsage"

const SAMPLE_APP_URL = process.env.AUTH_URL ?? "https://app.example.com"

const KEY_SET = new Set<string>(EMAIL_TEMPLATE_KEYS)

const FieldsSchema = z.object({
  key: z.string().refine((k) => KEY_SET.has(k), "Invalid template"),
  subject: z.string().min(1, "Subject required").max(200, "Must be 200 characters or fewer"),
  intro: z.string().max(5000, "Must be 5,000 characters or fewer"),
  body: z.string().max(5000, "Must be 5,000 characters or fewer"),
  signoff: z.string().max(5000, "Must be 5,000 characters or fewer"),
})

function sampleVars(key: EmailTemplateKey, churchName: string): Record<string, string> {
  if (isVenueTemplateKey(key))
    return {
      venueName: "Example Hall",
      contactName: "Pat Example",
      churchName,
      month: "September 2026",
      dates: "- Sunday, 6 September: 5:00 PM – 8:30 PM (3.5 hours)",
      bookedDates: "- Sunday, 30 August: 5:00 PM – 8:30 PM (3.5 hours)",
      totalHours: "7 hours",
      senderName: "Sam Admin",
    }
  if (key === "welcome") return { name: "Jane Member", role: "OFFICE_ADMIN", churchName }
  if (key === "familyUpdate") return { familyName: "The Smith Family", churchName }
  if (key === "dgrReceipt")
    return { donorName: "Jane Member", receiptNo: "DGR-2025-001", fyLabel: "2024–25", churchName }
  return { churchName, transactionId: "1234", date: "01/07/2025" }
}

// Render a template with sample data for preview / test-send. Reads the
// configured church info (name/ABN/address/email) so an admin previews their
// own details, not brand-specific filler; unset fields fall back to obvious
// samples so the preview still looks complete.
async function renderTemplate(key: EmailTemplateKey, f: EmailTemplateFields): Promise<string> {
  const church = await getChurchSettings()
  const churchName = church.name
  const v = sampleVars(key, churchName)
  if (key === "welcome") {
    return render(
      React.createElement(WelcomeEmail, {
        setPasswordUrl: `${SAMPLE_APP_URL}/reset-password?token=SAMPLE`,
        helpUrl: `${SAMPLE_APP_URL}/help`,
        churchName,
        intro: applyVars(f.intro, v),
        body: applyVars(f.body, v),
        signoff: applyVars(f.signoff, v),
      }),
    )
  }
  if (key === "familyUpdate") {
    return render(
      React.createElement(FamilyUpdateInviteEmail, {
        updateUrl: `${SAMPLE_APP_URL}/family-update/SAMPLE`,
        churchName,
        intro: applyVars(f.intro, v),
        body: applyVars(f.body, v),
        signoff: applyVars(f.signoff, v),
      }),
    )
  }
  if (key === "dgrReceipt") {
    const receipt = await getReceiptSettings()
    return render(
      React.createElement(DgrReceiptEmail, {
        churchName,
        churchAbn: church.abn || "12 345 678 901",
        churchAddress: church.address || "123 Example St, Anytown",
        churchEmail: church.email || "church@example.com",
        receiptNo: "DGR-2025-001",
        fyLabel: "2024–25",
        issueDate: "01-07-2025",
        documentTitle: receipt.documentTitle,
        totalLabel: "$1,250.00",
        totalDonationsLabel: receipt.totalLabel,
        coveredPeriod: "This receipt covers tax-deductible gifts received between 1 July 2024 and 30 June 2025.",
        intro: applyVars(f.intro, v),
        body: applyVars(f.body, v),
        signoff: applyVars(f.signoff, v),
      }),
    )
  }
  if (isVenueTemplateKey(key)) {
    const sample = [
      { date: new Date("2026-09-06T00:00:00Z"), startTime: "17:00", endTime: "20:30", status: "CONFIRMED" as const },
      { date: new Date("2026-09-13T00:00:00Z"), startTime: "17:00", endTime: "20:30", status: "CONFIRMED" as const },
    ]
    const common = { churchName, venueName: "Example Hall", contactName: "Pat Example", senderName: "Sam Admin" }
    return key === "venueInvoiceRequest"
      ? buildRequestEmail({ ...common, month: "2026-09", rows: sample, template: f }).html
      : buildBookingRequestEmail({
          ...common,
          requested: sample,
          booked: [{ ...sample[0], date: new Date("2026-08-30T00:00:00Z") }],
          template: f,
        }).html
  }
  const data: ReceiptData = {
    transactionId: 1234,
    date: "01/07/2025",
    description: "Sunday offering",
    amount: "$100.00",
    type: "INCOME",
    account: "General Offerings",
    churchName,
    churchAddress: "123 Example St, Anytown",
    churchAbn: "12 345 678 901",
    churchEmail: "church@example.com",
  }
  return render(
    React.createElement(ReceiptEmail, {
      data,
      intro: applyVars(f.intro, v),
      signoff: applyVars(f.signoff, v),
    }),
  )
}

/**
 * Off-message while the feature owning `key` is off (familyUpdate, receipt,
 * dgrReceipt) or the venue feature is off (venue templates); null for core templates. Call after assertNotDemo and the auth +
 * role check, so a non-admin never triggers the settings read.
 * @param key template key from the caller
 */
async function templateFeatureGuard(key: unknown): Promise<{ error: string } | null> {
  if (typeof key === "string" && isVenueTemplateKey(key) && !(await isVenueUsageEnabled())) {
    return { error: "Venue usage is not enabled" }
  }
  const feature = typeof key === "string" ? emailTemplateFeature(key) : undefined
  return feature ? featureGuard(feature) : null
}

/** Save a template from the Settings form. ADMIN; blocked in demo mode and while its feature is off. */
export async function updateEmailTemplate(_prev: ActionResultWithSuccess, formData: FormData): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const off = await templateFeatureGuard(formData.get("key"))
  if (off) return off
  const parsed = FieldsSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { error: parsed.error.issues[0].message }
  const { key, subject, intro, body, signoff } = parsed.data
  const updatedBy = gate.actor
  const failed = await runAuditedWrite("updateEmailTemplate", () => prisma.$transaction(async (tx) => {
    await tx.emailTemplate.upsert({
      where: { key },
      create: { key, subject, intro, body, signoff, updatedBy },
      update: { subject, intro, body, signoff, updatedBy },
    })
    // Log the key only — template values can be long; never log raw values.
    await logAuditGuardedTx(tx, updatedBy, "SETTING_UPDATED", "EmailTemplate", undefined, { template: key })
  }))
  if (failed) return failed
  revalidatePath("/settings/email")
  return { success: "Template saved" }
}

/** Reset a template to its default. ADMIN; blocked in demo mode and while its feature is off. */
export async function resetEmailTemplate(key: EmailTemplateKey): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const off = await templateFeatureGuard(key)
  if (off) return off
  if (!KEY_SET.has(key)) return { error: "Invalid template" }
  const updatedBy = gate.actor
  // AUD-5-46: delete the row (not a copy of today's defaults) so later improvements to the default still reach it.
  const failed = await runAuditedWrite("resetEmailTemplate", () => prisma.$transaction(async (tx) => {
    await tx.emailTemplate.deleteMany({ where: { key } })
    await logAuditGuardedTx(tx, updatedBy, "SETTING_UPDATED", "EmailTemplate", undefined, { template: key, reset: true })
  }))
  if (failed) return failed
  revalidatePath("/settings/email")
  return { success: "Template reset to default" }
}

/** Render a draft with sample data. ADMIN; refused while the template's feature is off. */
export async function previewEmailTemplate(
  key: EmailTemplateKey,
  draft: EmailTemplateFields,
): Promise<{ html: string } | { error: string }> {
  const gate = await requireRoleOnly(isAdmin)
  if ("error" in gate) return gate
  const off = await templateFeatureGuard(key)
  if (off) return off
  const parsed = FieldsSchema.safeParse({ key, ...draft })
  if (!parsed.success) return { error: parsed.error.issues[0].message }
  return { html: await renderTemplate(key, draft) }
}

/** Send a draft to the signed-in admin. ADMIN; blocked in demo mode and while the template's feature is off. */
export async function sendTestEmail(key: EmailTemplateKey, draft: EmailTemplateFields): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRoleOnly(isAdmin)
  if ("error" in gate) return gate
  const { session } = gate
  const off = await templateFeatureGuard(key)
  if (off) return off
  const parsed = FieldsSchema.safeParse({ key, ...draft })
  if (!parsed.success) return { error: parsed.error.issues[0].message }
  const html = await renderTemplate(key, draft)
  const { name: churchName } = await getChurchSettings()
  const v = sampleVars(key, churchName)
  const recipient = await testSendRecipient(session)
  if ("error" in recipient) return recipient
  const { to } = recipient
  // AUD-5-47: per-admin throttle, 5 test emails a minute.
  if (!await rateLimit(`test-email:${actorId(session)}`, 5, 60_000)) return { error: "Too many test emails. Wait a minute and try again." }
  try {
    await sendEmail(to, `[TEST] ${applyVars(draft.subject, v)}`, html, html.replace(/<[^>]+>/g, " "), undefined, { alertOwner: false })
  } catch {
    return { error: "Failed to send test email — check email configuration" }
  }
  // Audit-only event (email send, no DB mutation), so logAudit stays.
  await logAudit(actorId(session), "EMAIL_TEMPLATE_TEST_SENT", "EmailTemplate", undefined, { template: key })
  return { success: `Test email sent to ${to}` }
}
