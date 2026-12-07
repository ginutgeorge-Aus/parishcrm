import type { GroupAddRequestStatus } from "@/lib/generated/prisma/enums"

/** What a leader sees for their own add request: status only, never a reason. */
export const REQUEST_STATUS_LABELS: Record<GroupAddRequestStatus, string> = {
  PENDING: "Pending",
  APPROVED: "Approved",
  REJECTED: "Rejected",
}
