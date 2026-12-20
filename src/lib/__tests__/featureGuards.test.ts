/** @jest-environment node */
import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import { FEATURE_KEYS, featureDef, type FeatureKey } from "@/lib/features"
import { FEATURE_ROUTES, featuresForPath } from "@/lib/featureRoutes"

// Static coverage: every route segment and Server Action owned by a feature
// must check that feature, so turning it off blocks it (not just hides it).
// New files under these areas need an entry here.

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), "utf8")

// Segment layout → feature.
const GUARDED_LAYOUTS: Record<string, string> = {
  "src/app/(dashboard)/events/layout.tsx": "events",
  "src/app/(public)/e/[slug]/crew/layout.tsx": "events",
  "src/app/(print)/events/layout.tsx": "events",
  "src/app/(dashboard)/memberships/layout.tsx": "memberships",
  "src/app/(print)/memberships/layout.tsx": "memberships",
  "src/app/(public)/membershipform/layout.tsx": "memberships",
  "src/app/(public)/sundayschoolform/page.tsx": "sundaySchoolRegistration", // page, not layout: the success page must outlive a flag flip
  "src/app/(dashboard)/sunday-school/registrations/layout.tsx": "sundaySchoolRegistration",
  "src/app/(print)/accounting/layout.tsx": "accounting",
  "src/app/(print)/petty-cash/layout.tsx": "pettyCash",
  "src/app/(dashboard)/sunday-school/layout.tsx": "sundaySchool",
  "src/app/(organiser)/my-classes/layout.tsx": "sundaySchool",
  "src/app/(dashboard)/welcome-letter/layout.tsx": "welcomeLetter",
  "src/app/(dashboard)/people/clearances/layout.tsx": "clearances",
  "src/app/(dashboard)/people/birthdays/layout.tsx": "celebrations",
  "src/app/(dashboard)/people/anniversaries/layout.tsx": "celebrations",
  "src/app/(dashboard)/families/updates/layout.tsx": "familyUpdates",
  "src/app/(dashboard)/families/[id]/giving/layout.tsx": "accounting",
  "src/app/(public)/family/layout.tsx": "familyUpdates",
  "src/app/(dashboard)/accounting/layout.tsx": "accounting",
  "src/app/(dashboard)/accounting/reconciliation/layout.tsx": "reconciliation",
  "src/app/(dashboard)/accounting/reports/reconciliation/layout.tsx": "reconciliation",
  "src/app/(dashboard)/accounting/import/layout.tsx": "bankImport",
  "src/app/(dashboard)/accounting/petty-cash/layout.tsx": "pettyCash",
  "src/app/(dashboard)/accounting/dues/layout.tsx": "dues",
  "src/app/(dashboard)/accounting/send-receipts/layout.tsx": "receipts",
  "src/app/(dashboard)/accounting/receipt-audit/layout.tsx": "receipts",
  "src/app/(dashboard)/accounting/dgr-receipts/layout.tsx": "dgrReceipts",
  "src/app/(dashboard)/accounting/giving-statements/layout.tsx": "receipts",
  "src/app/(dashboard)/accounting/invoices/layout.tsx": "invoices",
  "src/app/(dashboard)/accounting/customers/layout.tsx": "invoices",
  "src/app/(dashboard)/accounting/budget/layout.tsx": "budget",
  "src/app/(dashboard)/accounting/reports/budget-vs-actual/layout.tsx": "budget",
}

// Action file → feature. Every exported async function must call
// featureGuard(key) or assertFeature(key) (the throwing form, for readers
// whose result has no `{ error }` shape).
const GUARDED_ACTIONS: Record<string, string> = {
  "src/lib/actions/event.ts": "events",
  "src/lib/actions/registration.ts": "events",
  "src/lib/actions/waitlist.ts": "events",
  "src/lib/actions/eventCheckout.ts": "events",
  "src/lib/actions/eventAccess.ts": "events",
  "src/lib/actions/eventManaged.ts": "events",
  "src/lib/actions/fundraiser.ts": "events",
  "src/lib/actions/membership.ts": "memberships",
  "src/lib/actions/sundaySchool.ts": "sundaySchool",
  "src/lib/actions/sundaySchoolAttendance.ts": "sundaySchool",
  "src/lib/actions/sundaySchoolExam.ts": "sundaySchool",
  "src/lib/actions/sundaySchoolImport.ts": "sundaySchool",
  "src/lib/actions/sundaySchoolMessage.ts": "sundaySchool",
  "src/lib/actions/sundaySchoolTeacherLink.ts": "sundaySchool",
  "src/lib/actions/sundaySchoolRegistration.ts": "sundaySchoolRegistration",
  "src/lib/actions/clearance.ts": "clearances",
  "src/lib/actions/familyUpdate.ts": "familyUpdates",
  "src/lib/actions/birthday.ts": "celebrations",
  "src/lib/actions/anniversary.ts": "celebrations",
  "src/lib/actions/reconciliation.ts": "reconciliation",
  "src/lib/actions/transactionReconcile.ts": "reconciliation",
  "src/lib/actions/invoice.ts": "invoices",
  "src/lib/actions/invoiceSend.ts": "invoices",
  "src/lib/actions/invoiceVoid.ts": "invoices",
  "src/lib/actions/invoicePayment.ts": "invoices",
  "src/lib/actions/invoiceSettings.ts": "invoices",
  "src/lib/actions/customer.ts": "invoices",
  "src/lib/actions/welcomeLetter.ts": "welcomeLetter",
  "src/lib/actions/dgrReceipt.ts": "dgrReceipts",
  "src/lib/actions/givingStatement.ts": "receipts",
  "src/lib/actions/receipt.ts": "receipts",
  "src/lib/actions/receiptSettings.ts": "receipts",
  "src/lib/actions/pettyCashExpense.ts": "pettyCash",
  "src/lib/actions/pettyCashImport.ts": "pettyCash",
  "src/lib/actions/pettyCashReceipt.ts": "pettyCash",
  "src/lib/actions/pettyCashSession.ts": "pettyCash",
  "src/lib/actions/pettyCashTransfer.ts": "pettyCash",
  "src/lib/actions/budget.ts": "budget",
  "src/lib/actions/transaction.ts": "accounting",
  "src/lib/actions/transactionAttachment.ts": "accounting",
  "src/lib/actions/account.ts": "accounting",
  "src/lib/actions/accountGroup.ts": "accounting",
  "src/lib/actions/fund.ts": "accounting",
  "src/lib/actions/paymentAccount.ts": "accounting",
  "src/lib/actions/accountingSettings.ts": "accounting",
  "src/lib/actions/bankImport.ts": "bankImport",
}

// Exports deliberately left ungated, with the reason.
const EXEMPT: Record<string, string[]> = {
  // Organiser picker, also used by Sunday School class pages.
  "src/lib/actions/eventAccess.ts": ["listAssignableOrganisers"],
}

// API route → feature. Every handler 404s (or, for cron, skips) while off.
const GUARDED_ROUTES: Record<string, string> = {
  "src/app/api/events/[slug]/register/route.ts": "events",
  "src/app/api/events/[slug]/waitlist/route.ts": "events",
  "src/app/api/events/[slug]/export-csv/route.ts": "events",
  "src/app/api/event-exports/[id]/csv/route.ts": "events",
  "src/app/api/events/[slug]/image/[kind]/route.ts": "events",
  "src/app/api/sunday-school/[id]/export/route.ts": "sundaySchool",
  "src/app/api/welcome-letter/preview/route.ts": "welcomeLetter",
  "src/app/api/clearances/export/route.ts": "clearances",
  "src/app/api/sunday-school/[id]/roster/route.ts": "sundaySchool",
  "src/app/api/people/[id]/clearances/[clearanceId]/route.ts": "clearances",
  "src/app/api/import/bank-statement/route.ts": "bankImport",
  "src/app/api/import/bank-statement/confirm/route.ts": "bankImport",
  "src/app/api/accounting/reports/general-ledger/export-csv/route.ts": "accounting",
  "src/app/api/accounting/reports/trial-balance/export-csv/route.ts": "accounting",
  "src/app/api/accounting/reports/balance-sheet/export-csv/route.ts": "accounting",
  "src/app/api/accounting/reports/cash-flow/export-csv/route.ts": "accounting",
  "src/app/api/accounting/reports/giving-summary/export-csv/route.ts": "accounting",
  "src/app/api/accounting/reports/budget-vs-actual/export-csv/route.ts": "budget",
  "src/app/api/accounting/transactions/export-csv/route.ts": "accounting",
  "src/app/api/accounting/transactions/[id]/attachments/[attachmentId]/route.ts": "accounting",
  "src/app/api/cron/send-reminders/route.ts": "events",
  "src/app/api/cron/send-celebrations/route.ts": "celebrations",
  "src/app/api/cron/send-clearance-digest/route.ts": "clearances",
  "src/app/api/sunday-school/[id]/badges/route.ts": "sundaySchool",
  // Route handlers inside gated page segments: a segment layout never wraps a route.ts.
  "src/app/(dashboard)/accounting/dgr-receipts/[id]/pdf/route.ts": "dgrReceipts",
  "src/app/(dashboard)/accounting/giving-statements/[familyId]/pdf/route.ts": "receipts",
  "src/app/(dashboard)/accounting/invoices/[id]/pdf/route.ts": "invoices",
}

// API routes deliberately not owned by an optional feature, with the reason.
// Every src/app/api route.ts must be in GUARDED_ROUTES or here, so a new
// feature-owned handler can't ship unguarded by omission.
const EXEMPT_API_ROUTES: Record<string, string> = {
  "src/app/api/auth/[...nextauth]/route.ts": "core: NextAuth sign-in/session endpoints",
  "src/app/api/branding/[slot]/route.ts": "core: public church logo/branding images",
  "src/app/api/health/route.ts": "core: uptime/health probe",
  "src/app/api/cron/error-issues/route.ts": "core: error digest, not feature-owned",
  "src/app/api/cron/send-group-messages/route.ts": "core: group email retry (#657), groups has no feature flag",
  "src/app/api/cron/send-ss-messages/route.ts": "an already-queued parent email must finish even if Sunday School is turned off (like the in-app ssMessages job)",
  "src/app/api/cron/sweep-checkouts/route.ts": "in-flight payments must settle while events is off",
  "src/app/api/stripe/webhook/route.ts": "in-flight payments must settle while events is off",
  "src/app/api/import/families/route.ts": "core: family CSV import (admin only)",
  "src/app/api/import/families/check/route.ts": "core: family CSV import dry run (admin only)",
  "src/app/api/people/export/route.ts": "core: people CSV export (admin only)",
  "src/app/api/people/[id]/export/route.ts": "core: single person data export (admin only)",
  "src/app/api/groups/[id]/export-csv/route.ts": "core: group member CSV (canViewGroups), groups has no feature flag",
  "src/app/api/roster/feed/[token]/route.ts": "core: personal roster .ics feed (secret token), roster has no feature flag",
}

/**
 * Every route.ts under `dir`, as repo-relative paths.
 * @param dir repo-relative directory to walk
 */
const walkRoutes = (dir: string): string[] =>
  fs.readdirSync(path.join(process.cwd(), dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walkRoutes(`${dir}/${e.name}`) : e.name === "route.ts" ? [`${dir}/${e.name}`] : [])

it("every src/app/api route.ts is guarded or explicitly exempt (with a reason)", () => {
  const unmapped = walkRoutes("src/app/api").filter((f) => !(f in GUARDED_ROUTES) && !(f in EXEMPT_API_ROUTES))
  expect(unmapped).toEqual([])
  for (const reason of Object.values(EXEMPT_API_ROUTES)) expect(reason.trim().length).toBeGreaterThan(0)
})

it("no GUARDED_ROUTES or EXEMPT_API_ROUTES entry is stale or double-listed", () => {
  const missing = [...Object.keys(GUARDED_ROUTES), ...Object.keys(EXEMPT_API_ROUTES)]
    .filter((f) => !fs.existsSync(path.join(process.cwd(), f)))
  expect(missing).toEqual([])
  expect(Object.keys(EXEMPT_API_ROUTES).filter((f) => f in GUARDED_ROUTES)).toEqual([])
})

it("every route.ts inside a gated segment is itself gated", () => {
  const walk = (dir: string): string[] =>
    fs.readdirSync(path.join(process.cwd(), dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(`${dir}/${e.name}`) : e.name === "route.ts" ? [`${dir}/${e.name}`] : [])
  const segments = Object.keys(GUARDED_LAYOUTS).map((f) => path.dirname(f))
  const ungated = segments.flatMap(walk).filter((f) => !(f in GUARDED_ROUTES))
  expect([...new Set(ungated)]).toEqual([])
})

it.each(Object.entries(GUARDED_ROUTES))("%s: every handler gates %s", (file, key) => {
  const src = read(file)
  const handlers = src.match(/^export async function (GET|POST|PUT|PATCH|DELETE)\(/gm) ?? []
  expect(handlers.length).toBeGreaterThan(0)
  const gates = src.match(new RegExp(`(featureNotFound\\("${key}"\\)|cronFeatureSkip\\([^)]*\\), "${key}"\\))`, "g")) ?? []
  expect(gates.length).toBeGreaterThanOrEqual(handlers.length)
})

it("the Stripe webhook and checkout sweep stay ungated (in-flight payments must settle)", () => {
  for (const f of ["src/app/api/stripe/webhook/route.ts", "src/app/api/cron/sweep-checkouts/route.ts"]) {
    expect(read(f)).not.toMatch(/featureNotFound|cronFeatureSkip|isFeatureOn/)
  }
})

it("maps only known feature keys", () => {
  // GUARDED_PAGES / NON_LAYOUT_GATES are declared below; test bodies run after module load.
  for (const key of [GUARDED_LAYOUTS, GUARDED_ACTIONS, GUARDED_ROUTES, GUARDED_PAGES, NON_LAYOUT_GATES].flatMap(Object.values)) {
    expect(FEATURE_KEYS).toContain(key)
  }
})

// Pages gated in the page itself (a layout would also block a sibling that
// must stay reachable, e.g. the public event success page after payment).
const GUARDED_PAGES: Record<string, string> = {
  "src/app/(public)/e/[slug]/page.tsx": "events",
}

it.each(Object.entries(GUARDED_PAGES))("%s calls requireFeature(%s)", (file, key) => {
  expect(read(file)).toContain(`await requireFeature("${key}")`)
})

it("the organiser home (/my-events) gates on events without a 404 dead end", () => {
  // Organisers land here (middleware); its own test covers redirect/notice.
  // Layout and page share one fallback: client navigation back to /my-events
  // re-renders only the page.
  for (const f of ["layout.tsx", "page.tsx"]) {
    const src = read(`src/app/(organiser)/my-events/${f}`)
    expect(src).toContain("eventsOffFallback()")
    expect(src).not.toMatch(/requireFeature\(/)
  }
  expect(read("src/app/(organiser)/my-events/eventsOffFallback.tsx")).toContain('features.has("events")')
})

it("the public event success page stays reachable (in-flight payments must show their confirmation)", () => {
  for (const f of ["src/app/(public)/e/layout.tsx", "src/app/(public)/e/[slug]/layout.tsx"]) {
    expect(() => fs.statSync(path.join(process.cwd(), f))).toThrow(expect.objectContaining({ code: "ENOENT" }))
  }
  expect(read("src/app/(public)/e/[slug]/success/page.tsx")).not.toMatch(/requireFeature/)
})

/**
 * Public URL a segment layout serves: /src/app/(group)/a/[id]/b/layout.tsx -> /a/x/b
 * (groups dropped, params filled).
 * @param file layout path
 */
const layoutUrl = (file: string): string =>
  path.dirname(file).replace(/^src\/app/, "").replace(/\/\([^/]+\)/g, "").replace(/\[[^\]]+\]/g, "x")

it.each(Object.entries(GUARDED_LAYOUTS))("%s is also gated by the middleware route map (%s)", (file, key) => {
  expect(featuresForPath(layoutUrl(file))).toContain(key)
})

// Gates enforced outside a layout's requireFeature, by exact file -> feature.
// /my-events/* runs eventsOffFallback in its layout (a notice/redirect, not a 404).
// Each page needs its own entry: a new page under /my-events is not covered by default.
const NON_LAYOUT_GATES: Record<string, string> = {
  "src/app/(organiser)/my-events/[id]/registrations/page.tsx": "events",
  "src/app/(organiser)/my-events/[id]/check-in/page.tsx": "events",
  "src/app/(organiser)/my-events/[id]/edit/page.tsx": "events",
}

it.each(Object.keys(NON_LAYOUT_GATES))("%s (non-layout gate) exists", (file) => {
  expect(fs.existsSync(path.join(process.cwd(), file))).toBe(true)
})

it.each(FEATURE_ROUTES.map((r) => [String(r.match), r] as const))(
  "middleware rule %s is backed by a guarded layout (a stale or mistyped prefix would 404 a live route)", (_name, rule) => {
    const urls = [...Object.entries(GUARDED_LAYOUTS).map(([f, k]) => [layoutUrl(f), k] as const), ...Object.entries(NON_LAYOUT_GATES).map(([f, k]) => [layoutUrl(f), k] as const)]
    expect(urls.some(([url, key]) => key === rule.feature && rule.match.test(url))).toBe(true)
  })

it.each(Object.entries(GUARDED_LAYOUTS))("%s calls requireFeature(%s)", (file, key) => {
  expect(read(file)).toContain(`await requireFeature("${key}")`)
})

// Module-private guard helpers that run assertNotDemo, auth, then the feature
// check, so an action calling one is gated. Each helper must itself guard (tested below).
const GUARD_HELPERS: Record<string, string[]> = {
  "src/lib/actions/sundaySchool.ts": ["editor", "editableClass"],
  "src/lib/actions/sundaySchoolAttendance.ts": ["rollGuard", "markerGuard"],
  "src/lib/actions/sundaySchoolExam.ts": ["examPreamble", "examClassGuard", "examGuard"],
  "src/lib/actions/invoiceSend.ts": ["sendInvoiceGuarded"],
  "src/lib/actions/fundraiser.ts": ["guardManage"],
}

it.each(Object.entries(GUARD_HELPERS).flatMap(([file, fns]) => fns.map((fn) => [file, fn])))(
  "%s: guard helper %s checks the feature (directly or via another helper)", (file, fn) => {
    const src = read(file)
    const start = src.indexOf(`async function ${fn}(`)
    expect(start).toBeGreaterThan(-1)
    const next = src.slice(start + 1).search(/\n(?:export )?(?:async )?function /)
    expect(guards(src.slice(start, next === -1 ? undefined : start + 1 + next), GUARDED_ACTIONS[file], file)).toBe(true)
  })

it.each(Object.entries(GUARDED_ACTIONS))("%s: every exported action guards %s", (file, key) => {
  const src = read(file)
  const starts = [...src.matchAll(/^export async function (\w+)/gm)]
  expect(starts.length).toBeGreaterThan(0) // a mapped file with no actions is a stale entry
  const unguarded = starts
    .filter((m, i) => {
      if (EXEMPT[file]?.includes(m[1])) return false
      return !guards(src.slice(m.index, starts[i + 1]?.index ?? src.length), key, file)
    })
    .map((m) => m[1])
  expect(unguarded).toEqual([])
})

/**
 * True when a function body checks `key` (single, any-of, or throwing form),
 * or calls one of the file's GUARD_HELPERS.
 * @param body function source
 * @param key feature key
 * @param file source file, for its guard helpers
 */
function guards(body: string, key: string, file?: string): boolean {
  return body.includes(`featureGuard("${key}")`)
    // guardedAction (src/lib/guardedAction.ts) checks `feature` itself, after auth + role.
    || wrapperFeature(body) === key
    || body.includes(`assertFeature("${key}")`)
    || new RegExp(`featureGuardAny\\(\\[[^\\]]*"${key}"`).test(body)
    || (file !== undefined && (GUARD_HELPERS[file] ?? []).some((h) => new RegExp(`(?:await|return) ${h}\\(`).test(body)))
}

/**
 * The `feature` key an exported action passes to `guardedAction` (src/lib/guardedAction.ts) when its
 * only statement is `return guardedAction({ feature: "<key>", ... }, ...)`; else null. Parsed with the
 * TypeScript AST (like `wrapperGuard` in roleMatrix.test.ts), so nested braces in the spec cannot fool it.
 * @param body source of one exported function
 */
function wrapperFeature(body: string): string | null {
  const sf = ts.createSourceFile("x.ts", body, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const fn = sf.statements[0]
  if (!fn || !ts.isFunctionDeclaration(fn) || fn.body?.statements.length !== 1) return null
  const ret = fn.body.statements[0]
  if (!ts.isReturnStatement(ret) || !ret.expression || !ts.isCallExpression(ret.expression)) return null
  const call = ret.expression
  if (!ts.isIdentifier(call.expression) || call.expression.text !== "guardedAction") return null
  const spec = call.arguments[0]
  if (!spec || !ts.isObjectLiteralExpression(spec)) return null
  const feature = spec.properties.find(
    (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "feature",
  )
  return feature && ts.isStringLiteralLike(feature.initializer) ? feature.initializer.text : null
}

// Mixed files (core + feature-owned functions): function → feature.
const GUARDED_FUNCTIONS: Record<string, Record<string, string>> = {
  "src/lib/actions/settings.ts": {
    updateBirthdayTemplate: "celebrations",
    sendTestBirthdayEmail: "celebrations",
    updateAnniversaryTemplate: "celebrations",
    sendTestAnniversaryEmail: "celebrations",
    updateAutoEmailFlags: "celebrations",
    updatePettyCashCustodian: "pettyCash",
    updateLetterSettings: "welcomeLetter",
    updateMembershipSettings: "memberships",
  },
}

it.each(Object.entries(GUARDED_FUNCTIONS).flatMap(([file, fns]) => Object.entries(fns).map(([fn, key]) => [file, fn, key])))(
  "%s: %s guards %s", (file, fn, key) => {
    const src = read(file)
    const start = src.indexOf(`export async function ${fn}(`)
    expect(start).toBeGreaterThan(-1)
    const next = src.indexOf("\nexport ", start + 1)
    expect(guards(src.slice(start, next === -1 ? undefined : next), key)).toBe(true)
  })

it("every Server Action file in a feature area is mapped", () => {
  // A new "use server" file whose name matches a feature area must be added above.
  const area = /^(event|registration|waitlist|membership|sundaySchool|clearance|familyUpdate|birthday|anniversary|reconcil|transaction|invoice|customer|welcomeLetter|dgrReceipt|receipt|pettyCash|budget|account|fund|paymentAccount)/
  const dir = "src/lib/actions"
  const unmapped = fs.readdirSync(path.join(process.cwd(), dir))
    .filter((f) => f.endsWith(".ts") && area.test(f))
    .map((f) => `${dir}/${f}`)
    .filter((f) => /^"use server"/m.test(read(f)) && !(f in GUARDED_ACTIONS))
  expect(unmapped).toEqual([])
})

// Action files deliberately not owned by one feature. Every "use server" file
// must be classified (GUARDED_ACTIONS, GUARDED_FUNCTIONS, or here), so a new
// file under a gated area can't ship unguarded by omission.
const CORE_ACTIONS = new Set([
  "auth.ts", "branding.ts", "checkpoint.ts", "family.ts", "features.ts", "feedback.ts", "passkey.ts",
  "person.ts", "publicFeedback.ts", "session.ts", "setup.ts", "totp.ts", "trustedDevice.ts", "user.ts",
  // Gated per template key (feature-owned templates only): emailTemplates.test.ts + the sweep.
  "emailTemplates.ts",
  // Gated by the AppSetting `venueUsage.enabled` (not a FEATURES flag): venueUsage.test.ts.
  "venueUsage.ts",
  "venueBookings.ts",
  // Gated by venueUsage.enabled + ADMIN only: venueCalendar.test.ts.
  "venueCalendar.ts",
  // Groups & ministries (#303): core, no feature flag; role + group-link gated (group.test.ts).
  "group.ts",
  // Group email (#657): core, no feature flag; role + group-link gated (groupMessage.test.ts).
  "groupMessage.ts",
  // Service headcount attendance (#308): core, no feature flag; role gated (attendance.test.ts).
  "attendance.ts",
  // Service types (AUD-5-26): attendance uses them with Petty cash off, so no feature flag; ADMIN gated (roleMatrix.test.ts).
  "serviceType.ts",
  // Pastoral care (#305): core, no feature flag; role gated (ADMIN | PASTOR, assignee
  // scope) in followUp.test.ts / prayerRequest.test.ts.
  "followUp.ts",
  "prayerRequest.ts",
  // Public prayer request form (#702): core, no feature flag; honeypot + rate limit
  // (publicPrayerRequest.test.ts).
  "publicPrayerRequest.ts",
  // Volunteer roster (#622, part of #306): core, no feature flag; role + group-link gated (roster.test.ts).
  "roster.ts",
  // Public roster confirm/decline link page: core, no feature flag; signed expiring token + rate limit (rosterConfirm tests).
  "rosterRespond.ts",
  // Sacramental register (#304/#605): core, no feature flag; role gated
  // (canEditSacraments / canViewSacraments, sacrament.test.ts).
  "sacrament.ts",
  // Roster unavailability + calendar feed link (#624, #628): core, no feature flag; role gated (personUnavailability.test.ts, rosterFeed.test.ts).
  "personUnavailability.ts",
  "rosterFeed.ts",
])

it("every Server Action file is classified (feature-owned, mixed, or core)", () => {
  const dir = "src/lib/actions"
  const unclassified = fs.readdirSync(path.join(process.cwd(), dir))
    .filter((f) => f.endsWith(".ts") && /^"use server"/m.test(read(`${dir}/${f}`)))
    .filter((f) => !(`${dir}/${f}` in GUARDED_ACTIONS) && !(`${dir}/${f}` in GUARDED_FUNCTIONS) && !CORE_ACTIONS.has(f))
  expect(unclassified).toEqual([])
})

// Public (anonymous) actions: honeypot/rate limit → feature, generic wording.
// Everything else must authenticate before the feature check.
const PUBLIC_ACTIONS = new Set([
  "membership.ts:submitMembershipApplication",
  "sundaySchoolRegistration.ts:submitSundaySchoolRegistration",
  "sundaySchoolRegistration.ts:retrySundaySchoolCardPayment",
  "familyUpdate.ts:submitFamilyUpdate",
  "eventCheckout.ts:startEventCheckout",
  "eventCheckout.ts:startExistingRegistrationCheckout",
  "eventCheckout.ts:startFundraiserCheckout",
])

// Feature-only helpers (no auth of their own): their callers are checked instead.
const FEATURE_ONLY_HELPERS = new Set(["emailTemplates.ts:templateFeatureGuard"])

// A real role/permission check (not just "is there a session"): a role
// helper (isAdmin, canEdit, canEditOrOrganise, …) or a role comparison.
// DB-backed per-entity authz (canManageEvent, canMarkRoll) may follow the
// feature check, as long as a DB-free role check precedes it; they never
// count as that role check.
// `memberEditor(` (group.ts) and `guardedAction({ guard: canX` check demo, sign-in and a role inside the helper.
const ROLE_CHECK = /\b(?:requireRole(?:Only)?|memberEditor|isAdmin|can(?!ManageEvent\b|MarkRoll\b)[A-Z]\w*)\(|\bguard:\s*can[A-Z]\w*|\.role\s*[!=]==|\brole\s*[!=]==/
const ACTION_AUTH = /(?:await (?:auth\(\)|requireRole(?:Only)?\(|memberEditor\()|\bguardedAction\()/
const ACTION_FEATURE = /[fF]eatureGuard\w*\(|assertFeature\(/

/**
 * Why `body` breaks demo → auth → role check → feature, or null when it doesn't.
 * The demo-before-auth check runs even when there is no feature check; the
 * feature-dependent checks only apply to bodies that contain one.
 * @param body function source containing a feature check
 * @param authCall regex for the auth call (auth(), or a route's auth helper)
 * @param featureCall regex for the feature check
 */
function orderViolation(body: string, authCall: RegExp, featureCall: RegExp): string | null {
  // A missing demo check is fine (-1); a missing auth or role check is not (Infinity).
  const demo = body.includes("assertNotDemo(") ? indexFrom(body, /assertNotDemo\(/) : -1
  const auth = indexFrom(body, authCall)
  // Demo-before-auth holds for every function, with or without a feature check.
  if (demo !== -1 && auth !== Infinity && auth < demo) return "auth before demo"
  const feature = indexFrom(body, featureCall)
  if (feature === Infinity) return null
  const role = indexFrom(body, ROLE_CHECK, auth)
  const late = ([["demo", demo], ["auth", auth], ["role check", role]] as const).find(([, at]) => at > feature)
  return late ? `feature before ${late[0]}` : null
}

/**
 * Index of the first `re` match at or after `from`; Infinity when none.
 * @param body source text
 * @param re pattern to find
 * @param from start offset (Infinity → none)
 */
function indexFrom(body: string, re: RegExp, from = 0): number {
  if (from === Infinity) return Infinity
  const i = body.slice(from).search(re)
  return i === -1 ? Infinity : from + i
}

/**
 * Public actions: index of the first throttle and of the feature check.
 * @param body function source
 */
function throttleThenFeature(body: string): { throttle: number; feature: number } {
  return { throttle: indexFrom(body, /\b(?:db)?[rR]ateLimit\(/), feature: indexFrom(body, ACTION_FEATURE) }
}

describe("orderViolation (fixtures)", () => {
  const fn = (...lines: string[]) => lines.join("\n")
  it("accepts demo → auth → role → feature", () => {
    expect(orderViolation(fn("assertNotDemo()", "const session = await auth()",
      "if (!isAdmin(session?.user?.role)) return x", 'await featureGuard("events")'), ACTION_AUTH, ACTION_FEATURE)).toBeNull()
  })
  it("accepts auth → coarse role → feature → DB authz", () => {
    expect(orderViolation(fn("const session = await auth()",
      "if (!session?.user || !canEditOrOrganise(session.user.role)) return x", 'await featureGuard("events")',
      "if (!(await canManageEvent(1, 2, session.user.role))) return x"), ACTION_AUTH, ACTION_FEATURE)).toBeNull()
  })
  it("rejects a DB-backed check (canManageEvent) as the only check before the feature", () => {
    expect(orderViolation(fn("const session = await auth()",
      "if (!(await canManageEvent(1, 2, session?.user?.role))) return x", 'await featureGuard("events")'),
    ACTION_AUTH, ACTION_FEATURE)).toBe("feature before role check")
  })
  it("rejects auth → session-null → feature → role", () => {
    expect(orderViolation(fn("const session = await auth()", "if (!session?.user) return x",
      'await featureGuard("events")', "if (!canEdit(session.user.role)) return x"), ACTION_AUTH, ACTION_FEATURE))
      .toBe("feature before role check")
  })
  it("rejects feature → auth", () => {
    expect(orderViolation(fn('await featureGuard("events")', "const session = await auth()",
      "if (!canEdit(session?.user?.role)) return x"), ACTION_AUTH, ACTION_FEATURE)).toBe("feature before auth")
  })
  it("rejects auth → demo → feature", () => {
    expect(orderViolation(fn("const session = await auth()", "assertNotDemo()",
      "if (!canEdit(session?.user?.role)) return x", 'await featureGuard("events")'), ACTION_AUTH, ACTION_FEATURE))
      .toBe("auth before demo")
  })
  it("rejects auth → demo with no feature check", () => {
    expect(orderViolation(fn("const session = await auth()", "assertNotDemo()"), ACTION_AUTH, ACTION_FEATURE))
      .toBe("auth before demo")
  })
  it("accepts auth and role through memberEditor and guardedAction", () => {
    expect(orderViolation(fn("const g = await memberEditor(id)", 'await featureGuard("events")'), ACTION_AUTH, ACTION_FEATURE)).toBeNull()
    expect(orderViolation(fn("return guardedAction({ guard: canManageGroups }, [], async () => {", 'await featureGuard("events")'),
      ACTION_AUTH, ACTION_FEATURE)).toBeNull()
  })
  it("rejects feature → demo", () => {
    expect(orderViolation(fn('await featureGuard("events")', "assertNotDemo()"), ACTION_AUTH, ACTION_FEATURE))
      .toBe("feature before demo")
  })
})

it("demo → auth → role check → feature in every action and guard helper (no settings read or admin wording before authz)", () => {
  const dir = "src/lib/actions"
  const bad = fs.readdirSync(path.join(process.cwd(), dir))
    .filter((f) => f.endsWith(".ts"))
    .flatMap((f) => {
      const src = read(`${dir}/${f}`)
      // Slice at every top-level function so a private helper's body isn't
      // attributed to the export above it.
      const starts = [...src.matchAll(/^(?:export )?(?:async )?function (\w+)/gm)]
      return starts.flatMap((m, i) => {
        if (PUBLIC_ACTIONS.has(`${f}:${m[1]}`) || FEATURE_ONLY_HELPERS.has(`${f}:${m[1]}`)) return []
        const why = orderViolation(src.slice(m.index, starts[i + 1]?.index ?? src.length), ACTION_AUTH, ACTION_FEATURE)
        return why ? [`${f}:${m[1]}: ${why}`] : []
      })
    })
  expect(bad).toEqual([])
})

it.each([...PUBLIC_ACTIONS])("public action %s throttles before the feature check", (id) => {
  const [file, fn] = id.split(":")
  const src = read(`src/lib/actions/${file}`)
  const start = src.indexOf(`export async function ${fn}(`)
  const next = src.indexOf("\nexport ", start + 1)
  const { throttle, feature } = throttleThenFeature(src.slice(start, next === -1 ? undefined : next))
  expect(feature).toBeLessThan(Infinity)
  expect(throttle).toBeLessThan(feature)
})

// Public routes throttle → feature (anonymous by design); cron routes gate
// inside cronFeatureSkip (secret first). Every other gated route must sign in
// and role-check before featureNotFound, so feature state never leaks pre-auth.
const PUBLIC_ROUTES = new Set([
  "src/app/api/events/[slug]/register/route.ts",
  "src/app/api/events/[slug]/waitlist/route.ts",
  "src/app/api/events/[slug]/image/[kind]/route.ts",
])

it.each(Object.keys(GUARDED_ROUTES).filter((f) => !PUBLIC_ROUTES.has(f) && !f.includes("/api/cron/")))(
  "%s: every handler authenticates and role-checks before featureNotFound", (file) => {
    const src = read(file)
    const starts = [...src.matchAll(/^export async function (GET|POST|PUT|PATCH|DELETE)\(/gm)]
    const bad = starts.flatMap((m, i) => {
      let body = src.slice(m.index, starts[i + 1]?.index ?? src.length)
      expect(body).toContain("featureNotFound(")
      // guardAccountingExport does auth + canViewAccounting itself (exportGuard.ts).
      body = body.replace(/await guardAccountingExport\(/, "await auth() && canViewAccounting(")
      const why = orderViolation(body, ACTION_AUTH, /featureNotFound\(/)
      return why ? [`${m[1]}: ${why}`] : []
    })
    expect(bad).toEqual([])
  })

it("guardAccountingExport authenticates and role-checks (export routes rely on it)", () => {
  const src = read("src/lib/reports/exportGuard.ts")
  // auth → 401 early return → canViewAccounting → 403 early return, before anything else.
  expect(src).toMatch(new RegExp([
    String.raw`const session = await auth\(\)\s*`,
    String.raw`if \(!session\?\.user\) return [^\n]*status: 401[^\n]*\s*`,
    String.raw`if \(!canViewAccounting\(session\.user\.role\)\) \{\s*return [^\n]*status: 403`,
  ].join("")))
})

it("no middleware rule 404s a page or route handler outside a guarded layout / gated route (over-broad prefix)", () => {
  // page.tsx and route.ts: both are served at their directory's URL.
  const walk = (dir: string): string[] =>
    fs.readdirSync(path.join(process.cwd(), dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(`${dir}/${e.name}`) : ["page.tsx", "route.ts"].includes(e.name) ? [`${dir}/${e.name}`] : [])
  const layoutDirs = Object.entries(GUARDED_LAYOUTS).map(([f, k]) => [path.dirname(f), k] as const)
  const stray = walk("src/app").flatMap((file) => {
    const dir = path.dirname(file)
    const url = layoutUrl(file)
    // A route.ts is never wrapped by a layout: it must gate itself (GUARDED_ROUTES, asserted above).
    const byLayout = file.endsWith("page.tsx")
      ? layoutDirs.filter(([d]) => dir === d || dir.startsWith(`${d}/`)).map(([, k]) => k)
      : []
    const gates = [
      ...byLayout,
      ...[NON_LAYOUT_GATES, GUARDED_PAGES, GUARDED_ROUTES].flatMap((m) => (file in m ? [m[file]] : [])),
    ]
    // A child feature is only on when its parent is, so gating the child covers the parent's middleware rule too.
    const allowed = new Set<string>(gates.flatMap((k) => [k, featureDef(k as FeatureKey).parent ?? k]))
    return featuresForPath(url).filter((k) => !allowed.has(k)).map((k) => `${file} (${url}) -> ${k}`)
  })
  expect(stray).toEqual([])
})
