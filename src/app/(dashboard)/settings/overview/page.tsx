import Link from "next/link"
import { requireSettingsTab } from "@/lib/settingsAccess"
import { buildSettingsTabs } from "@/lib/settingsTabs"
import { FEATURES } from "@/lib/features"
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"

/** Settings → Overview: a card per visible settings area, with a short description. */
export default async function SettingsOverviewPage() {
  const { features } = await requireSettingsTab("/settings/overview")
  const groups = buildSettingsTabs(features)
  return (
    <div className="space-y-6">
      {groups.map((g) => (
        <section key={g.label} aria-labelledby={`hub-${g.label}`} className="space-y-3">
          <h2 id={`hub-${g.label}`} className="text-sm text-muted-foreground">{g.label}</h2>
          <ul className="grid gap-3 sm:grid-cols-2">
            {g.tabs
              .filter((t) => t.href !== "/settings/overview")
              .map((t) => (
                <li key={t.href}>
                  <Link
                    href={t.href}
                    className="block rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Card className="h-full transition-colors hover:bg-muted/50">
                      <CardHeader>
                        <CardTitle as="h3" className="flex items-center justify-between gap-2">
                          {t.label}
                          {t.href === "/settings/features" && (
                            <Badge variant="secondary" className="tabular">
                              {features.size} of {FEATURES.length} on
                            </Badge>
                          )}
                        </CardTitle>
                        <CardDescription>{t.description}</CardDescription>
                      </CardHeader>
                    </Card>
                  </Link>
                </li>
              ))}
          </ul>
        </section>
      ))}
    </div>
  )
}
