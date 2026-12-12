import type { Metadata } from "next"
import { SundaySchoolRegistrationForm } from "./SundaySchoolRegistrationForm"
import { getChurchSettings } from "@/lib/churchSettings"

export const metadata: Metadata = {
  title: "Sunday School Registration",
  robots: { index: false },
}

export default async function SundaySchoolFormPage() {
  const { name } = await getChurchSettings()
  return <SundaySchoolRegistrationForm churchName={name} />
}
