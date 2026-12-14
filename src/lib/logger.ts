import { trace } from "@opentelemetry/api"
import { captureError, scrubContact } from "@/lib/errorCapture"

/**
 * Thin structured logger.
 *
 * Emits one JSON object per line to stdout/stderr — the same `{ level, message, … }`
 * shape already used ad-hoc in `instrumentation.ts` and `env-check` — so container
 * logs are greppable and App Insights ingests them as structured traces.
 *
 * The correlation id is the **active OpenTelemetry span's traceId**, which is
 * exactly the App Insights *operation Id*. A log line and the request it belongs
 * to therefore share one id — you can pivot from any log line to the full request
 * trace in App Insights, or `grep <id>` the container logs for one request's whole
 * trail. The OTel context manager (installed by `@azure/monitor-opentelemetry`)
 * propagates the active span across `await`s automatically, so no id threading is
 * needed at call sites.
 *
 * When no span is active — local dev without App Insights, the Edge runtime, or
 * boot before the SDK starts — the id is simply omitted; logging still works.
 *
 * PII: never pass decrypted fields or member PII in `message`/`fields`. Log ids
 * and non-sensitive context only (same rule as `onRequestError`). Prefer
 * `{ error: e instanceof Error ? e.message : String(e) }` over the raw error so a
 * stack never lands in Reader-visible logs.
 */
export type LogFields = Record<string, unknown>

type Level = "info" | "warn" | "error"

function correlationId(): string | undefined {
  const traceId = trace.getActiveSpan()?.spanContext().traceId
  // A never-sampled / invalid context reports the all-zero trace id — treat that
  // as "no correlation" rather than emitting a meaningless 000…0.
  if (!traceId || /^0+$/.test(traceId)) return undefined
  return traceId
}

const MAX_SCRUB_DEPTH = 4

/**
 * True for object literals and `Object.create(null)` objects: the only objects whose own keys are safe to clone.
 * Dates, Prisma Decimals, Maps and class instances are not plain.
 * @param value value to test
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Scrub one log value. Strings and Errors are scrubbed; plain objects and arrays are recursed (keys and values), bounded by depth.
 * Non-plain objects (Date, Prisma Decimal, anything with `toJSON`) are serialised via their own `toJSON` (result scrubbed) or
 * otherwise their own enumerable fields are cloned and scrubbed (what JSON.stringify would emit).
 * @param value value to scrub
 * @param depth current recursion depth
 */
function scrubValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") return scrubContact(value)
  if (value instanceof Error) return scrubContact(value.message)
  if (value === null || typeof value !== "object") return value
  // Depth guard FIRST: a toJSON that returns itself (or another non-plain object) would otherwise recurse unbounded.
  if (depth >= MAX_SCRUB_DEPTH) return "[truncated]"
  if (!Array.isArray(value) && !isPlainObject(value)) {
    const toJSON = (value as { toJSON?: unknown }).toJSON
    if (typeof toJSON === "function") return scrubValue((toJSON as () => unknown).call(value), depth + 1)
    // Class instance without toJSON: JSON.stringify would emit its enumerable fields, so scrub them like a plain object.
    return scrubEntries(value as Record<string, unknown>, depth + 1)
  }
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, depth + 1))
  return scrubEntries(value, depth + 1)
}

/**
 * Clone an object with scrubbed keys and values. Two keys that scrub to the same text (e.g. two email addresses, both
 * "[email]") keep distinct entries by suffixing the later ones with `#2`, `#3`, so no diagnostic value is overwritten.
 */
function scrubEntries(obj: Record<string, unknown>, depth: number): Record<string, unknown> {
  // Null prototype: a key named `__proto__` is then an ordinary own property, not the prototype setter.
  const out: Record<string, unknown> = Object.create(null)
  for (const [k, v] of Object.entries(obj)) {
    const base = scrubContact(k)
    let key = base
    for (let n = 2; Object.hasOwn(out, key); n++) key = `${base}#${n}`
    out[key] = scrubValue(v, depth)
  }
  return out
}

function scrubFields(fields?: LogFields): LogFields {
  return scrubEntries(fields ?? {}, 0)
}

function emit(level: Level, message: string, fields?: LogFields): void {
  const cid = correlationId()
  // Spread caller fields FIRST so the core metadata below always wins — a stray
  // `level`/`message`/`time`/`correlationId` key in `fields` must never clobber
  // the real values a log parser keys off.
  // Scrub emails/phones from EVERY string field, including nested objects and arrays
  // (e.g. an SMTP error that echoes the recipient, a `to` or `detail` field) so call
  // sites cannot forget.
  const safe = scrubFields(fields)
  const line = JSON.stringify({
    ...safe,
    level,
    message: scrubContact(message),
    ...(cid ? { correlationId: cid } : {}),
    time: new Date().toISOString(),
  })
  // Route by severity so container/Log-Analytics severity filters work.
  if (level === "error") {
    console.error(line)
    // Persist for the weekly error-issues cron. fields may carry a
    // structured route/errorType; fall back sensibly. Fire-and-forget.
    // Safe for any Node importer of logger.ts — captureError itself guards
    // the runtime and dynamic-imports prisma.
    captureError({
      errorType: typeof fields?.errorType === "string" ? fields.errorType : "LoggedError",
      // Scrub both before they reach the error table (captureError also applies scrubMessage to message).
      message: scrubContact(message),
      route: typeof fields?.route === "string" ? scrubContact(fields.route) : null,
      correlationId: cid ?? null,
    })
  } else if (level === "warn") console.warn(line)
  else console.log(line)
}

export const logger = {
  info: (message: string, fields?: LogFields) => emit("info", message, fields),
  warn: (message: string, fields?: LogFields) => emit("warn", message, fields),
  error: (message: string, fields?: LogFields) => emit("error", message, fields),
}
