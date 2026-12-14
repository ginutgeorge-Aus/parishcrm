import "server-only"
import { auth } from "@/auth"
import { actorId } from "@/lib/actor"

/**
 * Numeric id of the signed-in user, or null when there is no valid session.
 * Account-security actions act on the session user only (no userId argument, so no IDOR surface).
 */
export async function sessionUserId(): Promise<number | null> {
  const session = await auth()
  try {
    return actorId(session)
  } catch {
    return null
  }
}
