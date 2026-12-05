import { NextResponse } from "next/server"
import { prisma } from "@/lib/prisma"
import { schedulerHealth } from "@/lib/jobStatus"
import { bearerOk } from "@/lib/cronAuth"

// Liveness + readiness probe for the container host. Public (no auth) —
// excluded from the middleware matcher. Never leak DB error detail in the body.
export const dynamic = "force-dynamic"

function wantsDetail(req: Request): boolean {
  if (new URL(req.url).searchParams.get("detail") !== "1") return false
  return bearerOk(req.headers.get("authorization"), process.env.CRON_SECRET ?? "")
}

/**
 * Liveness/readiness probe: 200 when the DB answers, 503 otherwise.
 * With `?detail=1` AND a valid `Authorization: Bearer <CRON_SECRET>` the body also
 * carries the running build version/commit (for the deploy gate + canary). A missing or
 * wrong bearer gets exactly the plain body, so the existence of detail is not revealed.
 * @returns JSON status (+ coarse scheduler state).
 */
export async function GET(req?: Request) {
  try {
    // Cheap readiness ping — no table, no business data. Constant SQL, no
    // interpolation, no user input — the one allowed raw query in the app.
    // nosemgrep: crm-no-raw-sql
    await prisma.$queryRaw`SELECT 1`
    // Plain body carries status only — version/db detail aids fingerprinting.
    // Version/commit are added only for an authenticated `?detail=1` request (below).
    // `scheduler` is coarse (ok|stale|off|unknown) and never fails the probe: a restart
    // loop would not fix a stuck timer, but monitors can alert on "stale".
    const body: Record<string, unknown> = { status: "ok", scheduler: await schedulerHealth() }
    if (req && wantsDetail(req)) {
      body.version = process.env.NEXT_PUBLIC_APP_VERSION ?? "dev"
      body.commit = process.env.NEXT_PUBLIC_GIT_SHA || null
    }
    return NextResponse.json(body, { status: 200 })
  } catch {
    return NextResponse.json({ status: "error" }, { status: 503 })
  }
}
