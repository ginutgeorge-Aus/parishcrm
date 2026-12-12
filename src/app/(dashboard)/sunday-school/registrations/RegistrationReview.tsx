"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import { approveSundaySchoolRegistration, rejectSundaySchoolRegistration, type RegistrationMatch } from "@/lib/actions/sundaySchoolRegistration"
import { Button } from "@/components/ui/button"
import { FormFeedback } from "@/components/ui/FormFeedback"
import { Textarea } from "@/components/ui/textarea"

type Reg = {
  id: number
  submitted: string
  parent: { name: string; email: string; mobile: string }
  emergency: { name: string; phone: string }
  photoConsent: boolean
  notes: string | null
  children: { name: string; dateOfBirth: string; grade: string; medicalNotes: string | null }[]
  matches: RegistrationMatch[]
}
type ClassOpt = { id: number; name: string; location: string }

const REASON: Record<RegistrationMatch["reason"], string> = { email: "same email", mobile: "same mobile", surname: "same surname" }

/** One pending registration: details, a family choice (new or existing), a class per child, approve or reject. */
export function RegistrationReview({ reg, classes }: Readonly<{ reg: Reg; classes: ClassOpt[] }>) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [familyId, setFamilyId] = useState<number | null>(null) // null = create new family
  const [classFor, setClassFor] = useState<(number | null)[]>(reg.children.map(() => null))
  const [rejecting, setRejecting] = useState(false)
  const [note, setNote] = useState("")

  function run(action: () => Promise<{ error: string } | { success: string } | undefined>) {
    setError(null)
    startTransition(async () => {
      const res = await action()
      if (res && "error" in res) setError(res.error)
      else router.refresh()
    })
  }

  return (
    <section className="space-y-4 rounded-lg border bg-card p-4">
      <div>
        <h3 className="font-semibold">{reg.parent.name}</h3>
        <p className="text-sm text-muted-foreground">{reg.parent.email} · {reg.parent.mobile} · submitted {reg.submitted}</p>
        <p className="text-sm text-muted-foreground">Emergency contact: {reg.emergency.name}, {reg.emergency.phone} · Photo consent: {reg.photoConsent ? "yes" : "no"}</p>
        {reg.notes && <p className="mt-1 text-sm">Note: {reg.notes}</p>}
      </div>

      <ul className="divide-y rounded-md border">
        {reg.children.map((c, i) => (
          <li key={i} className="space-y-1 px-3 py-2 text-sm">
            <p className="font-medium">{c.name} <span className="font-normal text-muted-foreground">· born {c.dateOfBirth} · school grade {c.grade}</span></p>
            {c.medicalNotes && <p className="text-muted-foreground">Allergies / medical: {c.medicalNotes}</p>}
            <label className="flex items-center gap-2">
              <span className="text-muted-foreground">Class</span>
              <select
                className="h-9 rounded-md border bg-background px-2 text-sm"
                aria-label={`Class for ${c.name}`}
                value={classFor[i] ?? ""}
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
        <label className="flex items-center gap-2 text-sm">
          <input type="radio" name={`fam-${reg.id}`} checked={familyId === null} onChange={() => setFamilyId(null)} />
          Create a new family
        </label>
        {reg.matches.map((m) => (
          <label key={`${m.familyId}-${m.reason}`} className="flex items-center gap-2 text-sm">
            <input type="radio" name={`fam-${reg.id}`} checked={familyId === m.familyId} onChange={() => setFamilyId(m.familyId)} />
            <span>
              Add to{" "}
              <Link href={`/families/${m.familyId}`} target="_blank" rel="noopener noreferrer" className="text-primary underline">{m.familyName}</Link>{" "}
              <span className="text-muted-foreground">({REASON[m.reason]}, {m.memberCount} {m.memberCount === 1 ? "member" : "members"})</span>
            </span>
          </label>
        ))}
      </div>

      <FormFeedback state={{ error }} />
      <div className="flex flex-wrap gap-3">
        <Button
          disabled={pending}
          onClick={() => run(() => approveSundaySchoolRegistration(
            reg.id,
            familyId === null ? { mode: "create" } : { mode: "merge", familyId },
            classFor.map((classId, childIndex) => ({ childIndex, classId })),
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
