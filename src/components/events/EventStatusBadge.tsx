import { StatusPill, type StatusTone } from "@/components/shared/StatusPill"
import { eventStatus, type EventStatus } from "@/lib/eventStatus"

const TONE: Record<EventStatus, StatusTone> = { Draft: "neutral", Published: "success", Closed: "warning" }

/**
 * Draft / Published / Closed badge for an event. The text carries the status,
 * so colour is never the only signal.
 * @param props the event's `isPublished` and `registrationClosed` flags
 */
export function EventStatusBadge({
  isPublished,
  registrationClosed,
  className,
}: Readonly<{ isPublished: boolean; registrationClosed: boolean; className?: string }>) {
  const status = eventStatus({ isPublished, registrationClosed })
  return <StatusPill tone={TONE[status]} className={className}>{status}</StatusPill>
}
