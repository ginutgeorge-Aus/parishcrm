"use server"

import { headers } from "next/headers"
import { redirect } from "next/navigation"
import { z } from "zod"
import { guardedAction } from "@/lib/guardedAction"
import { resolveClientIp } from "@/lib/clientIp"
import { applyRosterResponse } from "@/lib/rosterConfirm"
import { ROSTER_RESPOND_TOKEN_RE } from "@/lib/rosterRespondPath"

/** Token argument: any string (the format is checked in the handler). */
const tokenArg = z.string()

/**
 * Public (unauthenticated) confirm/decline submit for the roster link page. The
 * signed, expiring token is the only credential and carries the action. Always
 * redirects back to the token page, which shows the outcome (or the same
 * "link not valid" message for any failure); a state change needs this POST, so
 * mail scanners that merely fetch the link never confirm or decline anyone.
 * @param token the signed token from the page path
 */
export async function respondToRoster(token: string): Promise<void> {
  // Public action: no session. A non-string token (only a hand-crafted call) is refused as a no-op;
  // a malformed string is not applied and the page shows the generic invalid-link message for it.
  return guardedAction({ guard: "public", args: z.tuple([tokenArg]), denied: undefined }, [token], async (_ctx, [token]) => {
    if (ROSTER_RESPOND_TOKEN_RE.test(token)) await applyRosterResponse(token, resolveClientIp(await headers()))
    redirect(`/roster/respond/${encodeURIComponent(token)}`)
  })
}
