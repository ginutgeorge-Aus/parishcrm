import { requireFeature } from "@/lib/featureFlags"

/** Blocks this segment (404) while Sunday School parent registration is off. */
export default async function SundaySchoolRegistrationsFeatureLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  await requireFeature("sundaySchoolRegistration")
  return children
}
