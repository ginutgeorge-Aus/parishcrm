import type { Metadata } from "next"
import { SundaySchoolRegistrationForm } from "./SundaySchoolRegistrationForm"
import { getChurchSettings } from "@/lib/churchSettings"
import { readSundaySchoolPaymentSettings } from "@/lib/sundaySchoolPaymentSettings"
import { requireFeature } from "@/lib/featureFlags"

export const metadata: Metadata = {
  title: "Sunday School Registration",
  robots: { index: false },
}

export default async function SundaySchoolFormPage() {
  // Gated here, not in a layout: /sundayschoolform/success must stay reachable if the flag flips after a submit.
  await requireFeature("sundaySchoolRegistration")
  const [{ name }, pay] = await Promise.all([getChurchSettings(), readSundaySchoolPaymentSettings()])
  const { paymentRequired, feePerChildCents, cardAvailable, bankAvailable } = pay
  return <SundaySchoolRegistrationForm churchName={name} payment={{ paymentRequired, feePerChildCents, cardAvailable, bankAvailable }} />
}
