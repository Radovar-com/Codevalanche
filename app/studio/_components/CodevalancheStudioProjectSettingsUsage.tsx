"use client"

import { useMemo, useState } from "react"
import { EmptyState } from "@/components/ui/screen-states"
import { Card, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { CodevalancheStudioProjectsUsage } from "./CodevalancheStudioProjectsUsage"
import { CodevalancheSubscriptionRingCard } from "./CodevalancheSubscriptionRingCard"
import { buildCodevalancheSubscriptionRings } from "./codevalancheSubscriptionRingsModel"
import { useCodevalancheSubscriptionUsage } from "./useCodevalancheSubscriptionUsage"

const ignoreAuthorizationFailure = () => {}

/** Explicit reads keep account limits and current project usage distinct without disclosures. */
export function CodevalancheStudioProjectSettingsUsage({ workspaceId }: { workspaceId: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const [read, setRead] = useState<{ workspaceId: string; epoch: number } | null>(null)
  return <Card data-testid="project-settings-usage" padding="sm">
    <div className="flex items-center justify-between gap-2"><CardTitle>{t("studio.projects.configuration.usage")}</CardTitle>
      <Button variant="outline" size="sm" data-testid="project-settings-usage-refresh" onClick={() => setRead(current => ({workspaceId,epoch:(current?.epoch ?? 0)+1}))}>{t("studio.core.refresh")}</Button></div>
    {read?.workspaceId === workspaceId ? <CodevalancheStudioProjectUsageContents key={`${workspaceId}:${read.epoch}`} workspaceId={workspaceId} /> : null}
  </Card>
}

export function CodevalancheStudioProjectUsageContents({ workspaceId, onAuthorizationFailure = ignoreAuthorizationFailure, showPlanLimits = true }: { workspaceId: string; onAuthorizationFailure?: () => void; showPlanLimits?: boolean }) {
  return <div className="space-y-6 border-t border-[var(--cv-border-subtle)] px-4 py-4 text-platform-caption">
    <CodevalancheStudioProjectsUsage workspaceId={workspaceId} enabled onAuthorizationFailure={onAuthorizationFailure} />
    {showPlanLimits ? <PlanUsageLimits /> : null}
  </div>
}

function PlanUsageLimits() {
  const { t, translator } = useCodevalancheStudioLocalization()
  const usage = useCodevalancheSubscriptionUsage()
  const rings = useMemo(() => buildCodevalancheSubscriptionRings({ accounts: usage.accounts, nowMs: Date.now(),
    translate: (key, values) => translator.t(key, values), formattingLocale: translator.formattingLocale }), [usage.accounts, translator])
  return <section className="space-y-3">
      <h3 className="font-medium text-[var(--cv-fg)]">{t("studio.projects.usage.planLimits")}</h3>
      {rings.length ? rings.map(ring => <CodevalancheSubscriptionRingCard key={ring.key} ring={ring}
        detailsLabel={t("studio.subscriptions.details")} noReadingLabel={t("studio.subscriptions.noReading")} />)
        : <EmptyState variant="inline" className="text-[var(--cv-fg-muted)]" message={t("studio.subscriptions.noReading")} />}
    </section>
}
