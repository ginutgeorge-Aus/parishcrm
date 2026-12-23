import * as React from "react"
import { Heading, Text, Section, Button } from "@react-email/components"
import { EmailLayout } from "@/lib/emails/EmailLayout"
import { PRIMARY_DARK_HEX } from "@/lib/theme/palette"

export type WaitlistSeatData = {
  churchName: string
  eventTitle: string
  recipientName: string
  ticketName: string
  eventUrl: string
}

/**
 * Email telling a waitlist entrant that a seat has opened up.
 * @param props - Church, event, recipient and registration link.
 * @returns the React Email element tree.
 */
export function WaitlistSeatEmail(props: Readonly<WaitlistSeatData>) {
  return (
    <EmailLayout previewText={`A seat is available: ${props.eventTitle}`} churchName={props.churchName}>
      <Heading as="h2" style={{ fontSize: "20px", color: "#0f172a" }}>
        A seat is available — {props.eventTitle}
      </Heading>
      <Text style={{ fontSize: "14px", color: "#334155" }}>Hi {props.recipientName},</Text>
      <Text style={{ fontSize: "14px", color: "#334155" }}>
        Good news: a {props.ticketName} seat has opened up. Seats are first come, first served, so please register soon if you would
        still like to come.
      </Text>
      <Section style={{ marginTop: "16px" }}>
        <Button
          href={props.eventUrl}
          style={{ background: PRIMARY_DARK_HEX, color: "#fff", padding: "10px 16px", borderRadius: "6px", fontSize: "14px" }}
        >
          Register now
        </Button>
      </Section>
    </EmailLayout>
  )
}
