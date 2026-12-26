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
  fundLabel: z.string().max(120, "Too long"),
  bank: z.string().max(100, "Too long"),
  bsb: z.string().max(20, "Too long"),
  account: z.string().max(30, "Too long"),
  accountName: z.string().max(120, "Too long"),
  taxDeductible: z.boolean(),
})

// Bounds mirror what buildWelcomeLetterModel can emit, not just stored limits:
// families have no write-side member cap (500 is a generous sanity ceiling), and
// templates (<=4000 chars) grow when {churchName} (<=200) is substituted.
const MAX_LETTER_MEMBERS = 500
const MAX_LETTER_BODY = 20000

/** Zod schema bounding every WelcomeLetterModel field before rendering/sending. */
export const ModelSchema = z.object({
  date: z.string().max(40, "Too long"),
  addresseeName: z.string().max(400, "Too long"),
  addressLines: z.array(z.string().max(500, "Too long")).max(10, "Too many entries"),
  greetingName: z.string().max(400, "Too long"),
  memberNo: z.string().max(50, "Too long").nullable(),
  includeTransfer: z.boolean(),
  transferChurch: z.string().max(400, "Too long"),
  members: z.array(z.string().max(400, "Too long")).max(MAX_LETTER_MEMBERS, "Too many entries"),
  bodyIntro: z.string().max(MAX_LETTER_BODY, "Too long"),
  contributionsIntro: z.string().max(MAX_LETTER_BODY, "Too long"),
  bodyClosing: z.string().max(MAX_LETTER_BODY, "Too long"),
  bankAccounts: z.array(BankAccountSchema).max(4, "Too many entries"),
  signerName: z.string().max(120, "Too long"),
  signerTitle: z.string().max(120, "Too long"),
  church: z.object({
    name: z.string().max(200, "Too long"),
    address: z.string().max(500, "Too long"),
    abn: z.string().max(40, "Too long"),
    email: z.string().max(255, "Too long"),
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
