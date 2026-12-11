import type { FeatureKey } from "@/lib/features"

/** Every settings tab route; a typo or rename fails to compile where it is used. */
export type SettingsTabHref =
  | "/settings"
  | "/settings/overview"
  | "/settings/branding"
  | "/settings/email"
  | "/settings/members"
  | "/settings/receipts"
  | "/settings/features"
  | "/settings/security"
  | "/settings/audit-log"
  | "/settings/usage"
  | "/settings/about"

type SettingsTab = Readonly<{ href: SettingsTabHref; label: string; description: string }>
export type SettingsTabGroup = Readonly<{ label: string; tabs: readonly SettingsTab[] }>

/** A tab, shown only when one of `anyOf` is on (always shown when omitted). */
type TabDef = SettingsTab & Readonly<{ anyOf?: readonly FeatureKey[] }>
/** A group; `anyOf` gates every tab in it on top of each tab's own rule. */
type GroupDef = Readonly<{ label: string; anyOf?: readonly FeatureKey[]; tabs: readonly TabDef[] }>

const GROUPS: readonly GroupDef[] = [
  {
    label: "Church",
    tabs: [
      { href: "/settings/overview", label: "Overview", description: "Every settings area at a glance." },
      { href: "/settings", label: "General", description: "Church name, address, contact email, session timeout and card fees." },
      { href: "/settings/branding", label: "Branding", description: "Logo, favicon and the look of emails and receipts." },
      { href: "/settings/email", label: "Email", description: "Email templates and sender details." },
      { href: "/settings/members", label: "Members", description: "Membership form, welcome letters and review options.", anyOf: ["welcomeLetter", "memberships"] },
      { href: "/settings/receipts", label: "Receipts", description: "Giving and DGR receipt wording, signatory and numbering.", anyOf: ["receipts", "dgrReceipts"] },
      { href: "/settings/features", label: "Features", description: "Turn parts of the app on or off to fit your church." },
    ],
  },
  {
    label: "System",
    tabs: [
      { href: "/settings/security", label: "Security", description: "Sign-in rules, trusted devices and two-factor options." },
      { href: "/settings/audit-log", label: "Audit Log", description: "Who changed what, and when." },
      { href: "/settings/usage", label: "App Usage", description: "Sign-ins and page activity across the app." },
      { href: "/settings/about", label: "About", description: "App version, licence and system status." },
    ],
  },
]

/**
 * True when `anyOf` is unset or at least one of its features is on.
 * @param anyOf features of which one must be on
 * @param features enabled features
 */
function shown(anyOf: readonly FeatureKey[] | undefined, features: ReadonlySet<FeatureKey>): boolean {
  return !anyOf || anyOf.some((k) => features.has(k))
}

/**
 * Visible settings tabs, grouped, for the enabled features. Empty groups are dropped.
 * @param features enabled features (from `getEnabledFeatures()`)
 */
export function buildSettingsTabs(features: ReadonlySet<FeatureKey>): SettingsTabGroup[] {
  return GROUPS.filter((g) => shown(g.anyOf, features))
    .map((g) => ({
      label: g.label,
      tabs: g.tabs.filter((t) => shown(t.anyOf, features)).map(({ href, label, description }) => ({ href, label, description })),
    }))
    .filter((g) => g.tabs.length > 0)
}

/**
 * Whether the tab at `href` is visible for these features.
 * @param href tab href exactly as defined (e.g. "/settings/members")
 * @param features enabled features
 */
export function isSettingsTabVisible(href: SettingsTabHref, features: ReadonlySet<FeatureKey>): boolean {
  return buildSettingsTabs(features).some((g) => g.tabs.some((t) => t.href === href))
}
