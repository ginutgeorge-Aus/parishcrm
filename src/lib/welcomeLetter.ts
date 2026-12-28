import { z } from "zod"
import type { BankAccount, LetterSettings } from "@/lib/letterSettings"

export type WelcomeLetterModel = {
  date: string
  addresseeName: string
  addressLines: string[]
  greetingName: string
  memberNo: string | null
  includeTransfer: boolean
  transferChurch: string
  members: string[]
  bodyIntro: string
  contributionsIntro: string
  bodyClosing: string
  bankAccounts: BankAccount[]
  signerName: string
  signerTitle: string
  church: { name: string; address: string; abn: string; email: string }
}

// Bound every field before it reaches pdfkit — any canEdit user can POST here,
// so an unbounded/malformed payload must not throw a 500 or render a huge PDF.
const BankAccountSchema = z.object({
  fundLabel: z.string().max(120, "Must be 120 characters or fewer"),
  bank: z.string().max(100, "Must be 100 characters or fewer"),
  bsb: z.string().max(20, "Must be 20 characters or fewer"),
  account: z.string().max(30, "Must be 30 characters or fewer"),
  accountName: z.string().max(120, "Must be 120 characters or fewer"),
  taxDeductible: z.boolean(),
})

// Bounds mirror what buildWelcomeLetterModel can emit, not just stored limits:
// families have no write-side member cap (500 is a generous sanity ceiling), and
// templates (<=4000 chars) grow when {churchName} (<=200) is substituted.
const MAX_LETTER_MEMBERS = 500
const MAX_LETTER_BODY = 20000

/** Zod schema bounding every WelcomeLetterModel field before rendering/sending. */
export const ModelSchema = z.object({
  date: z.string().max(40, "Must be 40 characters or fewer"),
  addresseeName: z.string().max(400, "Must be 400 characters or fewer"),
  addressLines: z.array(z.string().max(500, "Must be 500 characters or fewer")).max(10, "Must have 10 entries or fewer"),
  greetingName: z.string().max(400, "Must be 400 characters or fewer"),
  memberNo: z.string().max(50, "Must be 50 characters or fewer").nullable(),
  includeTransfer: z.boolean(),
  transferChurch: z.string().max(400, "Must be 400 characters or fewer"),
  members: z.array(z.string().max(400, "Must be 400 characters or fewer")).max(MAX_LETTER_MEMBERS, `Must have ${MAX_LETTER_MEMBERS} entries or fewer`),
  bodyIntro: z.string().max(MAX_LETTER_BODY, `Must be ${MAX_LETTER_BODY} characters or fewer`),
  contributionsIntro: z.string().max(MAX_LETTER_BODY, `Must be ${MAX_LETTER_BODY} characters or fewer`),
  bodyClosing: z.string().max(MAX_LETTER_BODY, `Must be ${MAX_LETTER_BODY} characters or fewer`),
  bankAccounts: z.array(BankAccountSchema).max(4, "Must have 4 entries or fewer"),
  signerName: z.string().max(120, "Must be 120 characters or fewer"),
  signerTitle: z.string().max(120, "Must be 120 characters or fewer"),
  church: z.object({
    name: z.string().max(200, "Must be 200 characters or fewer"),
    address: z.string().max(500, "Must be 500 characters or fewer"),
    abn: z.string().max(40, "Must be 40 characters or fewer"),
    email: z.string().max(255, "Must be 255 characters or fewer"),
  }),
})

type NameParts = {
  title: string | null
  firstName: string
  middleName: string | null
  lastName: string
  suffix: string | null
  motherParish?: string | null
}

export type BuildInput = {
  family: { memberNo: string | null; address: string | null; suburb: string | null; state: string | null; postcode: string | null }
  members: NameParts[] // pre-ordered by role asc (HEAD first)
  settings: LetterSettings
  church: { name: string; address: string; abn: string; email: string }
  today: string
  parishFields: boolean
}

export function fullName(p: NameParts): string {
  return [p.title, p.firstName, p.middleName, p.lastName, p.suffix].filter(Boolean).join(" ")
}

/** Max recipients per send; larger selections are rejected, never truncated. */
export const MAX_WELCOME_RECIPIENTS = 20

export const DEFAULT_INTRO =
  "On behalf of everyone at {churchName}, we warmly welcome you and your family.\n\nWe pray that {churchName} will be a place where your family grows in faith and experiences Christian fellowship. We encourage you to take part in our worship services and church activities."

export const DEFAULT_CONTRIBUTIONS =
  "We kindly request that your regular contributions and other donations be made by bank transfer using the church account details below."

export const DEFAULT_CLOSING =
  "Once again, we extend our heartfelt welcome to your family. May God richly bless you, guide you, and use you in His service as part of our church family."

// Only the known placeholders are substituted; any other {token} is left as-is
// so an admin typo is visible in the draft rather than silently blanked.
export function fillTemplate(tpl: string, vars: { churchName: string; memberNo: string }): string {
  return tpl.replace(/\{(churchName|memberNo)\}/g, (_, k: "churchName" | "memberNo") => vars[k])
}

// Intro = template paragraphs with the generated enrol/transfer sentence
// inserted after the first paragraph (its position in the original letter).
function buildIntro(template: string, churchName: string, includeTransfer: boolean, transferChurch: string, memberNo: string): string {
  const paras = fillTemplate(template.trim() || DEFAULT_INTRO, { churchName, memberNo }).split(/\n\s*\n/)
  const enrolNo = memberNo ? ` as Membership No. ${memberNo}` : ""
  const enrol = includeTransfer
    ? `We are pleased to receive your transfer letter from ${transferChurch}, and your family has been enrolled as members${enrolNo}.`
    : `Your family has been enrolled as members${enrolNo}.`
  paras.splice(1, 0, enrol)
  return paras.join("\n\n")
}

export function buildWelcomeLetterModel(input: BuildInput): WelcomeLetterModel {
  const { family, members, settings, church, today, parishFields } = input
  const head = members[0]
  const includeTransfer = parishFields && members.some((m) => m.motherParish?.trim())
  const transferChurch = members.find((m) => m.motherParish?.trim())?.motherParish?.trim() ?? ""

  const memberNo = family.memberNo?.trim() ?? ""

  const cityLine = [family.suburb, family.state, family.postcode].filter(Boolean).join(" ")
  const addressLines = [family.address, cityLine].filter((l): l is string => !!l && l.trim().length > 0)

  const addresseeName = head
    ? `${[head.title, head.firstName, head.lastName].filter(Boolean).join(" ")} & Family`
    : ""

  return {
    date: today,
    addresseeName,
    addressLines,
    greetingName: head ? fullName(head) : "",
    memberNo: family.memberNo,
    includeTransfer,
    transferChurch,
    members: members.map(fullName),
    bodyIntro: buildIntro(settings.introTemplate, church.name, includeTransfer, transferChurch, memberNo),
    contributionsIntro: fillTemplate(settings.contributionsTemplate.trim() || DEFAULT_CONTRIBUTIONS, { churchName: church.name, memberNo }),
    bodyClosing: fillTemplate(settings.closingTemplate.trim() || DEFAULT_CLOSING, { churchName: church.name, memberNo }),
    bankAccounts: [settings.general, settings.building],
    signerName: settings.signerName,
    signerTitle: settings.signerTitle,
    church,
  }
}
