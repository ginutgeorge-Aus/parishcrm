import type { Metadata } from "next"
import { SundaySchoolRegistrationForm } from "./SundaySchoolRegistrationForm"
import { getChurchSettings } from "@/lib/churchSettings"
import { currentSchoolYear } from "@/lib/sundaySchool"
import { requireFeature } from "@/lib/featureFlags"

export const metadata: Metadata = {
  title: "Sunday School Registration",
  robots: { index: false },
}

export default async function SundaySchoolFormPage() {
  // Gated here, not in a layout: /sundayschoolform/success must stay reachable if the flag flips after a submit.
  await requireFeature("sundaySchoolRegistration")
  const { name } = await getChurchSettings()
  return <SundaySchoolRegistrationForm churchName={name} year={currentSchoolYear()} />
}
