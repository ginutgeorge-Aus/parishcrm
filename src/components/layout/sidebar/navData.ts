import {
  Users, User, UserCog, LayoutDashboard, Upload,
  BookOpen, BookCheck, ArrowLeftRight, Landmark, PiggyBank, BarChart2,
  CalendarDays, Wallet, ReceiptText, Settings2, BadgeCheck, Send, History,
  SlidersHorizontal, ListChecks, Cake, HandCoins, Inbox, MonitorSmartphone,
  MessagesSquare, HelpCircle, Warehouse, ClipboardCheck, UserPlus, MailPlus, Heart, School, FileText, Building2,
  CalendarCheck, Church, Calculator, Settings, UsersRound, ClipboardList, TrendingUp, ScrollText, ListTodo, HandHeart,
} from "lucide-react"
import type { FeatureKey } from "@/lib/features"
import { featureOn, type NavFlags } from "@/components/layout/navGates"

// `badgeInformational` marks a count that is shown on the link but is not an
// action item, so it stays out of the collapsed group header's pending total.
// `attentionHref` is where the top-bar bell links instead of `href`, when the
// badge counts a narrower list than the page shows (e.g. my due follow-ups).
export type NavItem = {
  href: string; label: string; icon: React.ElementType; show: boolean; badge?: number; badgeInformational?: boolean
  attentionHref?: string
}
export type NavEntry = NavItem | { subLabel: string; items: NavItem[] }
// `headless` groups render their links at the top level, with no collapsible
// header — used for the always-visible primary sections.
// `icon` is shown on collapsible group headers; headless groups have none.
export type NavGroup = { label: string; items: NavEntry[]; headless?: boolean; icon?: React.ElementType }

/** Flip to true once /roster can create services and roles and remove or resize slots (#711); until then the nav link stays hidden. */
const ROSTER_UI_READY = false

/** Sidebar groups for the viewer's role, badge counts and enabled features. */
export function buildNavGroups(flags: NavFlags): NavGroup[] {
  const {
    isAccounting, isAccountingViewer, isAdmin, isEditor, canUsers, canViewPeople,
    pendingUpdates, verifyPending, membershipPending, groupRequestPending, features, venueUsage, sundaySchoolOnly, canBrowseSundaySchool,
    canViewSacraments, canPrayerRequests, dueFollowUps,
  } = flags
  const on = (k: FeatureKey) => featureOn(features, k)
  const acct = on("accounting")

  // Every link has its own icon (asserted by the navData tests) so the
  // collapsed icon rail stays scannable. Individual reports live on the
  // /accounting/reports hub rather than in the sidebar.
  return [
    {
      label: "Main",
      headless: true,
      items: [
        { href: "/", label: "Dashboard", icon: LayoutDashboard, show: !sundaySchoolOnly },
        { href: "/people", label: "People", icon: User, show: canViewPeople },
        { href: "/families", label: "Families", icon: Users, show: canViewPeople },
        { href: "/events", label: "Events", icon: CalendarDays, show: canViewPeople && on("events") },
      ],
    },
    {
      label: "Community",
      icon: Church,
      items: [
        { href: "/people/birthdays", label: "Birthdays", icon: Cake, show: canViewPeople && on("celebrations") },
        { href: "/people/anniversaries", label: "Anniversaries", icon: Heart, show: canViewPeople && on("celebrations") },
        { href: "/sunday-school", label: "Sunday School", icon: School, show: canBrowseSundaySchool && on("sundaySchool") },
        // Sacramental register (#304): core, no feature flag; ADMIN | PASTOR | OFFICE_ADMIN.
        { href: "/sacraments", label: "Sacraments", icon: BookCheck, show: canViewSacraments },
        // Groups (#303): same audience as canViewGroups (= canViewPeople).
        { href: "/groups", label: "Groups", icon: UsersRound, show: canViewPeople, badge: groupRequestPending },
        // Service headcount (#308): editors (= canEditAttendance) get the entry page,
        // everyone with canViewAttendance (editors + VIEWER) the trends. AUDITOR/EVENT_ORGANISER neither.
        // Volunteer roster (#623): staff only (canManageRoster = canEdit = isEditor).
        // Hidden until the UI to create services/roles and resize/remove slots lands
        // (#711): the actions exist, but /roster is a dead end without it.
        { href: "/roster", label: "Roster", icon: CalendarCheck, show: isEditor && ROSTER_UI_READY },
        { href: "/attendance", label: "Attendance", icon: ClipboardList, show: isEditor },
        { href: "/attendance/trends", label: "Attendance trends", icon: TrendingUp, show: canViewPeople },
        // Pastoral care (#305): follow-ups for editors (assignees see their own; the page
        // scopes it), prayer requests for ADMIN | PASTOR only.
        { href: "/follow-ups", label: "Follow-ups", icon: ListTodo, show: isEditor, badge: dueFollowUps, attentionHref: "/follow-ups?assignee=mine&due=1" },
        { href: "/prayer-requests", label: "Prayer requests", icon: HandHeart, show: canPrayerRequests },
        { href: "/people/clearances", label: "Clearances", icon: BadgeCheck, show: isEditor && on("clearances") },
        { href: "/families/updates", label: "Family Updates", icon: Inbox, show: isEditor && on("familyUpdates"), badge: pendingUpdates },
        { href: "/memberships", label: "Membership Forms", icon: UserPlus, show: isEditor && on("memberships"), badge: membershipPending },
        { href: "/welcome-letter", label: "Welcome Letter", icon: MailPlus, show: isEditor && on("welcomeLetter") },
        { href: "/venue-usage", label: "Venue bookings", icon: Warehouse, show: isEditor && !!venueUsage },
      ],
    },
    {
      label: "Accounting",
      icon: Calculator,
      items: [
        {
          subLabel: "Books",
          items: [
            { href: "/accounting", label: "Overview", icon: BookOpen, show: isAccountingViewer && acct },
            { href: "/accounting/transactions", label: "Transactions", icon: ArrowLeftRight, show: isAccountingViewer && acct },
            { href: "/accounting/reconciliation", label: "Reconciliation", icon: ListChecks, show: isAccountingViewer && on("reconciliation") },
            { href: "/accounting/import", label: "Bank import", icon: Landmark, show: isAccounting && on("bankImport") },
            { href: "/accounting/petty-cash", label: "Petty cash", icon: Wallet, show: isAccountingViewer && on("pettyCash") },
            { href: "/accounting/dues", label: "Subscription dues", icon: HandCoins, show: isAccountingViewer && on("dues") },
            { href: "/accounting/reports", label: "Reports", icon: BarChart2, show: isAccountingViewer && acct },
          ],
        },
        {
          subLabel: "Billing & Receipts",
          items: [
            { href: "/accounting/invoices", label: "Invoices", icon: FileText, show: isAccountingViewer && on("invoices") },
            { href: "/accounting/customers", label: "Customers", icon: Building2, show: isAccountingViewer && on("invoices") },
            { href: "/accounting/send-receipts", label: "Send receipts", icon: Send, show: isAccounting && on("receipts") },
            { href: "/accounting/dgr-receipts", label: "DGR receipts", icon: ReceiptText, show: isAccountingViewer && on("dgrReceipts") },
            { href: "/accounting/giving-statements", label: "Giving statements", icon: ScrollText, show: isAccountingViewer && on("receipts") },
            { href: "/accounting/receipt-audit", label: "Receipt log", icon: History, show: isAccountingViewer && on("receipts") },
          ],
        },
        {
          subLabel: "Admin",
          items: [
            { href: "/accounting/budget", label: "Budget", icon: PiggyBank, show: isAdmin && on("budget") },
            { href: "/accounting/settings", label: "Accounting settings", icon: SlidersHorizontal, show: isAdmin && acct },
          ],
        },
      ],
    },
    {
      label: "Settings",
      icon: Settings,
      items: [
        { href: "/account", label: "My Account", icon: MonitorSmartphone, show: true },
        { href: "/reports", label: "My Feedback", icon: MessagesSquare, show: !sundaySchoolOnly },
        { href: "/help", label: "Help", icon: HelpCircle, show: true },
        { href: "/import", label: "Import CSV", icon: Upload, show: isAdmin },
        { href: "/users", label: "Users", icon: UserCog, show: canUsers },
        { href: "/settings", label: "App Settings", icon: Settings2, show: isAdmin },
        { href: "/verify", label: "Release Checks", icon: ClipboardCheck, show: isAdmin, badge: verifyPending, badgeInformational: true },
      ],
    },
  ]
}

/**
 * Sum of actionable badge counts on a group's visible links (shown on its
 * header while collapsed). Informational badges, such as unverified release
 * checks, are left out so they don't drown real action items.
 */
export function pendingTotal(items: NavEntry[]): number {
  return flattenNavItems(items)
    .filter((i) => i.show && !i.badgeInformational)
    .reduce((sum, i) => sum + (i.badge ?? 0), 0)
}

/** Flattens sub-labelled entries into one list of links. */
export function flattenNavItems(items: NavEntry[]): NavItem[] {
  return items.flatMap((entry) => ("subLabel" in entry ? entry.items : [entry]))
}

/**
 * Visible links with a pending actionable count (the top-bar bell's list).
 * Informational badges, such as unverified release checks, are left out. Each
 * item's `href` is its `attentionHref` when set, so the bell lands on the list
 * its count describes.
 * @param groups the visible nav groups
 */
export function attentionItems(groups: NavGroup[]): NavItem[] {
  return groups
    .flatMap((g) => flattenNavItems(g.items))
    .filter((i) => i.show && !i.badgeInformational && (i.badge ?? 0) > 0)
    .map((i) => (i.attentionHref ? { ...i, href: i.attentionHref } : i))
}
