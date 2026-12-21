import type { Metadata } from "next"
import { SundaySchoolRegistrationForm } from "./SundaySchoolRegistrationForm"
import { getChurchSettings } from "@/lib/churchSettings"
import { currentSchoolYear } from "@/lib/sundaySchool"
import { readSundaySchoolPaymentSettings } from "@/lib/sundaySchoolPaymentSettings"
import { requireFeature } from "@/lib/featureFlags"

export const metadata: Metadata = {
  title: "Sunday School Registration",
  robots: { index: false },
}

export default async function SundaySchoolFormPage() {
  // Gated here, not in a layout: /sundayschoolform/success must stay reachable if the flag flips after a submit.
  await requireFeature("sundaySchoolRegistration")
  // A failed fee read shows the form without the payment step; the submit re-reads it and refuses to store a request it cannot price.
  const [{ name }, pay] = await Promise.all([getChurchSettings(), readSundaySchoolPaymentSettings().catch(() => null)])
  const payment = pay
    ? { paymentRequired: pay.paymentRequired, feePerChildCents: pay.feePerChildCents, cardAvailable: pay.cardAvailable, bankAvailable: pay.bankAvailable }
    : undefined
  return <SundaySchoolRegistrationForm churchName={name} year={currentSchoolYear()} payment={payment} />
}
