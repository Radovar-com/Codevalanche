"use client"

import { ExternalLink } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import type { CodevalancheConfiguredConnection } from "@/lib/ai/codevalancheConfiguredConnections"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_CARD_CLASS, SETTINGS_GROUP_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"
import { AI_CONNECTION_COPY_CLASS } from "./aiConnectionsPresentation"
import { describeAiConnectionLimitsSource } from "./aiConnectionLimitsSource"
import { AiConnectionsSubscriptionUsage } from "./AiConnectionsSubscriptionUsage"
import { AiConnectionAntigravityLimits } from "./AiConnectionAntigravityLimits"

/** One account's limits: the windows its harness reports, or an honest note and the provider's own page. */
export function AiConnectionLimitsCard({ entry, profileKey, fetchImpl }: {
  entry: CodevalancheConfiguredConnection
  profileKey: string | null
  fetchImpl?: typeof fetch
}) {
  const source = describeAiConnectionLimitsSource(entry)
  if (!source) return null
  if (source.kind === "reported") return <AiConnectionsSubscriptionUsage entry={entry} profileKey={profileKey} fetchImpl={fetchImpl} />
  if (source.kind === "antigravity") return <AiConnectionAntigravityLimits fetchImpl={fetchImpl} />
  return <section className="min-w-0 space-y-3" data-testid="ai-connection-limits-not-shared">
    <h4 className={SETTINGS_GROUP_TITLE_CLASS}>{t("settings.providers.usageLimit")}</h4>
    <div className={SETTINGS_CARD_CLASS + " min-w-0 space-y-3 p-4"}>
    <p className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.limitsNotShared", { name: source.name })}</p>
    <p className={AI_CONNECTION_COPY_CLASS} data-testid="ai-connection-limits-plan">{t(source.plan)}</p>
    <Button asChild variant="outline" className="min-h-[max(var(--cv-control-lg),44px)] sm:min-h-[var(--cv-control-lg)] rounded-cv-control text-platform-body-lg cv-ai-type-caption">
      <a href={source.url} target="_blank" rel="noreferrer">{t("settings.aiConnections.limitsOpenPage", { name: source.name })}<ExternalLink aria-hidden className="size-[var(--cv-icon)]" /></a>
    </Button>
    </div>
  </section>
}
