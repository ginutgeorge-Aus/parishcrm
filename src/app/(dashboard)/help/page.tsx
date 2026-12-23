import { auth } from "@/auth"
import { canViewAccounting, canEdit, canEditOrOrganise, isAdmin } from "@/lib/roleGuard"
import { PageHeader } from "@/components/shared/PageHeader"

export const metadata = { title: "Help & Getting Started" }

export default async function HelpPage() {
  const session = await auth()
  const role = session?.user?.role
  const showContent = canEdit(role)
  // Event organisers check in attendees for their own events, so they see the Check-in section too.
  const showCheckIn = canEditOrOrganise(role)
  const showAccounting = canViewAccounting(role)

  return (
    <div className="max-w-2xl space-y-8">
      <PageHeader title="Help &amp; Getting Started" />

      <section className="space-y-2">
        <h2 className="text-lg font-medium">Login &amp; password</h2>
        <ul className="list-disc pl-5 text-sm text-muted-foreground space-y-1">
          <li>Log in with your email. On a new device you&apos;ll get a one-time code by email.</li>
          <li>Tick &ldquo;Remember this device&rdquo; to skip the code for 14 days on that device.</li>
          <li>Forgot your password? Use &ldquo;Forgot password&rdquo; on the login page.</li>
          <li>Manage your trusted devices and sign-outs from your account page.</li>
        </ul>
      </section>

      {showContent && (
        <section className="space-y-2">
          <h2 className="text-lg font-medium">People &amp; Families</h2>
          <ul className="list-disc pl-5 text-sm text-muted-foreground space-y-1">
            <li>Add a family from Families &rarr; &ldquo;New family&rdquo;, then add members to it.</li>
            <li>Edit a family or person from their detail page.</li>
            <li>You can email a family a secure self-update link to confirm their own details.</li>
          </ul>
        </section>
      )}

      <section className="space-y-2">
        <h2 className="text-lg font-medium">Feedback &amp; bug reports</h2>
        <ul className="list-disc pl-5 text-sm text-muted-foreground space-y-1">
          <li>Use the &ldquo;Feedback&rdquo; button in the sidebar — choose Bug, Feature, or Idea.</li>
          <li>Track what you&apos;ve sent and its status (Open / Resolved / Won&apos;t-fix) under &ldquo;My Feedback&rdquo;.</li>
        </ul>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-medium">Events</h2>
        <ul className="list-disc pl-5 text-sm text-muted-foreground space-y-1">
          <li>Browse events in the Events section.</li>
          {showContent && <li>Create events and manage registrations.</li>}
        </ul>
      </section>

      {showCheckIn && (
        <section className="space-y-2">
          <h2 className="text-lg font-medium">Check-in</h2>
          <ul className="list-disc pl-5 text-sm text-muted-foreground space-y-1">
            <li>Open an event and choose its check-in view to mark attendees as they arrive.</li>
            <li>Event organisers can check in attendees for the events they manage.</li>
          </ul>
        </section>
      )}

      {showContent && (
        <section className="space-y-2">
          <h2 className="text-lg font-medium">Fundraisers</h2>
          <ul className="list-disc pl-5 text-sm text-muted-foreground space-y-1">
            <li>An event can have one fundraiser, set up from the event&apos;s fundraiser tab.</li>
            <li>Add an entry per family (or an outside buyer), with a quantity and pickup or delivery.</li>
            <li>Record cash or bank payments against an entry; totals and balances update automatically.</li>
            <li>Send payment reminders from the fundraiser page.</li>
          </ul>
        </section>
      )}

      {showContent && (
        <section className="space-y-2">
          <h2 className="text-lg font-medium">Venue usage</h2>
          <ul className="list-disc pl-5 text-sm text-muted-foreground space-y-1">
            <li>If enabled by an admin, a Venue bookings link appears in the sidebar.</li>
            <li>Use it to record and review who is using the church venue and when.</li>
          </ul>
        </section>
      )}

      {isAdmin(role) && (
        <section className="space-y-2">
          <h2 className="text-lg font-medium">Settings</h2>
          <ul className="list-disc pl-5 text-sm text-muted-foreground space-y-1">
            <li>Admins configure church details, branding, email, members and receipts from App Settings in the sidebar.</li>
            <li>Manage staff accounts and roles from the Users link under Settings in the sidebar.</li>
          </ul>
        </section>
      )}

      {showAccounting && (
        <section className="space-y-2">
          <h2 className="text-lg font-medium">Accounting</h2>
          <ul className="list-disc pl-5 text-sm text-muted-foreground space-y-1">
            <li>View transactions and financial reports from the Accounting section (entry depends on your role).</li>
          </ul>
        </section>
      )}
    </div>
  )
}
