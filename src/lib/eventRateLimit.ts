import { NextResponse } from "next/server"
import { dbRateLimit } from "@/lib/dbRateLimit"

/**
 * Public event POST throttle (10 requests per IP per minute, Postgres-backed so it
 * survives restarts). Returns a 429 response when over budget, otherwise null.
 * @param prefix rate-limit key prefix identifying the endpoint
 * @param ip client rate key
 */
export async function eventPostThrottle(prefix: string, ip: string): Promise<NextResponse | null> {
  if (await dbRateLimit(`${prefix}:${ip}`, 10, 60_000)) return null
  return NextResponse.json({ error: "Too many requests" }, { status: 429 })
}
