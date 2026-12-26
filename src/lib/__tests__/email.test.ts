/** @jest-environment node */
import { ResendError } from "@/lib/resendTransport"
import * as React from "react"
import { render } from "@react-email/render"
import { sendWelcomeEmail, sendPasswordResetEmail, sendRegistrationConfirmationEmail, sendMembershipNotificationEmail, isTransientSmtpError, isAmbiguousDeliveryError, EMAIL_NOT_CONFIGURED, sendEmail, appendEmailFooter, describeSendError, mailFrom, scrubAddresses, splitRecipients } from "@/lib/email"
import { WelcomeEmail } from "@/lib/emails/WelcomeEmail"
import { ReceiptEmail, type ReceiptData } from "@/lib/emails/ReceiptEmail"

// Mock nodemailer.createTransport to capture sendMail calls
const sendMailMock = jest.fn<
  Promise<{ messageId: string; accepted: string[]; rejected: string[] }>,
  [Record<string, unknown>]
>(async () => ({
  messageId: "test-id",
  accepted: ["test@example.com"],
  rejected: [],
}))

jest.mock("nodemailer", () => ({
  createTransport: () => ({
    sendMail: sendMailMock,
  }),
}))

const appSettingFindUnique = jest.fn<Promise<{ value: string } | null>, [unknown]>(async () => null)
jest.mock("@/lib/prisma", () => ({
  prisma: { appSetting: { findUnique: (...a: unknown[]) => appSettingFindUnique(a[0]) } },
}))

describe("email", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    appSettingFindUnique.mockResolvedValue(null)
    process.env.GMAIL_USER = "test@gmail.com"
    process.env.GMAIL_APP_PASSWORD = "test-password"
    process.env.CHURCH_NAME = "Test Church"
    delete process.env.MEMBERSHIP_SECRETARY_EMAIL
  })

  describe("sendMembershipNotificationEmail destination precedence", () => {
    it("uses the membershipSecretaryEmail AppSetting when set", async () => {
      appSettingFindUnique.mockResolvedValue({ value: "  db@example.com  " })
      process.env.MEMBERSHIP_SECRETARY_EMAIL = "env@example.com"
      await sendMembershipNotificationEmail("Jane Doe")
      expect(sendMailMock).toHaveBeenCalledTimes(1)
      expect(sendMailMock.mock.calls[0][0].to).toEqual(["db@example.com"])
    })

    it("falls back to the env var when the AppSetting is blank", async () => {
      appSettingFindUnique.mockResolvedValue({ value: "   " })
      process.env.MEMBERSHIP_SECRETARY_EMAIL = "env@example.com"
      await sendMembershipNotificationEmail("Jane Doe")
      expect(sendMailMock.mock.calls[0][0].to).toEqual(["env@example.com"])
    })

    it("falls back to GMAIL_USER when neither is set", async () => {
      await sendMembershipNotificationEmail("Jane Doe")
      expect(sendMailMock.mock.calls[0][0].to).toEqual(["test@gmail.com"])
    })

    it("does not leak the applicant name into the email subject", async () => {
      await sendMembershipNotificationEmail("Jane Doe")
      expect(String(sendMailMock.mock.calls[0][0].subject)).not.toContain("Jane Doe")
    })

    it("attaches the application PDF when a buffer is provided", async () => {
      await sendMembershipNotificationEmail("Jane Doe", Buffer.from("%PDF-fake"))
      const call = sendMailMock.mock.calls[0][0] as unknown as Record<string, unknown>
      const attachments = call.attachments as { filename: string; content: Buffer; contentType: string }[]
      expect(attachments).toHaveLength(1)
      expect(attachments[0].filename).toBe("membership-Jane_Doe.pdf")
      expect(attachments[0].contentType).toBe("application/pdf")
      expect(Buffer.isBuffer(attachments[0].content)).toBe(true)
    })

    it("omits attachments when no PDF is provided", async () => {
      await sendMembershipNotificationEmail("Jane Doe")
      const call = sendMailMock.mock.calls[0][0] as unknown as Record<string, unknown>
      expect(call.attachments).toBeUndefined()
    })
  })

  // an SMTP socket error AFTER the message body is submitted (Gmail may
  // have accepted it but the ack was lost) must NOT be auto-retried, or a second
  // copy of a receipt/reset/invite goes out. Only pre-submission failures — where
  // the message provably never left — are safe to retry.
  describe("SMTP error phase classification", () => {
    it("retries pre-submission failures (connection/DNS/TLS never sent the message)", () => {
      for (const code of ["ECONNREFUSED", "EDNS", "EAI_AGAIN", "ECONNECTION", "ETLS"]) {
        expect(isTransientSmtpError({ code })).toBe(true)
      }
      // 4xx SMTP reply = server rejected before accepting → not delivered → retry.
      expect(isTransientSmtpError({ responseCode: 421 })).toBe(true)
      expect(isTransientSmtpError({ responseCode: 451 })).toBe(true)
    })

    it("does NOT retry post-submission-ambiguous socket errors (may already be delivered)", () => {
      for (const code of ["ETIMEDOUT", "ECONNRESET", "ESOCKET", "EPIPE"]) {
        expect(isTransientSmtpError({ code })).toBe(false)
        expect(isAmbiguousDeliveryError({ code })).toBe(true)
      }
    })

    it("keeps CONN-tagged socket errors ambiguous (nodemailer also tags post-DATA socket timeouts CONN)", () => {
      for (const code of ["ETIMEDOUT", "ECONNRESET", "ESOCKET"]) {
        expect(isAmbiguousDeliveryError({ code, command: "CONN" })).toBe(true)
      }
    })

    it("does not retry permanent auth failures", () => {
      expect(isTransientSmtpError({ responseCode: 535 })).toBe(false)
      expect(isAmbiguousDeliveryError({ responseCode: 535 })).toBe(false)
    })

    it("treats pre-submission failures as unambiguous (they never reached the server)", () => {
      expect(isAmbiguousDeliveryError({ code: "ECONNREFUSED" })).toBe(false)
    })
  })

  describe("ambiguous-delivery handling", () => {
    it("sends once (no retry), alerts the owner, and rethrows on an ambiguous socket error", async () => {
      appSettingFindUnique.mockResolvedValue({ value: "owner@example.com" })
      // ETIMEDOUT could be a lost post-DATA ack — message may have been delivered.
      sendMailMock.mockRejectedValueOnce({ code: "ETIMEDOUT" })
      await expect(sendPasswordResetEmail("user@example.com", "https://reset/x")).rejects.toBeDefined()
      // 1 send attempt (NOT retried) + 1 owner-alert send = 2 total.
      expect(sendMailMock).toHaveBeenCalledTimes(2)
      expect(sendMailMock.mock.calls[1][0].to).toEqual(["owner@example.com"])
      // Owner alert must say delivery is unknown, not "failed" (it may have gone out).
      expect(String(sendMailMock.mock.calls[1][0].subject).toLowerCase()).toContain("unknown")
    })
  })

  describe("owner alert redaction", () => {
    it("does not forward raw SMTP error text (which may echo a recipient address) to the owner", async () => {
      appSettingFindUnique.mockResolvedValue({ value: "owner@example.com" })
      sendMailMock.mockRejectedValueOnce(
        Object.assign(new Error("Invalid recipient parent@example.com: 550 5.1.1 user unknown"), {
          code: "EENVELOPE",
          responseCode: 550,
        }),
      )
      await expect(sendPasswordResetEmail("parent@example.com", "https://reset/x")).rejects.toBeDefined()
      const alertText = String(sendMailMock.mock.calls[1][0].text)
      expect(alertText).not.toContain("parent@example.com")
      expect(alertText).toContain("EENVELOPE")
      expect(alertText).toContain("550")
    })
  })

  describe("describeSendError", () => {
    it.each([
      [{ code: "EAUTH", responseCode: 535 }, "EAUTH, SMTP 535"],
      [{ code: "validation_error", status: 422 }, "validation_error, HTTP 422"],
      [{ code: "bad@example.com" }, "unknown error"],
      [new Error("550 parent@example.com rejected"), "unknown error"],
      ["parent@example.com", "unknown error"],
      [null, "unknown error"],
      [new ResendError("Resend request failed (network error or timeout) parent@example.com", undefined, true), "network error or timeout"],
      [new ResendError("rejected parent@example.com", undefined, false), "unknown error"],
    ])("describes %p as %s", (cause, expected) => {
      expect(describeSendError(cause)).toBe(expected)
    })
  })

  describe("not-configured error code", () => {
    it("rejects with code EMAIL_NOT_CONFIGURED when no SMTP creds and no Resend key", async () => {
      delete process.env.GMAIL_USER
      delete process.env.GMAIL_APP_PASSWORD
      delete process.env.RESEND_API_KEY
      await expect(sendPasswordResetEmail("user@example.com", "https://reset/x")).rejects.toMatchObject({ code: EMAIL_NOT_CONFIGURED })
      expect(sendMailMock).not.toHaveBeenCalled()
    })
  })

  describe("sendWelcomeEmail", () => {
    it("sends a welcome email with subject and both urls", async () => {
      await sendWelcomeEmail("u@x.com", {
        name: "Jane",
        role: "Office Admin",
        setPasswordUrl: "https://a/reset-password?token=t",
        helpUrl: "https://a/help",
      })

      expect(sendMailMock).toHaveBeenCalledTimes(1)
      const arg = sendMailMock.mock.calls[0][0] as unknown as Record<string, unknown>

      expect(arg.to).toEqual(["u@x.com"])
      expect(String(arg.subject)).toContain("set your password")
      expect(String(arg.html)).toContain("https://a/reset-password?token=t")
      expect(String(arg.text)).toContain("https://a/help")
    })
  })

  describe("template components render slots", () => {
    it("renders welcome slots and keeps the button link", async () => {
      const html = await render(
        React.createElement(WelcomeEmail, {
          setPasswordUrl: "https://x/set",
          helpUrl: "https://x/help",
          churchName: "Example Church",
          intro: "Hello Jane,",
          body: "Body text here.",
          signoff: "Signoff line.",
        }),
      )
      expect(html).toContain("Hello Jane,")
      expect(html).toContain("Body text here.")
      expect(html).toContain("https://x/set")
    })

    it("renders the receipt signoff and keeps the amount/ABN", async () => {
      const data: ReceiptData = {
        transactionId: 7, date: "01/07/2025", description: "Offering", amount: "$50.00",
        type: "INCOME", account: "General", churchName: "Example Church",
        churchAddress: "1 St", churchAbn: "11 222 333 444", churchEmail: "c@x.com",
      }
      const html = await render(React.createElement(ReceiptEmail, { data, intro: "Thank you!", signoff: "Keep this receipt." }))
      expect(html).toContain("Thank you!")
      expect(html).toContain("Keep this receipt.")
      expect(html).toContain("$50.00")
      expect(html).toContain("11 222 333 444")
    })
  })

  describe("sendPasswordResetEmail", () => {
    it("sends a password reset email", async () => {
      await sendPasswordResetEmail("user@example.com", "https://reset.url/token=abc")

      expect(sendMailMock).toHaveBeenCalledTimes(1)
      const arg = sendMailMock.mock.calls[0][0] as unknown as Record<string, unknown>

      expect(arg.to).toEqual(["user@example.com"])
      expect(String(arg.subject)).toContain("Password Reset")
      expect(String(arg.html)).toContain("https://reset.url/token=abc")
    })
  })

  describe("sendRegistrationConfirmationEmail", () => {
    it("sends with subject, html, and attaches the ics when provided", async () => {
      await sendRegistrationConfirmationEmail("reg@example.com", {
        churchName: "Test Church",
        eventTitle: "Parish Picnic",
        eventDateLabel: "Tue 15 Jul 2026",
        registrantName: "Jane Doe",
        items: [{ quantity: 1, ticketName: "Adult", attendeeNames: ["Jane Doe"] }],
        totalLabel: "$20.00",
        payment: { bankBsb: "012-345", bankAccount: "12345678", reference: "REG-X" },
        ics: { content: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n", filename: "event.ics" },
      })
      expect(sendMailMock).toHaveBeenCalledTimes(1)
      const call = sendMailMock.mock.calls[0][0] as unknown as Record<string, unknown>
      expect(call.to).toEqual(["reg@example.com"])
      expect(String(call.subject)).toContain("Parish Picnic")
      expect(String(call.html)).toContain("Jane Doe")
      const attachments = call.attachments as { filename: string; contentType: string }[]
      expect(attachments[0].filename).toBe("event.ics")
      expect(attachments[0].contentType).toBe("text/calendar")
    })

    it("omits attachments when no ics provided", async () => {
      await sendRegistrationConfirmationEmail("reg@example.com", {
        churchName: "Test Church",
        eventTitle: "Talk",
        registrantName: "Jane",
        items: [{ quantity: 1, ticketName: "Free", attendeeNames: ["Jane"] }],
        totalLabel: "$0.00",
      })
      const call = sendMailMock.mock.calls[0][0] as unknown as Record<string, unknown>
      expect(call.attachments).toBeUndefined()
    })

    // the non-sendEmail senders (registration/reminder/receipt/dgr) used to
    // call transporter.sendMail directly, bypassing withRetry + owner alerting.
    // A permanent failure must now alert the owner and rethrow, same as sendEmail.
    it("alerts the owner and rethrows when the send permanently fails", async () => {
      appSettingFindUnique.mockResolvedValue({ value: "owner@example.com" })
      // 535 = auth failure → non-transient (no retry), immediate alert path.
      sendMailMock.mockRejectedValueOnce({ responseCode: 535 })
      await expect(
        sendRegistrationConfirmationEmail("reg@example.com", {
          churchName: "Test Church",
          eventTitle: "Talk",
          registrantName: "Jane",
          items: [{ quantity: 1, ticketName: "Free", attendeeNames: ["Jane"] }],
          totalLabel: "$0.00",
        }),
      ).rejects.toBeDefined()
      // Owner was looked up + a second (alert) send was issued.
      expect(appSettingFindUnique).toHaveBeenCalled()
      expect(sendMailMock).toHaveBeenCalledTimes(2)
      expect(sendMailMock.mock.calls[1][0].to).toEqual(["owner@example.com"])
    })
  })

  describe("splitRecipients", () => {
    it("keeps commas inside quoted display names", () => {
      expect(splitRecipients('"Doe, Jane" <jane@x.com>, b@y.com')).toEqual(['"Doe, Jane" <jane@x.com>', "b@y.com"])
    })

    it("keeps earlier recipients when a later entry has an unmatched quote", () => {
      expect(splitRecipients('a@x.com, bad\r\n"bad@z.com')).toEqual(["a@x.com"])
    })

    it("does not split inside a quoted display name containing an escaped quote", () => {
      expect(splitRecipients('"billing@example.net, Jane \\"J" <j@x.com>, b@y.com')).toEqual(['"billing@example.net, Jane \\"J" <j@x.com>', "b@y.com"])
    })

    it("splits a comma list into trimmed single addresses", () => {
      expect(splitRecipients("a@x.com, b@y.com ,, ")).toEqual(["a@x.com", "b@y.com"])
    })

    it("drops any entry containing CR/LF so it cannot inject a header line", () => {
      expect(splitRecipients("a@x.com\r\nBcc: evil@z.com, ok@x.com")).toEqual(["ok@x.com"])
    })

    it("keeps an address whose only CR/LF is edge whitespace: the trimmed value is clean, so a line-per-address list still works", () => {
      expect(splitRecipients("a@x.com,\r\nb@y.com\r\n")).toEqual(["a@x.com", "b@y.com"])
    })
  })

  describe("Resend transport (RESEND_API_KEY set)", () => {
    const fetchMock = jest.fn<Promise<Response>, [string, { body: string; headers: Record<string, string> }]>()
    const ok = () => new Response(JSON.stringify({ id: "msg_1" }), { status: 200 })

    beforeEach(() => {
      fetchMock.mockReset()
      fetchMock.mockImplementation(async () => ok())
      global.fetch = fetchMock as unknown as typeof fetch
      process.env.RESEND_API_KEY = "re_key"
      process.env.MAIL_FROM = "noreply@church.test"
      delete process.env.GMAIL_USER
      delete process.env.GMAIL_APP_PASSWORD
    })
    afterEach(() => {
      delete process.env.RESEND_API_KEY
      delete process.env.MAIL_FROM
    })

    it("sends via the Resend API from MAIL_FROM, not SMTP", async () => {
      await sendPasswordResetEmail("user@example.com", "https://reset/x")
      expect(sendMailMock).not.toHaveBeenCalled()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const body = JSON.parse(fetchMock.mock.calls[0][1].body)
      expect(body.from).toBe('"Test Church" <noreply@church.test>')
      expect(body.to).toEqual(["user@example.com"])
      expect(body.subject).toContain("Password Reset")
    })

    it("falls back to MAIL_FROM as the membership-notification destination", async () => {
      await sendMembershipNotificationEmail("Jane Doe")
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).to).toEqual(["noreply@church.test"])
    })

    it("alerts the owner with UNKNOWN wording when delivery is ambiguous", async () => {
      appSettingFindUnique.mockResolvedValue({ value: "owner@example.com" })
      fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"))
      fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"))
      fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"))
      await expect(sendPasswordResetEmail("user@example.com", "https://reset/x")).rejects.toBeDefined()
      // 3 internal Resend attempts (no outer retry on top) + 1 owner alert.
      expect(fetchMock).toHaveBeenCalledTimes(4)
      const alert = JSON.parse(fetchMock.mock.calls[3][1].body)
      expect(alert.to).toEqual(["owner@example.com"])
      expect(alert.subject.toLowerCase()).toContain("unknown")
    })

    it("still uses Gmail SMTP once RESEND_API_KEY is removed", async () => {
      delete process.env.RESEND_API_KEY
      process.env.GMAIL_USER = "test@gmail.com"
      process.env.GMAIL_APP_PASSWORD = "test-password"
      await sendPasswordResetEmail("user@example.com", "https://reset/x")
      expect(fetchMock).not.toHaveBeenCalled()
      expect(sendMailMock).toHaveBeenCalledTimes(1)
    })
  })
})

describe("email footer", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    appSettingFindUnique.mockResolvedValue(null)
    process.env.GMAIL_USER = "test@gmail.com"
    process.env.GMAIL_APP_PASSWORD = "test-password"
    process.env.CHURCH_NAME = "Test Church"
  })

  describe("appendEmailFooter", () => {
    it("inserts before </body>", () => {
      const r = appendEmailFooter("<html><body><p>Hi</p></body></html>", "Hi", "Foot")
      expect(r.html).toMatch(/<p>Hi<\/p><p style="[^"]*">Foot<\/p><\/body><\/html>$/)
    })
    it("matches </BODY> case-insensitively and uses the last one", () => {
      const r = appendEmailFooter("<BODY>a</BODY>", "a", "Foot")
      expect(r.html.endsWith("Foot</p></BODY>")).toBe(true)
    })
    it("appends when there is no body tag", () => {
      expect(appendEmailFooter("<p>Hi</p>", "Hi", "Foot").html).toMatch(/^<p>Hi<\/p><p style=.*>Foot<\/p>$/)
    })
    it("escapes HTML in the footer", () => {
      const r = appendEmailFooter("<body></body>", "", "<script>x</script> & co")
      expect(r.html).toContain("&lt;script&gt;x&lt;/script&gt; &amp; co")
      expect(r.html).not.toContain("<script>")
    })
    it("keeps footer line breaks in HTML via pre-line", () => {
      expect(appendEmailFooter("<body></body>", "", "A\nB").html).toMatch(/white-space:pre-line">A\nB<\/p>/)
    })
    it("is a no-op for an empty footer", () => {
      expect(appendEmailFooter("<body>a</body>", "a", "  ")).toEqual({ html: "<body>a</body>", text: "a" })
    })
    it("appends the footer to the text body", () => {
      expect(appendEmailFooter("<p/>", "Body", "Foot").text).toBe("Body\n\n—\nFoot")
    })
  })

  it("sendEmail delivers the saved footer in html and text", async () => {
    appSettingFindUnique.mockImplementation(async (args: unknown) =>
      (args as { where: { key: string } }).where.key === "emailFooter"
        ? { value: "This email was sent via the {churchName} CRM application." }
        : null,
    )
    await sendEmail("to@example.com", "Subj", "<html><body>x</body></html>", "x")
    const call = sendMailMock.mock.calls[0][0]
    expect(String(call.html)).toContain("This email was sent via the Test Church CRM application.</p></body>")
    expect(call.text).toBe("x\n\n—\nThis email was sent via the Test Church CRM application.")
  })

  it("sendEmail sends unchanged bodies when the footer is disabled", async () => {
    appSettingFindUnique.mockImplementation(async (args: unknown) =>
      (args as { where: { key: string } }).where.key === "emailFooter" ? { value: "" } : null,
    )
    await sendEmail("to@example.com", "Subj", "<body>x</body>", "x")
    const call = sendMailMock.mock.calls[0][0]
    expect(call.html).toBe("<body>x</body>")
    expect(call.text).toBe("x")
  })

  it("sendEmail fails fast without calling the transport when no valid recipient remains", async () => {
    await expect(sendEmail("a@x.com\r\nBcc: evil@z.com", "Subj", "<body>x</body>", "x")).rejects.toThrow("No valid recipient")
    expect(sendMailMock).not.toHaveBeenCalled()
  })
})

describe("mailFrom (AUD-5-44)", () => {
  it("returns a structured name/address pair, so a quote in the name cannot end the header early", () => {
    expect(mailFrom('Evil" <x@evil.test>, "Church', "noreply@church.test")).toEqual({
      name: 'Evil" <x@evil.test>, "Church',
      address: "noreply@church.test",
    })
  })
  it("drops control characters (header injection) from the display name", () => {
    expect(mailFrom("Church\r\nBcc: x@evil.test", "a@b.test").name).toBe("Church  Bcc: x@evil.test")
  })
})

describe("scrubAddresses (AUD-5-47)", () => {
  it("removes email addresses from a mail error message", () => {
    expect(scrubAddresses("550 5.1.1 <jane.doe@example.org>: Recipient rejected; also bob@x.co")).toBe(
      "550 5.1.1 <[address removed]>: Recipient rejected; also [address removed]",
    )
  })
  it("removes addresses whose local part contains or ends with an apostrophe", () => {
    expect(scrubAddresses("rejected o'connor@example.com and jane'@example.org")).toBe(
      "rejected [address removed] and [address removed]",
    )
  })
  it("removes addresses with a quoted local part", () => {
    expect(scrubAddresses('Contact "jane.doe"@example.com failed')).toBe("Contact [address removed] failed")
  })
  it("removes quoted local parts containing escaped quotes", () => {
    expect(scrubAddresses('bad "jane\\""@example.com and "a\\"b"@example.com end')).toBe("bad [address removed] and [address removed] end")
  })
  it("leaves a message without addresses alone", () => {
    expect(scrubAddresses("Connection timeout")).toBe("Connection timeout")
  })
})
