import type { UserRole } from "@/lib/generated/prisma/enums"

/** Display label per user role, shared by the Users page and the sidebar user menu. */
export const ROLE_LABELS: Record<UserRole, string> = {
  ADMIN: "Admin",
  PASTOR: "Pastor",
  VIEWER: "Viewer",
  AUDITOR: "Auditor",
  OFFICE_ADMIN: "Office Admin",
  EVENT_ORGANISER: "Event Organiser",
  HEADMASTER: "Headmaster",
  TEACHER: "Teacher",
}

/** One-line plain-English summary of what each role can do, shown under the role menu on the user form. */
export const ROLE_HELP: Record<UserRole, string> = {
  ADMIN: "Full access, including users and settings.",
  PASTOR: "Edits people and families, sees pastoral notes and runs accounting.",
  OFFICE_ADMIN: "Edits people and families, manages users (not admins, pastors or other Office Admins) and views accounting.",
  VIEWER: "Read-only access to people and families.",
  AUDITOR: "Read-only access to accounting. Cannot see people or families.",
  EVENT_ORGANISER: "Runs only the events they are assigned, including registrations. Cannot see people, families or accounting.",
  HEADMASTER: "Runs Sunday school: classes, teachers and attendance.",
  TEACHER: "Takes attendance for their own Sunday school classes only.",
}
