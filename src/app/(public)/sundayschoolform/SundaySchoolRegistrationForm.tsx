"use client"

import { useRef, useState, useTransition } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { submitSundaySchoolRegistration } from "@/lib/actions/sundaySchoolRegistration"
import { EMERGENCY_NAME_MAX, MAX_REGISTRATION_CHILDREN } from "@/lib/sundaySchoolRegistrationSchema"
import { TURNSTILE_SITE_KEY } from "@/lib/appConfig"
import { sydneyTodayYMD } from "@/lib/dates"
import { randomUuid } from "@/lib/randomUuid"
import { TurnstileWidget } from "@/components/public/TurnstileWidget"
import { Button } from "@/components/ui/button"
import { FormFeedback } from "@/components/ui/FormFeedback"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"

type ChildRow = { firstName: string; lastName: string; dateOfBirth: string; gender: string; grade: string; medicalNotes: string }
const emptyChild: ChildRow = { firstName: "", lastName: "", dateOfBirth: "", gender: "", grade: "", medicalNotes: "" }
type ParentRow = { firstName: string; lastName: string; email: string; mobile: string }
const emptyParent: ParentRow = { firstName: "", lastName: "", email: "", mobile: "" }
const selectClass = "h-9 w-full rounded-md border bg-background px-3 text-sm"

/**
 * Public Sunday School registration: father and mother details, one or more children, an emergency contact and
 * consents. Submitting creates a pending request that staff review; nothing is enrolled automatically.
 * @param churchName shown in the heading
 * @param year the Sunday School year being enrolled, shown at the top
 */
export function SundaySchoolRegistrationForm({ churchName, year }: Readonly<{ churchName: string; year: number }>) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [father, setFather] = useState<ParentRow>({ ...emptyParent })
  const [mother, setMother] = useState<ParentRow>({ ...emptyParent })
  const [children, setChildren] = useState<ChildRow[]>([{ ...emptyChild }])
  const [emergency, setEmergency] = useState({ name: "", phone: "" })
  const [photoConsent, setPhotoConsent] = useState(false)
  const [privacyConsent, setPrivacyConsent] = useState(false)
  const [notes, setNotes] = useState("")
  const [website, setWebsite] = useState("")
  const [turnstileToken, setTurnstileToken] = useState("")
  // Turnstile tokens are single-use: after any failed submit the widget is remounted for a fresh one.
  const [widgetKey, setWidgetKey] = useState(0)
  // A retry of the SAME payload (after a lost response) reuses its key and is recognised as a replay. An edited
  // payload gets a fresh key, otherwise the server would treat it as a replay and drop the edits.
  const submitKey = useRef<{ fingerprint: string; key: string } | null>(null)

  const setChild = (i: number, patch: Partial<ChildRow>) =>
    setChildren((rows) => rows.map((r, j) => (j === i ? { ...r, ...patch } : r)))

  function resetVerification() {
    setTurnstileToken("")
    setWidgetKey((k) => k + 1)
  }

  function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    if (TURNSTILE_SITE_KEY && !turnstileToken) {
      setError("Please complete the verification check.")
      return
    }
    const payload = {
      father,
      mother,
      children: children.map((c) => ({ ...c, gender: c.gender || null, medicalNotes: c.medicalNotes.trim() || null })),
      emergencyContact: emergency,
      photoConsent,
      privacyConsent,
      notes: notes.trim() || null,
    }
    const fingerprint = JSON.stringify(payload)
    if (submitKey.current?.fingerprint !== fingerprint) submitKey.current = { fingerprint, key: randomUuid() }
    const idempotencyKey = submitKey.current.key
    startTransition(async () => {
      try {
        const res = await submitSundaySchoolRegistration({
          payload,
          turnstileToken,
          website,
          idempotencyKey,
        })
        if (res && "error" in res) {
          setError(res.error)
          resetVerification()
        } else router.push("/sundayschoolform/success")
      } catch {
        setError("Something went wrong. Please try again.")
        resetVerification()
      }
    })
  }

  return (
    <form onSubmit={submit} className="mx-auto max-w-2xl space-y-8 px-4 py-8">
      <div>
        <h1 className="text-2xl font-bold text-foreground">Sunday School registration {year}</h1>
        <p className="mt-1 text-base font-semibold text-foreground">Registering for the {year} Sunday School year</p>
        <p className="mt-1 text-sm text-muted-foreground">{churchName}. Register your children for Sunday School. The team reviews every request and will contact you.</p>
      </div>

      {/* Honeypot: off-screen, out of the tab order; a bot fills it. */}
      <div aria-hidden="true" className="absolute left-[-9999px]">
        <Input type="text" name="website" value={website} onChange={(e) => setWebsite(e.target.value)} tabIndex={-1} autoComplete="off" data-1p-ignore data-lpignore="true" />
      </div>

      <ParentFields legend="Father" idPrefix="f" value={father} onChange={setFather} />
      <ParentFields legend="Mother" idPrefix="m" value={mother} onChange={setMother} />

      {children.map((c, i) => (
        <fieldset key={i} className="space-y-4 rounded-lg border bg-card p-4">
          <legend className="px-1 text-lg font-semibold">Child {i + 1}</legend>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5"><Label htmlFor={`c${i}-first`}>First name</Label><Input id={`c${i}-first`} required maxLength={100} value={c.firstName} onChange={(e) => setChild(i, { firstName: e.target.value })} /></div>
            <div className="space-y-1.5"><Label htmlFor={`c${i}-last`}>Last name</Label><Input id={`c${i}-last`} required maxLength={100} value={c.lastName} onChange={(e) => setChild(i, { lastName: e.target.value })} /></div>
            <div className="space-y-1.5"><Label htmlFor={`c${i}-dob`}>Date of birth</Label><Input id={`c${i}-dob`} type="date" required min="1900-01-01" max={sydneyTodayYMD()} value={c.dateOfBirth} onChange={(e) => setChild(i, { dateOfBirth: e.target.value })} /></div>
            <div className="space-y-1.5">
              <Label htmlFor={`c${i}-gender`}>Gender (optional)</Label>
              <select id={`c${i}-gender`} className={selectClass} value={c.gender} onChange={(e) => setChild(i, { gender: e.target.value })}>
                <option value="">Prefer not to say</option>
                <option value="MALE">Male</option>
                <option value="FEMALE">Female</option>
                <option value="OTHER">Other</option>
              </select>
            </div>
            <div className="space-y-1.5 sm:col-span-2"><Label htmlFor={`c${i}-grade`}>School grade this year</Label><Input id={`c${i}-grade`} required maxLength={50} placeholder="e.g. Prep, Year 3" value={c.grade} onChange={(e) => setChild(i, { grade: e.target.value })} /></div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`c${i}-med`}>Allergies or medical needs (optional)</Label>
            <Textarea id={`c${i}-med`} rows={3} maxLength={1000} value={c.medicalNotes} onChange={(e) => setChild(i, { medicalNotes: e.target.value })} />
          </div>
          {children.length > 1 && (
            <Button type="button" variant="outline" size="sm" onClick={() => setChildren((rows) => rows.filter((_, j) => j !== i))}>Remove child {i + 1}</Button>
          )}
        </fieldset>
      ))}
      {children.length < MAX_REGISTRATION_CHILDREN && (
        <Button type="button" variant="outline" onClick={() => setChildren((rows) => [...rows, { ...emptyChild }])}>Add another child</Button>
      )}

      <fieldset className="space-y-4">
        <legend className="text-lg font-semibold">Emergency contact</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5"><Label htmlFor="e-name">Name</Label><Input id="e-name" required maxLength={EMERGENCY_NAME_MAX} value={emergency.name} onChange={(e) => setEmergency({ ...emergency, name: e.target.value })} /></div>
          <div className="space-y-1.5"><Label htmlFor="e-phone">Phone</Label><Input id="e-phone" type="tel" required maxLength={50} value={emergency.phone} onChange={(e) => setEmergency({ ...emergency, phone: e.target.value })} /></div>
        </div>
      </fieldset>

      <div className="space-y-1.5">
        <Label htmlFor="notes">Anything else we should know (optional)</Label>
        <Textarea id="notes" rows={3} maxLength={1000} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </div>

      <div className="space-y-3">
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={photoConsent} onChange={(e) => setPhotoConsent(e.target.checked)} className="mt-0.5 size-4" />
          <span>I consent to my children being photographed at Sunday School activities.</span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" required checked={privacyConsent} onChange={(e) => setPrivacyConsent(e.target.checked)} className="mt-0.5 size-4" />
          <span>I have read the <Link href="/privacy" target="_blank" rel="noopener noreferrer" className="text-primary underline">privacy notice</Link> and agree the church may keep these details to run Sunday School.</span>
        </label>
      </div>

      <TurnstileWidget key={widgetKey} onToken={setTurnstileToken} />
      <FormFeedback state={{ error }} />
      <Button type="submit" disabled={pending} className="min-h-11 w-full sm:min-h-0 sm:w-auto">{pending ? "Sending…" : "Send registration"}</Button>
    </form>
  )
}

/** One parent's four required contact fields. */
function ParentFields({ legend, idPrefix, value, onChange }: Readonly<{ legend: string; idPrefix: string; value: ParentRow; onChange: (v: ParentRow) => void }>) {
  return (
    <fieldset className="space-y-4">
      <legend className="text-lg font-semibold">{legend}</legend>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5"><Label htmlFor={`${idPrefix}-first`}>First name</Label><Input id={`${idPrefix}-first`} required maxLength={100} autoComplete={`section-${idPrefix} given-name`} value={value.firstName} onChange={(e) => onChange({ ...value, firstName: e.target.value })} /></div>
        <div className="space-y-1.5"><Label htmlFor={`${idPrefix}-last`}>Last name</Label><Input id={`${idPrefix}-last`} required maxLength={100} autoComplete={`section-${idPrefix} family-name`} value={value.lastName} onChange={(e) => onChange({ ...value, lastName: e.target.value })} /></div>
        <div className="space-y-1.5"><Label htmlFor={`${idPrefix}-email`}>Email</Label><Input id={`${idPrefix}-email`} type="email" required maxLength={255} autoComplete={`section-${idPrefix} email`} value={value.email} onChange={(e) => onChange({ ...value, email: e.target.value })} /></div>
        <div className="space-y-1.5"><Label htmlFor={`${idPrefix}-mobile`}>Mobile</Label><Input id={`${idPrefix}-mobile`} type="tel" required maxLength={50} autoComplete={`section-${idPrefix} tel`} value={value.mobile} onChange={(e) => onChange({ ...value, mobile: e.target.value })} /></div>
      </div>
    </fieldset>
  )
}
