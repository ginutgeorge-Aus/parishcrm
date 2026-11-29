import * as React from "react"
import { Button, Heading, Section, Text } from "@react-email/components"
import { EmailLayout } from "@/lib/emails/EmailLayout"

export type RosterAssignmentData = {
  /** "assigned" = sent when staff roster the person; "reminder" = sent N days before the service. */
  kind: "assigned" | "reminder"
  churchName: string
  firstName: string
  roleName: string
  serviceTitle: string
  serviceWhenLabel: string
  location?: string
  /** One-tap confirm page link (signed token). */
  confirmUrl: string
  /** One-tap decline page link (signed token). */
  declineUrl: string
}

const label = { fontSize: "13px", color: "#64748b", margin: "0" } as const
const value = { fontSize: "14px", color: "#0f172a", margin: "0 0 8px", fontWeight: 600 } as const

/**
 * Subject line for a roster email. Carries only staff-authored titles: no recipient PII.
 * @param data - Email content.
 */
export function rosterEmailSubject(data: Pick<RosterAssignmentData, "kind" | "serviceTitle">): string {
  return data.kind === "assigned" ? `You're rostered — ${data.serviceTitle}` : `Roster reminder — ${data.serviceTitle}`
}

/**
 * Volunteer roster email (assignment notice or upcoming-service reminder) with confirm/decline links.
 * @param props - Email content.
 */
export function RosterAssignmentEmail(props: Readonly<RosterAssignmentData>) {
  const assigned = props.kind === "assigned"
  return (
    <EmailLayout previewText={rosterEmailSubject(props)} churchName={props.churchName}>
      <Heading as="h2" style={{ fontSize: "20px", color: "#0f172a" }}>
        {assigned ? "You've been rostered" : "Roster reminder"}
      </Heading>
      <Text style={{ fontSize: "14px", color: "#334155" }}>
        Hi {props.firstName},{" "}
        {assigned
          ? "you have been rostered to serve at an upcoming service."
          : "this is a reminder that you are rostered to serve at an upcoming service."}{" "}
        Please let us know whether you can make it.
      </Text>
      <Section>
        <Text style={label}>Service</Text>
        <Text style={value}>{props.serviceTitle}</Text>
        <Text style={label}>Role</Text>
        <Text style={value}>{props.roleName}</Text>
        <Text style={label}>When</Text>
        <Text style={value}>{props.serviceWhenLabel}</Text>
        {props.location ? (
          <>
            <Text style={label}>Where</Text>
            <Text style={value}>{props.location}</Text>
          </>
        ) : null}
      </Section>
      <Section>
        <Button href={props.confirmUrl} style={{ backgroundColor: "#0f766e", color: "#ffffff", padding: "10px 18px", borderRadius: "6px", fontSize: "14px" }}>
          Confirm
        </Button>
        <Text style={{ fontSize: "13px", color: "#64748b" }}>
          Can&apos;t make it? <a href={props.declineUrl}>Decline</a> so we can find someone else.
        </Text>
      </Section>
    </EmailLayout>
  )
}
