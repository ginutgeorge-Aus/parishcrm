import { redirect } from "next/navigation"

// Service types moved to /attendance/service-types; keep old bookmarks working.
export default function LegacyServiceTypesRedirect() {
  redirect("/attendance/service-types")
}
