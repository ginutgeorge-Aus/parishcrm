import { redirect } from "next/navigation"
import Link from "next/link"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { canAssignRole, canManageUsers } from "@/lib/roleGuard"
import { UserRole } from "@/lib/generated/prisma/enums"
import { Button } from "@/components/ui/button"
import { DeleteUserButton } from "@/components/users/DeleteUserButton"
import { UnlockUserButton } from "@/components/users/UnlockUserButton"
import { ResetTotpButton } from "@/components/users/ResetTotpButton"
import { RevokePasskeysButton } from "@/components/users/RevokePasskeysButton"
import { ResendWelcomeButton } from "@/components/users/ResendWelcomeButton"
import { APP_LOCALE, APP_TIMEZONE } from "@/lib/appConfig"
import { DemoNotice } from "@/components/DemoNotice"
import { UsersList } from "@/components/users/UsersList"
import { PageHeader } from "@/components/shared/PageHeader"

/**
 * Whether the signed-in manager gets row controls for `user`: any account
 * canAssignRole allows, plus their own row (name-only self edit), mirroring
 * updateUser's server-side rule.
 * @param session the current session
 * @param user the listed account
 * @returns true to render the row controls
 */
function canActOnRow(
  session: { user?: { id?: string; role?: UserRole } } | null,
  user: { id: number; role: UserRole },
): boolean {
  return String(user.id) === session?.user?.id || canAssignRole(session?.user?.role, user.role)
}

/**
 * Row action buttons shared by the mobile card list and the desktop table.
 * Callers gate on canActOnRow. On the signed-in user's own row only Edit
 * (name only) is offered: unlock, TOTP/passkey resets, re-invite and delete
 * are all refused server-side for yourself.
 * @param props the row's user, lock state, whether it is the viewer's own row, and extra classes
 */
function UserActions({
  user,
  isLocked,
  isSelf,
  className = "",
}: Readonly<{
  user: { id: number; name: string; totpEnabledAt: Date | null; _count: { passkeys: number } }
  isLocked: boolean
  isSelf: boolean
  className?: string
}>) {
  return (
    <div className={`flex flex-wrap gap-2 ${className}`}>
      {isLocked && !isSelf && <UnlockUserButton userId={user.id} />}
      {user.totpEnabledAt && !isSelf && <ResetTotpButton userId={user.id} />}
      {user._count.passkeys > 0 && !isSelf && <RevokePasskeysButton userId={user.id} />}
      <Button variant="ghost" size="sm" asChild>
        <Link href={`/users/${user.id}/edit`}>Edit</Link>
      </Button>
      {!isSelf && <ResendWelcomeButton userId={user.id} />}
      {!isSelf && <DeleteUserButton userId={user.id} userName={user.name} />}
    </div>
  )
}

export default async function UsersPage() {
  const session = await auth()
  if (!canManageUsers(session?.user?.role)) redirect("/")

  // Row controls are gated on canActOnRow — canAssignRole, the same check every
  // user action enforces server-side (non-ADMIN may not act on ADMIN, PASTOR or
  // a peer OFFICE_ADMIN), plus your own row for a name-only edit — so we never
  // offer buttons that then fail.

  const now = new Date()
  const users = await prisma.user.findMany({
    where: { archivedAt: null }, // hide soft-deleted users
    orderBy: { name: "asc" },
    select: { id: true, name: true, email: true, role: true, lockedUntil: true, otpLockedUntil: true, totpEnabledAt: true, _count: { select: { passkeys: true } } },
  })

  // Last successful login per user, derived from the USER_LOGIN audit events
  // already written at every login-success path.
  const lastLogins = await prisma.auditLog.groupBy({
    by: ["userId"],
    where: { action: "USER_LOGIN" },
    _max: { createdAt: true },
  })
  const lastLoginByUser = new Map<number, Date>()
  for (const row of lastLogins) {
    if (row.userId != null && row._max.createdAt) lastLoginByUser.set(row.userId, row._max.createdAt)
  }

  return (
    <div>
      <PageHeader
        className="mb-6"
        title="Users"
        actions={
          <Button asChild>
            <Link href="/users/new">New user</Link>
          </Button>
        }
      />
      <DemoNotice />

      <UsersList
        rows={users.map((u) => {
          const isLocked =
            (!!u.lockedUntil && u.lockedUntil > now) ||
            (!!u.otpLockedUntil && u.otpLockedUntil > now)
          const lastLogin = lastLoginByUser.get(u.id)
          return {
            id: u.id,
            name: u.name,
            email: u.email,
            role: u.role,
            isLocked,
            lastLogin: lastLogin
              ? lastLogin.toLocaleString(APP_LOCALE, {
                  day: "numeric", month: "short", year: "numeric",
                  hour: "numeric", minute: "2-digit", timeZone: APP_TIMEZONE,
                })
              : "Never",
            actions: canActOnRow(session, u) ? (
              <UserActions user={u} isLocked={isLocked} isSelf={String(u.id) === session?.user?.id} />
            ) : null,
          }
        })}
      />
    </div>
  )
}
