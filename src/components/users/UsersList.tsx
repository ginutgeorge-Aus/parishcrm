"use client"

import { useMemo, useState, type ReactNode } from "react"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { StatusPill } from "@/components/shared/StatusPill"
import { ListCount } from "@/components/shared/ListCount"
import { ROLE_LABELS } from "@/lib/roleLabels"
import type { UserRole } from "@/lib/generated/prisma/enums"

/** One listed account, pre-formatted by the server page. `actions` is server-rendered row controls (null when none allowed). */
export type UserRow = {
  id: number
  name: string
  email: string
  role: UserRole
  isLocked: boolean
  lastLogin: string
  actions: ReactNode
}

const SELECT_CLASS =
  "h-11 md:h-9 any-pointer-coarse:h-11 rounded-md border border-input bg-background px-2 text-sm"

/**
 * Users list with a name/email search, a role filter and an "n of N" count.
 * Filtering is client-side over the already-loaded rows; permission checks and
 * row actions are decided by the server page.
 * @param rows accounts to list
 */
export function UsersList({ rows }: Readonly<{ rows: UserRow[] }>) {
  const [query, setQuery] = useState("")
  const [selectedRole, setSelectedRole] = useState("")

  const roles = useMemo(() => [...new Set(rows.map((r) => r.role))].sort((a, b) => a.localeCompare(b)), [rows])
  // A deleted last-of-role leaves no option for the stored value: clear it so it
  // cannot silently re-apply if that role reappears (render-time reset, no effect).
  if (selectedRole && !roles.includes(selectedRole as UserRole)) setSelectedRole("")
  const role = roles.includes(selectedRole as UserRole) ? selectedRole : ""
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows.filter(
      (r) =>
        (!role || r.role === role) &&
        (!q || r.name.toLowerCase().includes(q) || r.email.toLowerCase().includes(q)),
    )
  }, [rows, query, role])

  const rolePill = (r: UserRow) => <StatusPill tone="info">{ROLE_LABELS[r.role] ?? r.role}</StatusPill>
  const statusPill = (r: UserRow) =>
    r.isLocked ? <StatusPill tone="danger">Locked</StatusPill> : <StatusPill tone="success">Active</StatusPill>

  return (
    <div>
      <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center">
        <Input
          type="search"
          aria-label="Search users"
          placeholder="Search name or email"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="sm:max-w-xs"
        />
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <span>Role</span>
          <select value={role} onChange={(e) => setSelectedRole(e.target.value)} className={SELECT_CLASS}>
            <option value="">All roles</option>
            {roles.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r] ?? r}
              </option>
            ))}
          </select>
        </label>
        <ListCount shown={visible.length} total={rows.length} noun="user" className="sm:ml-auto" />
      </div>

      {/* Mobile: card per user (avoids sideways scroll to reach row actions) */}
      <ul className="space-y-2 md:hidden">
        {visible.length === 0 && (
          <li className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground">No users found</li>
        )}
        {visible.map((u) => (
          <li key={u.id} className="rounded-lg border bg-card p-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="font-medium">{u.name}</p>
                <p className="mt-0.5 truncate text-xs text-muted-foreground">{u.email}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {rolePill(u)}
                {u.isLocked && statusPill(u)}
              </div>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">Last login: {u.lastLogin}</p>
            {u.actions && <div className="mt-2 border-t pt-2">{u.actions}</div>}
          </li>
        ))}
      </ul>

      {/* Desktop: full table */}
      <div className="hidden overflow-x-auto md:block">
        <Table aria-label="Users" className="min-w-table">
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Email</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Last login</TableHead>
              <TableHead className="w-32">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.length === 0 && (
              <TableRow>
                <TableCell colSpan={6} className="py-6 text-center text-muted-foreground">
                  No users found
                </TableCell>
              </TableRow>
            )}
            {visible.map((u) => (
              <TableRow key={u.id}>
                <TableCell className="font-medium">{u.name}</TableCell>
                <TableCell>{u.email}</TableCell>
                <TableCell>{rolePill(u)}</TableCell>
                <TableCell>{statusPill(u)}</TableCell>
                <TableCell className="text-muted-foreground">{u.lastLogin}</TableCell>
                <TableCell>{u.actions}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}
