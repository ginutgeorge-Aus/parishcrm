import { auth } from "@/auth"
import { notFound, redirect } from "next/navigation"
import Link from "next/link"
import { prisma } from "@/lib/prisma"
import { canEdit } from "@/lib/roleGuard"
import { decrypt } from "@/lib/crypto"
import { readReviewNote } from "@/lib/reviewNote"
import { readPayload, buildNotesBlock, overseasFieldLabels } from "@/lib/membership"
import { getMembershipSettings } from "@/lib/membershipSettings"
import { findMembershipMatches } from "@/lib/actions/membership"
import { MEMBERSHIP_STATUS_LABELS, sexLabel, maritalLabel, formatPayloadDate, formatMonthlyDues } from "@/lib/membershipLabels"
import { ReviewPanel } from "./ReviewPanel"
import { APP_LOCALE } from "@/lib/appConfig"
import { formatSydneyDate } from "@/lib/dates"
import { parseRouteId } from "@/lib/validation"

function Field({ label, value }: Readonly<{ label: string; value: string | null | undefined }>) {
  if (!value) return null
  return (
    <div className="py-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <div className="text-sm text-foreground">{value}</div>
    </div>
  )
}

export default async function MembershipDetailPage({ params }: Readonly<{ params: Promise<{ id: string }> }>) {
  const session = await auth()
  if (!session) redirect("/login")
  if (!canEdit(session.user.role)) redirect("/")

  const { id: idStr } = await params
  const id = parseRouteId(idStr)
  if (id === null) notFound()

  const app = await prisma.membershipApplication.findUnique({
    where: { id },
    include: { reviewedBy: { select: { name: true } }, linkedFamily: { select: { id: true, name: true } } },
  })
  if (!app) notFound()

  // Review outcome survives anonymisation (the decision is retained for the audit trail),
  // so it is rendered by both the redacted and the full view.
  const reviewOutcome =
    app.status !== "PENDING" && app.reviewedAt ? (
      <section className="rounded-md border p-4 text-sm" aria-label="Review outcome">
        <p>
          {app.status === "APPROVED" ? "Approved" : "Rejected"}
          {app.status === "APPROVED" && app.linkedFamily && (
            <>
              {" into "}
              <Link href={`/families/${app.linkedFamily.id}`} className="inline-flex min-h-11 items-center text-primary underline">
                {app.linkedFamily.name}
              </Link>
            </>
          )}
          {app.reviewedBy?.name ? ` by ${app.reviewedBy.name}` : ""}
          {` on ${formatSydneyDate(app.reviewedAt)}`}
        </p>
        {app.reviewNote && <p className="mt-1 text-muted-foreground">Note: {readReviewNote(app.reviewNote)}</p>}
      </section>
    ) : null

  // Retention purge: the PII purge sets payload/signature to "" and
  // stamps anonymizedAt, keeping the decision row for the audit trail. readPayload
  // would JSON.parse("") and 500, so render a redacted state instead of parsing.
  if (app.anonymizedAt) {
    return (
      <div className="max-w-3xl space-y-6">
        <Link href="/memberships" className="inline-flex min-h-11 items-center text-sm text-primary underline">
          Back to applications
        </Link>
        <div className="flex items-center justify-between">
          <h1 className="text-2xl font-semibold">Application redacted</h1>
          <span className="rounded-md border px-2 py-0.5 text-sm text-muted-foreground">{MEMBERSHIP_STATUS_LABELS[app.status]}</span>
        </div>
        <section className="rounded-md border p-4 text-sm text-muted-foreground">
          The personal details of this application were removed under the data-retention policy
          on {app.anonymizedAt.toLocaleDateString(APP_LOCALE)}. The decision is retained for the audit trail.
        </section>
        {reviewOutcome}
      </div>
    )
  }

  const p = readPayload(app.payload as string)
  const signature = decrypt(app.signature)
  const [matches, membershipSettings] = await Promise.all([
    app.status === "PENDING" ? findMembershipMatches(id) : Promise.resolve([]),
    getMembershipSettings(),
  ])
  const { parishFields } = membershipSettings
  const ol = overseasFieldLabels(p, membershipSettings)
  const pe = p.personal
  const notesBlock = buildNotesBlock(p, membershipSettings)
  // Names only (already shown on this page): lets the merge confirm list who will be added.
  const incoming = [
    { name: pe.name, role: "Head" },
    ...(p.spouse ? [{ name: p.spouse.name, role: "Spouse" }] : []),
    ...p.children.map((c) => ({ name: c.name, role: "Child" })),
    ...p.dependents.map((d) => ({ name: d.name, role: "Other" })),
  ]

  return (
    <div className="max-w-3xl space-y-6">
      <Link href="/memberships" className="inline-flex min-h-11 items-center text-sm text-primary underline">
          Back to applications
        </Link>
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">{pe.name}</h1>
        <div className="flex items-center gap-3 text-sm">
          <span className="rounded-md border px-2 py-0.5 text-muted-foreground">{MEMBERSHIP_STATUS_LABELS[app.status]}</span>
          <Link href={`/memberships/${id}/print`} target="_blank" className="text-primary underline">
            Print form
          </Link>
        </div>
      </div>

      <section className="rounded-md border p-4">
        <h3 className="font-semibold mb-2">Personal</h3>
        <div className="grid gap-x-6 sm:grid-cols-2">
          <Field label="Sex" value={sexLabel(pe.gender)} />
          <Field label="Date of birth" value={formatPayloadDate(pe.dateOfBirth)} />
          <Field label="Email" value={pe.email} />
          <Field label="Mobile" value={pe.mobile} />
          <Field label="Address" value={[pe.address, pe.suburb, pe.state, pe.postcode].filter(Boolean).join(", ")} />
          <Field label="Qualification & profession" value={pe.qualificationProfession} />
          {(parishFields || pe.motherParish) && <Field label="Previous church" value={pe.motherParish} />}
          <Field label="Marital status" value={maritalLabel(pe.maritalStatus)} />
          <Field label={ol.homeAddress} value={pe.addressInIndia} />
          <Field label={ol.arrivalDate} value={formatPayloadDate(pe.dateOfArrivalNsw)} />
        </div>
      </section>

      {p.spouse && (
        <section className="rounded-md border p-4">
          <h3 className="font-semibold mb-2">Spouse</h3>
          <div className="grid gap-x-6 sm:grid-cols-2">
            <Field label="Name" value={p.spouse.name} />
            <Field label="Date of birth" value={formatPayloadDate(p.spouse.dateOfBirth)} />
            <Field label="Date of marriage" value={formatPayloadDate(p.spouse.dateOfMarriage)} />
            <Field label="Email" value={p.spouse.email} />
            {(parishFields || p.spouse.parish) && <Field label="Spouse's church" value={p.spouse.parish} />}
          </div>
        </section>
      )}

      {p.children.length > 0 && (
        <section className="rounded-md border p-4">
          <h3 className="font-semibold mb-2">Children</h3>
          <ul className="text-sm list-disc pl-5">
            {p.children.map((c, i) => (
              <li key={i}>{[c.name, sexLabel(c.sex), formatPayloadDate(c.dateOfBirth)].filter(Boolean).join(" · ")}</li>
            ))}
          </ul>
        </section>
      )}

      {p.dependents.length > 0 && (
        <section className="rounded-md border p-4">
          <h3 className="font-semibold mb-2">Other dependents</h3>
          <ul className="text-sm list-disc pl-5">
            {p.dependents.map((d, i) => (
              <li key={i}>{[d.name, sexLabel(d.sex), formatPayloadDate(d.dateOfBirth), d.relationship].filter(Boolean).join(" · ")}</li>
            ))}
          </ul>
        </section>
      )}

      <section className="rounded-md border p-4">
        <h3 className="font-semibold mb-2">Subscription & declaration</h3>
        <Field label="Monthly subscription" value={formatMonthlyDues(app.monthlyDues)} />
        <Field label="Signed at" value={[app.placeSigned, app.signedDate?.toLocaleDateString(APP_LOCALE)].filter(Boolean).join(" · ")} />
        <div className="mt-2">
          <span className="text-xs text-muted-foreground">Signature</span>
          {/* eslint-disable-next-line @next/next/no-img-element, no-restricted-syntax -- white backdrop is intentional: signature ink is dark, must stay white in dark mode */}
          <img src={signature} alt="Applicant signature" className="mt-1 max-h-36 rounded border bg-white" />
        </div>
      </section>

      {notesBlock && (
        <section className="rounded-md border p-4">
          <h3 className="font-semibold mb-2">Other details</h3>
          <pre className="whitespace-pre-wrap text-sm text-muted-foreground">{notesBlock}</pre>
        </section>
      )}

      {reviewOutcome}

      <ReviewPanel applicationId={id} matches={matches} incoming={incoming} status={app.status} />
    </div>
  )
}
