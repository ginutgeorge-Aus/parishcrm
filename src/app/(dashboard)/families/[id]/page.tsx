import { notFound, redirect } from "next/navigation"
import Link from "next/link"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { FAMILY_STATUS_LABELS } from "@/lib/familyLabels"
import { NOT_XFER } from "@/lib/xferAccount"
import { canEdit, isAdmin, canViewAccounting, canAccessAccounting, canViewPeople } from "@/lib/roleGuard"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { FollowUpCard } from "@/components/pastoral/FollowUpCard"
import { PersonCard } from "@/components/people/PersonCard"
import { PersonMobileList } from "@/components/people/PersonMobileList"
import { PermanentDeletePersonButton } from "@/components/people/DeletePersonButton"
import { restorePerson } from "@/lib/actions/person"
import { ArchiveFamilyButton } from "@/components/families/ArchiveFamilyButton"
import { PrintButton } from "@/components/ui/PrintButton"
import { InviteFamilyButton } from "@/components/family-update/InviteFamilyButton"
import { getEnabledFeatures } from "@/lib/featureFlags"
import { safeDecrypt } from "@/lib/crypto"
import { fmtAUD, safeDobDate, sumCents, centsToNumber } from "@/lib/formatting"
import { getFamilyLastUpdate } from "@/lib/familyActivity"
import { APP_LOCALE, APP_TIMEZONE } from "@/lib/appConfig"
import { parseRouteId } from "@/lib/validation"
import { EmptyState } from "@/components/shared/EmptyState"
import { UserPlus } from "lucide-react"

// Fetches the family + its active members and overlays the decrypted view
// fields. Returns null for "doesn't exist" and "archived" alike — archived
// families live only at /families/archived (ADMIN); blocking direct-URL
// access here keeps archived PII from loading for any canViewPeople role.
async function getFamilyForDisplay(id: number, includeIntake: boolean) {
  const family = await prisma.family.findUnique({
    where: { id },
    include: {
      // select only the columns PersonCard renders — never the encrypted
      // pastoralNotes/emergencyContact/notes/bankingName/hash columns.
      people: {
        where: { archivedAt: null }, // hide individually-archived members
        orderBy: [{ role: "asc" }, { firstName: "asc" }],
        select: {
          id: true, firstName: true, lastName: true, role: true,
          classification: true, dateOfBirth: true, email: true, mobile: true, deceasedAt: true,
        },
      },
    },
  })
  if (!family || family.archivedAt) return null

  const displayFamily = {
    ...family,
    address: family.address ? safeDecrypt(family.address) : null,
    suburb: family.suburb ? safeDecrypt(family.suburb) : null,
    state: family.state ? safeDecrypt(family.state) : null,
    postcode: family.postcode ? safeDecrypt(family.postcode) : null,
    homePhone: family.homePhone ? safeDecrypt(family.homePhone) : null,
    notes: family.notes ? safeDecrypt(family.notes) : null,
    // AUD-5-09: membership intake details (relatives, overseas address) are staff-only.
    intakeNotes: includeIntake && family.intakeNotes ? safeDecrypt(family.intakeNotes) : null,
    people: family.people.map((p) => ({
      ...p,
      email: p.email ? safeDecrypt(p.email) : null,
      mobile: p.mobile ? safeDecrypt(p.mobile) : null,
      dateOfBirth: p.dateOfBirth ? safeDobDate(safeDecrypt(p.dateOfBirth)) : null,
    })),
  }
  return { family, displayFamily }
}

type DisplayFamily = NonNullable<Awaited<ReturnType<typeof getFamilyForDisplay>>>["displayFamily"]

// Read-only: no giving access returns the empty shape so the caller never
// needs its own "can I see this" branch.
async function getFamilyGiving(familyId: number, canView: boolean) {
  const transactions = canView
    ? (await prisma.transaction.findMany({
        where: { familyId, isGiving: true, ...NOT_XFER },
        orderBy: { date: "desc" },
        select: { id: true, date: true, description: true, amount: true },
        take: 2000, // bound the per-family giving history scan
      })).map((t) => ({ ...t, description: safeDecrypt(t.description) }))
    : []

  const byYear = transactions.reduce<Record<number, typeof transactions>>((acc, t) => {
    // t.date is a UTC-midnight calendar anchor (see src/lib/reports/plHelpers.ts) —
    // use the UTC getter so negative-UTC-offset servers don't shift the bucket
    // back a year (gemini-nightly).
    const year = t.date.getUTCFullYear()
    if (!acc[year]) acc[year] = []
    acc[year].push(t)
    return acc
  }, {})
  const years = Object.keys(byYear).map(Number).sort((a, b) => b - a)
  return { byYear, years }
}

type GivingTxn = Awaited<ReturnType<typeof getFamilyGiving>>["byYear"][number][number]

function LastUpdateLine({ lastUpdate }: Readonly<{ lastUpdate: Awaited<ReturnType<typeof getFamilyLastUpdate>> }>) {
  if (!lastUpdate) return null
  return (
    <p className="text-sm text-muted-foreground mt-1">
      Last updated{" "}
      {lastUpdate.at.toLocaleString(APP_LOCALE, {
        day: "numeric", month: "short", year: "numeric",
        hour: "numeric", minute: "2-digit", timeZone: APP_TIMEZONE,
      })}
      {lastUpdate.kind === "self-update"
        ? ` ${lastUpdate.actorLabel}`
        : lastUpdate.kind === "admin"
          ? ` by ${lastUpdate.actorLabel}`
          : ""}
    </p>
  )
}

function FamilyActionButtons({
  familyId,
  memberCount,
  userCanEdit,
  userIsAdmin,
  primaryEmail,
  canInvite,
}: Readonly<{
  /** False while Family self-updates is off: hides the invite button. */
  canInvite: boolean
  familyId: number
  memberCount: number
  userCanEdit: boolean
  userIsAdmin: boolean
  primaryEmail: string
}>) {
  return (
    <div className="flex flex-wrap gap-2 print:hidden">
      <PrintButton />
      {userCanEdit && (
        <Button variant="outline" size="sm" asChild>
          <Link href={`/families/${familyId}/edit`}>Edit</Link>
        </Button>
      )}
      {userCanEdit && canInvite && (
        <InviteFamilyButton familyId={familyId} defaultEmail={primaryEmail} />
      )}
      {userIsAdmin && (
        <ArchiveFamilyButton familyId={familyId} memberCount={memberCount} />
      )}
    </div>
  )
}

function PendingUpdateBanner({ submissionId }: Readonly<{ submissionId: number }>) {
  return (
    <div className="rounded-md bg-warning/10 border border-warning/40 px-4 py-3 text-sm text-warning print:hidden">
      This family submitted updates awaiting review.{" "}
      <Link href={`/families/updates/${submissionId}`} className="underline font-medium">Review now</Link>
    </div>
  )
}

function FamilyInfoCard({ family }: Readonly<{ family: DisplayFamily }>) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Family info</CardTitle>
      </CardHeader>
      <CardContent className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
        <div>
          <span className="text-muted-foreground">Address</span>
          <p>{[family.address, family.suburb, family.state, family.postcode].filter(Boolean).join(", ") || "—"}</p>
        </div>
        <div>
          <span className="text-muted-foreground">Phone</span>
          <p>{family.homePhone ?? "—"}</p>
        </div>
        <div>
          <span className="text-muted-foreground">Status</span>
          <div className="mt-1 flex flex-wrap gap-1">
            <Badge>{FAMILY_STATUS_LABELS[family.status]}</Badge>
            {family.noGreetings && <Badge variant="outline">No greetings</Badge>}
          </div>
        </div>
        <div>
          <span className="text-muted-foreground">Joined</span>
          <p>
            {family.joinedDate
              ? family.joinedDate.toLocaleDateString(APP_LOCALE)
              : "—"}
          </p>
        </div>
        <div>
          <span className="text-muted-foreground">Marriage date</span>
          <p>
            {family.marriageDate
              ? family.marriageDate.toLocaleDateString(APP_LOCALE)
              : "—"}
          </p>
        </div>
        {family.memberNo && (
          <div>
            <span className="text-muted-foreground">Member No</span>
            <p>{family.memberNo}</p>
          </div>
        )}
        {family.notes && (
          <div className="sm:col-span-2">
            <span className="text-muted-foreground">Notes</span>
            <p className="mt-1 whitespace-pre-wrap">{family.notes}</p>
          </div>
        )}
        {family.intakeNotes && (
          <div className="sm:col-span-2">
            <span className="text-muted-foreground">Membership intake (staff only)</span>
            <p className="mt-1 whitespace-pre-wrap">{family.intakeNotes}</p>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

function MembersSection({
  familyId,
  people,
  userCanEdit,
}: Readonly<{
  familyId: number
  people: DisplayFamily["people"]
  userCanEdit: boolean
}>) {
  return (
    <div>
      <div className="flex items-center justify-between mb-3">
        <h3 className="font-semibold text-foreground">Members ({people.length})</h3>
        {/* With no members the empty state below carries Add member. */}
        {userCanEdit && people.length > 0 && (
          <Button size="sm" asChild className="print:hidden">
            <Link href={`/families/${familyId}/people/new`}>Add member</Link>
          </Button>
        )}
      </div>

      {people.length === 0 ? (
        <EmptyState
          icon={UserPlus}
          title="No members yet"
          headingLevel={4}
          description="Add the people who belong to this family."
          actions={userCanEdit ? [{ label: "Add member", href: `/families/${familyId}/people/new` }] : []}
        />
      ) : (
        <>
        <div className="hidden md:block overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Classification</TableHead>
              <TableHead>DOB</TableHead>
              <TableHead>Email</TableHead>
              <TableHead>Mobile</TableHead>
              <TableHead className="w-20"><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {people.map((person) => (
              <PersonCard key={person.id} person={person} />
            ))}
          </TableBody>
        </Table>
        </div>
        <PersonMobileList people={people} />
        </>
      )}
    </div>
  )
}

/**
 * ADMIN-only list of individually archived members (AUD-5-07) with Restore and Delete permanently,
 * so an archive is reversible and an archived name can be freed for reuse.
 * @param props the family id and its archived members (names only)
 * @returns the card, or null when no member is archived
 */
function ArchivedMembersCard({
  familyId,
  archived,
}: Readonly<{ familyId: number; archived: { id: number; firstName: string; lastName: string }[] }>) {
  if (archived.length === 0) return null
  return (
    <div className="rounded-lg border bg-card p-4 print:hidden">
      <h3 className="font-semibold text-foreground">Archived members ({archived.length})</h3>
      <ul className="mt-2 divide-y">
        {archived.map((p) => {
          const name = `${p.firstName} ${p.lastName}`
          return (
            <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="text-sm">{name}</span>
              <div className="flex flex-wrap items-center gap-2">
                <form
                  action={async () => {
                    "use server"
                    await restorePerson(p.id, familyId)
                  }}
                >
                  <Button type="submit" variant="outline" size="sm" className="h-11 min-h-11">Restore</Button>
                </form>
                <PermanentDeletePersonButton personId={p.id} familyId={familyId} personName={name} />
              </div>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function GivingYearTable({
  year,
  transactions,
  userCanEditGiving,
}: Readonly<{
  year: number
  transactions: GivingTxn[]
  userCanEditGiving: boolean
}>) {
  // Sum in integer cents, matching person/[id] and giving/page —
  // float addition of Decimal amounts risks precision drift.
  const total = centsToNumber(sumCents(transactions.map((t) => t.amount)))
  return (
    <div>
      <div className="flex justify-between items-center mb-2">
        <span className="font-medium text-sm">{year}</span>
        <span className="text-sm text-muted-foreground">
          Total: {fmtAUD(total)}
        </span>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Date</TableHead>
            <TableHead>Description</TableHead>
            <TableHead className="text-right">Amount</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {transactions.map((t) => (
            <TableRow key={t.id}>
              <TableCell className="text-sm">
                {t.date.toLocaleDateString(APP_LOCALE, {
                  day: "2-digit",
                  month: "2-digit",
                })}
              </TableCell>
              <TableCell className="text-sm">
                {userCanEditGiving ? (
                  <Link
                    href={`/accounting/transactions/${t.id}/edit`}
                    className="hover:underline"
                  >
                    {t.description}
                  </Link>
                ) : (
                  t.description
                )}
              </TableCell>
              <TableCell className="text-right text-sm text-income font-mono">
                {fmtAUD(Number(t.amount))}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

function GivingHistoryCard({
  familyId,
  byYear,
  years,
  userCanEditGiving,
}: Readonly<{
  familyId: number
  byYear: Record<number, GivingTxn[]>
  years: number[]
  userCanEditGiving: boolean
}>) {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <CardTitle className="text-base">Giving History</CardTitle>
          <Button variant="outline" size="sm" asChild>
            <Link href={`/families/${familyId}/giving`}>View Full History →</Link>
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {years.length === 0 ? (
          <p className="text-sm text-muted-foreground">No giving recorded for this family.</p>
        ) : (
          <div className="space-y-6">
            {years.map((year) => (
              <GivingYearTable
                key={year}
                year={year}
                transactions={byYear[year]}
                userCanEditGiving={userCanEditGiving}
              />
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

export default async function FamilyDetailPage(props: Readonly<{ params: Promise<{ id: string }> }>) {
  const params = await props.params;
  const session = await auth()
  if (!session) redirect("/login") // explicit guard before any DB query
  if (!canViewPeople(session?.user?.role)) redirect("/") // AUDITOR is accounting-only

  const id = parseRouteId(params.id)
  if (id === null) notFound()

  const result = await getFamilyForDisplay(id, canEdit(session?.user?.role))
  if (!result) notFound()
  const { family, displayFamily } = result

  const userCanEdit = canEdit(session?.user?.role)
  const userIsAdmin = isAdmin(session?.user?.role)
  const features = await getEnabledFeatures()
  // Editors-only audit line: when/by-whom the family or a member last changed.
  const lastUpdate = userCanEdit ? await getFamilyLastUpdate(family.id) : null
  // Giving is a read view — gate on read access (ADMIN|PASTOR|AUDITOR|OFFICE_ADMIN),
  // matching the standalone /families/[id]/giving page. Gating on canAccessAccounting
  // (mutation rights) wrongly hid the card from OFFICE_ADMIN/AUDITOR.
  const userCanSeeGiving = canViewAccounting(session?.user?.role) && features.has("accounting")
  // The transaction edit route requires mutation rights — read-only accounting
  // roles see the description as plain text, not a link that bounces them.
  const userCanEditGiving = canAccessAccounting(session?.user?.role)
  const giving = await getFamilyGiving(family.id, userCanSeeGiving)

  const pendingUpdate = userCanEdit && features.has("familyUpdates")
    ? await prisma.familyUpdateSubmission.findFirst({
        where: { familyId: family.id, status: "PENDING" },
        select: { id: true },
      })
    : null
  const primaryEmail = displayFamily.people.find((p) => p.email)?.email || ""
  // ADMIN only: individually archived members, to restore or delete permanently (AUD-5-07).
  const archivedMembers = userIsAdmin
    ? (await prisma.person.findMany({
        where: { familyId: family.id, archivedAt: { not: null } },
        orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
        select: { id: true, firstName: true, lastName: true },
      })) ?? []
    : []

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-sm text-muted-foreground mb-1">
            <Link href="/families" className="hover:underline">Families</Link> / {family.name}
          </p>
          <h2 className="text-2xl font-semibold text-foreground">{family.name}</h2>
          <LastUpdateLine lastUpdate={lastUpdate} />
        </div>
        <FamilyActionButtons
          familyId={family.id}
          memberCount={displayFamily.people.length}
          userCanEdit={userCanEdit}
          userIsAdmin={userIsAdmin}
          primaryEmail={primaryEmail}
          canInvite={features.has("familyUpdates")}
        />
      </div>

      {pendingUpdate && <PendingUpdateBanner submissionId={pendingUpdate.id} />}

      <FamilyInfoCard family={displayFamily} />

      <MembersSection familyId={family.id} people={displayFamily.people} userCanEdit={userCanEdit} />

      <ArchivedMembersCard familyId={family.id} archived={archivedMembers} />

      {userCanEdit && <FollowUpCard target={{ familyId: family.id }} role={session?.user?.role} />}

      {userCanSeeGiving && (
        <GivingHistoryCard
          familyId={family.id}
          byYear={giving.byYear}
          years={giving.years}
          userCanEditGiving={userCanEditGiving}
        />
      )}
    </div>
  )
}
