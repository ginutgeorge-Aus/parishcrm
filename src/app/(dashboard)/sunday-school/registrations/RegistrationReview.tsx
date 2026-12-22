"use client"

import { useEffect, useRef, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import { approveSundaySchoolRegistration, markSundaySchoolRegistrationPaid, rejectSundaySchoolRegistration, type RegistrationMatch, type ReviewAddress } from "@/lib/actions/sundaySchoolRegistration"
import { Button } from "@/components/ui/button"
import { FormFeedback } from "@/components/ui/FormFeedback"
import { Textarea } from "@/components/ui/textarea"
import { toastResult } from "@/lib/toastResult"
import { useConfirm } from "@/components/shared/useConfirm"
import { paymentReference } from "@/lib/sundaySchoolPayment"
import { fmtAUD, centsToNumber } from "@/lib/formatting"

type Reg = {
  id: number
  submitted: string
  /** Payload could not be decrypted or validated: no details, reject only. */
  unreadable?: false
  /** Father then mother; a registration submitted before two parents were collected has one entry. */
  parents: { name: string; email: string; mobile: string }[]
  emergency: { name: string; phone: string }
  /** Fee and how it is paid; method null on registrations from before fees existed. */
  payment: { method: "CARD" | "BANK_TRANSFER" | null; status: "UNPAID" | "PAID"; feeCents: number | null }
  photoConsent: boolean
  notes: string | null
  /** Home address from the form; null on a registration stored before it was collected. */
  address?: ReviewAddress | null
  children: { name: string; dateOfBirth: string; grade: string; medicalNotes: string | null; medicalWithheld?: boolean }[]
  /** null = the family-match lookup failed (distinct from "no matches"): approval waits for a reload. */
  matches: RegistrationMatch[] | null
}
type UnreadableReg = { id: number; submitted: string; unreadable: true }
type ClassOpt = { id: number; name: string; location: string }

const addressLine = (a: ReviewAddress) => `${a.street}, ${a.suburb} ${a.state} ${a.postcode}`

const REASON: Record<RegistrationMatch["reason"], string> = { email: "same email", mobile: "same mobile", surname: "same surname" }

/** One pending registration: details, a family choice (new or existing), a class per child, approve or reject. */
export function RegistrationReview({ reg, classes, yearLocked = false, year }: Readonly<{ reg: Reg | UnreadableReg; classes: ClassOpt[]; yearLocked?: boolean; year: number }>) {
  if (reg.unreadable) return <UnreadableRegistration reg={reg} year={year} />
  return <ReadableRegistration reg={reg} classes={classes} yearLocked={yearLocked} year={year} />
}

/** A pending row whose stored payload cannot be read. Staff can only reject it. */
function UnreadableRegistration({ reg, year }: Readonly<{ reg: UnreadableReg; year: number }>) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  function reject() {
    setError(null)
    startTransition(async () => {
      try {
        const res = await rejectSundaySchoolRegistration(reg.id, "Unreadable submission")
        if (res && "error" in res) setError(res.error)
        else {
          // The card leaves the list on refresh, so the result (e.g. which existing child was updated) goes to a toast.
          if (res) toastResult(res)
          router.refresh()
        }
      } catch {
        setError("Something went wrong. Please try again.")
      }
    })
  }
  return (
    <section className="space-y-3 rounded-lg border border-destructive/40 bg-card p-4">
      <h3 className="font-semibold">Unreadable Sunday School {year} registration (submitted {reg.submitted})</h3>
      <p className="text-sm text-muted-foreground">This request could not be decrypted or read, so it cannot be approved. Reject it; the parent can submit the form again.</p>
      <FormFeedback state={{ error }} />
      <Button variant="destructive" disabled={pending} onClick={reject}>Reject</Button>
    </section>
  )
}

function ReadableRegistration({ reg, classes, yearLocked, year }: Readonly<{ reg: Reg; classes: ClassOpt[]; yearLocked: boolean; year: number }>) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [familyId, setFamilyId] = useState<number | null>(null) // null = create new family
  const [addressChoice, setAddressChoice] = useState<"keep" | "registration">("keep")
  const [classFor, setClassFor] = useState<(number | null)[]>(reg.children.map(() => null))
  const [rejecting, setRejecting] = useState(false)
  const [note, setNote] = useState("")
  const { confirm, dialog } = useConfirm()
  const matched = familyId === null ? undefined : (reg.matches ?? []).find((m) => m.familyId === familyId)
  // The chosen family's stored address, when it has one: only then is there something to choose between.
  const existingAddress = matched?.address ?? null
  const markPaidButton = useRef<HTMLButtonElement>(null)
  const refocusMarkPaid = useRef(false)
  // The button is disabled while the action runs and a disabled button cannot take focus, so restore it once pending ends.
  useEffect(() => {
    if (!pending && refocusMarkPaid.current) {
      refocusMarkPaid.current = false
      markPaidButton.current?.focus()
    }
  }, [pending])

  /** Marking paid is not undoable from the UI, so ask first. */
  async function confirmMarkPaid() {
    const ok = await confirm({
      title: "Mark this bank transfer as paid?",
      description: `Confirm the ${reg.payment.feeCents == null ? "" : fmtAUD(centsToNumber(reg.payment.feeCents)) + " "}transfer with reference ${paymentReference(reg.id)} has arrived in the bank account.`,
      confirmLabel: "Mark paid",
    })
    if (ok) run(() => markSundaySchoolRegistrationPaid(reg.id), () => { refocusMarkPaid.current = true })
    // The dialog is opened from code, not a Radix trigger, so hand focus back to the button that opened it.
    else markPaidButton.current?.focus()
  }

  /**
   * Run an approve/reject action: show its error inline, or toast its result and refresh the list.
   * @param action the Server Action call to run
   * @param onFail called after a failure is shown, e.g. to restore focus
   */
  function run(action: () => Promise<{ error: string } | { success: string } | undefined>, onFail?: () => void) {
    setError(null)
    startTransition(async () => {
      try {
        const res = await action()
        if (res && "error" in res) { setError(res.error); onFail?.() }
        else {
          // The card leaves the list on refresh, so the result (e.g. which existing child was updated) goes to a toast.
          if (res) toastResult(res)
          router.refresh()
        }
      } catch {
        // Transport failure: the server action never answered, so show a retry message instead of an unhandled rejection.
        setError("Something went wrong. Please try again.")
        onFail?.()
      }
    })
  }

  return (
    <section className="space-y-4 rounded-lg border bg-card p-4">
      {dialog}
      <div>
        <h3 className="font-semibold">Sunday School {year} registration</h3>
        {reg.parents.map((x, i) => (
          <p key={i} className="text-sm">
            <span className="font-medium">{reg.parents.length > 1 ? `${i === 0 ? "Father" : "Mother"}: ` : ""}{x.name}</span>
            <span className="text-muted-foreground"> · {x.email} · {x.mobile}</span>
          </p>
        ))}
        {reg.address && <p className="text-sm text-muted-foreground" data-testid="registration-address">Address: {addressLine(reg.address)}</p>}
        <p className="text-sm text-muted-foreground">Submitted {reg.submitted}</p>
        <p className="text-sm text-muted-foreground">Emergency contact: {reg.emergency.name}, {reg.emergency.phone} · Photo consent: {reg.photoConsent ? "yes" : "no"}</p>
        {reg.notes && <p className="mt-1 text-sm">Note: {reg.notes}</p>}
        {reg.payment.method && (
          <p className="mt-1 text-sm" data-testid="payment-line">
            Fee: {reg.payment.feeCents == null ? "n/a" : fmtAUD(centsToNumber(reg.payment.feeCents))} ·{" "}
            {reg.payment.method === "CARD" ? "Card" : "Bank transfer"} ·{" "}
            <span className={reg.payment.status === "PAID" ? "font-medium text-income" : "font-medium"}>
              {reg.payment.status === "PAID" ? "Paid" : "Not yet paid"}
            </span>
            {reg.payment.method === "BANK_TRANSFER" && reg.payment.status === "UNPAID" && (
              <Button ref={markPaidButton} type="button" variant="outline" size="sm" className="ml-2" disabled={pending} onClick={confirmMarkPaid}>
                Mark paid
              </Button>
            )}
          </p>
        )}
      </div>

      {yearLocked && (
        <p role="status" className="text-sm text-muted-foreground">
          This school year is locked by rollover, so children cannot be placed in a class now. Approve without a class and enrol them later.
        </p>
      )}
      <ul className="divide-y rounded-md border">
        {reg.children.map((c, i) => (
          <li key={i} className="space-y-1 px-3 py-2 text-sm">
            <p className="font-medium">{c.name} <span className="font-normal text-muted-foreground">· born {c.dateOfBirth} · school grade {c.grade}</span></p>
            {c.medicalNotes && <p className="text-muted-foreground">Allergies / medical: {c.medicalNotes}</p>}
            {c.medicalWithheld && <p className="text-muted-foreground">Allergies / medical notes provided (visible to pastors and admins only).</p>}
            <label className="flex items-center gap-2">
              <span className="text-muted-foreground">Class</span>
              <select
                disabled={yearLocked}
                className="h-9 rounded-md border bg-background px-2 text-sm"
                aria-label={`Class for ${c.name}`}
                value={yearLocked ? "" : (classFor[i] ?? "")}
                onChange={(e) => setClassFor((cur) => cur.map((v, j) => (j === i ? (e.target.value ? Number(e.target.value) : null) : v)))}
              >
                <option value="">Don&apos;t enrol yet</option>
                {classes.map((k) => (
                  <option key={k.id} value={k.id}>{k.name}{k.location ? ` (${k.location})` : ""}</option>
                ))}
              </select>
            </label>
          </li>
        ))}
      </ul>

      <div className="space-y-2">
        <p className="text-sm font-medium">Family</p>
        <label htmlFor={`fam-${reg.id}-new`} className="flex items-center gap-2 text-sm">
          <input id={`fam-${reg.id}-new`} type="radio" name={`fam-${reg.id}`} checked={familyId === null} onChange={() => { setFamilyId(null); setAddressChoice("keep") }} />
          Create a new family
        </label>
        {reg.matches === null && (
          <p role="alert" className="text-sm text-destructive">
            Could not check for existing families, so approving now might duplicate one. Reload the page to try again.
          </p>
        )}
        {familyId !== null && reg.matches !== null && !reg.matches.some((m) => m.familyId === familyId) && (
          <p role="alert" className="text-sm text-destructive">
            The family you picked is no longer a match. Choose a current match or create a new family.
          </p>
        )}
        {(reg.matches ?? []).map((m) => (
          <label key={`${m.familyId}-${m.reason}`} htmlFor={`fam-${reg.id}-${m.familyId}-${m.reason}`} className="flex items-center gap-2 text-sm">
            <input id={`fam-${reg.id}-${m.familyId}-${m.reason}`} type="radio" name={`fam-${reg.id}`} checked={familyId === m.familyId} onChange={() => { setFamilyId(m.familyId); setAddressChoice("keep") }} />
            <span>
              Add to{" "}
              <Link href={`/families/${m.familyId}`} target="_blank" rel="noopener noreferrer" className="text-primary underline">{m.familyName}</Link>{" "}
              <span className="text-muted-foreground">({REASON[m.reason]}, {m.memberCount} {m.memberCount === 1 ? "member" : "members"})</span>
            </span>
          </label>
        ))}
      </div>

      {existingAddress && reg.address && (
        <fieldset className="space-y-2 rounded-md border p-3 text-sm" data-testid="address-choice">
          <legend className="px-1 font-medium">Home address differs: which should the family keep?</legend>
          <label htmlFor={`addr-${reg.id}-keep`} className="flex items-start gap-2">
            <input id={`addr-${reg.id}-keep`} type="radio" name={`addr-${reg.id}`} checked={addressChoice === "keep"} onChange={() => setAddressChoice("keep")} />
            <span><span className="font-medium">Keep existing</span><br /><span className="text-muted-foreground">{addressLine(existingAddress)}</span></span>
          </label>
          <label htmlFor={`addr-${reg.id}-registration`} className="flex items-start gap-2">
            <input id={`addr-${reg.id}-registration`} type="radio" name={`addr-${reg.id}`} checked={addressChoice === "registration"} onChange={() => setAddressChoice("registration")} />
            <span><span className="font-medium">Use registration&apos;s</span><br /><span className="text-muted-foreground">{addressLine(reg.address)}</span></span>
          </label>
        </fieldset>
      )}
      {matched && !existingAddress && reg.address && (
        <p className="text-sm text-muted-foreground">This family has no address yet, so the registration&apos;s address will be added.</p>
      )}

      <FormFeedback state={{ error }} />
      <div className="flex flex-wrap gap-3">
        <Button
          disabled={pending || reg.matches === null || (familyId !== null && !(reg.matches ?? []).some((m) => m.familyId === familyId))}
          onClick={() => run(() => approveSundaySchoolRegistration(
            reg.id,
            familyId === null ? { mode: "create" } : { mode: "merge", familyId, ...(existingAddress && reg.address && addressChoice === "registration" ? { address: "registration" as const } : {}) },
            // A year locked after a class was picked: that placement would be rejected, so submit none.
            classFor.map((classId, childIndex) => ({ childIndex, classId: yearLocked ? null : classId })),
          ))}
        >
          Approve
        </Button>
        <Button variant="outline" disabled={pending} onClick={() => setRejecting((v) => !v)}>Reject</Button>
      </div>
      {rejecting && (
        <div className="space-y-2">
          <Textarea aria-label="Reason (optional, not sent to the parent)" placeholder="Reason (optional, not sent to the parent)" maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
          <Button variant="destructive" disabled={pending} onClick={() => run(() => rejectSundaySchoolRegistration(reg.id, note))}>Confirm reject</Button>
        </div>
      )}
    </section>
  )
}
