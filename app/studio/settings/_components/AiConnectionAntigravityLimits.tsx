"use client"

import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useEffect, useState } from "react"
import { RefreshCw } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_CARD_CLASS, SETTINGS_GROUP_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"
import { AI_CONNECTION_COPY_CLASS } from "./aiConnectionsPresentation"
import { buildAiConnectionLimitsLeft } from "./aiConnectionLimitsLeftModel"
import { ProviderRateLimitWindowList } from "./ProviderSubscriptionShared"
import { useCodevalancheDesktopSettingsSectionActive } from "./codevalancheDesktopSettingsSectionActivity"
import { AI_CONNECTION_USAGE_READ_TIMEOUT_MS, AI_CONNECTION_USAGE_REREAD_MS } from "./AiConnectionsSubscriptionUsage"
import type { AntigravityUsageReading } from "./aiConnectionsSubscriptionUsageProjection"
import { requestAntigravityUsageReading } from "./aiConnectionAntigravityUsageRequest.ts"
import { ANTIGRAVITY_CONSUMER_TOS_STRICT, antigravityLimitsReadable } from "@/lib/ai/antigravityPolicy"

/**
 * f94 (21 Nov 2026): Antigravity's "Limits left" card, the same
 * card Codex and Claude have: each Gemini and Claude & GPT window with what
 * is left and when it resets, read through the person's own `agy /quota`.
 * 23 Nov 2026 (Google's consumer terms): while the switch is on the app reads
 * nothing and the card says the limits stay in Antigravity itself.
 * 5 Dec 2026 (Google's revised terms): the card reads again through the
 * person's own `agy -p /quota`, once when it opens and on Refresh; with the
 * consumer-terms switch on it asks nothing again by itself.
 */
export function AiConnectionAntigravityLimits({ fetchImpl = codevalancheRouteFetch }: { fetchImpl?: typeof fetch }) {
  if (!antigravityLimitsReadable()) return <AiConnectionAntigravityLimitsInAntigravity />
  return <AiConnectionAntigravityLimitsRead fetchImpl={fetchImpl} />
}

/** The plain state: Antigravity's limits are seen in Antigravity. */
function AiConnectionAntigravityLimitsInAntigravity() {
  return <section className="min-w-0 space-y-3" data-testid="ai-connection-antigravity-limits">
    <h4 className={SETTINGS_GROUP_TITLE_CLASS}>{t("settings.providers.usageLimit")}</h4>
    <div className={SETTINGS_CARD_CLASS + " min-w-0 space-y-3 p-4"}>
      <p className={AI_CONNECTION_COPY_CLASS} data-testid="ai-connection-limits-not-shared">{t("settings.aiConnections.limitsNotShared", { name: "Antigravity" })}</p>
    </div>
  </section>
}

function AiConnectionAntigravityLimitsRead({ fetchImpl }: { fetchImpl: typeof fetch }) {
  const active = useCodevalancheDesktopSettingsSectionActive()
  const [reading, setReading] = useState<AntigravityUsageReading | null>(null)
  const [phase, setPhase] = useState<"idle" | "pending" | "failed">("idle"), [refresh, setRefresh] = useState(0)
  const pending = phase === "pending"
  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    const giveUp = setTimeout(() => { controller.abort(); setPhase("failed") }, AI_CONNECTION_USAGE_READ_TIMEOUT_MS)
    setPhase("pending")
    void (async () => {
      try {
        const next = await requestAntigravityUsageReading(fetchImpl, controller.signal)
        if (!controller.signal.aborted) { setReading(next); setNowMs(Date.now()); setPhase("idle") }
      } catch { /* The transport's own words stay off screen. */ if (!controller.signal.aborted) setPhase("failed") }
      finally { clearTimeout(giveUp) }
    })()
    return () => { clearTimeout(giveUp); controller.abort() }
  }, [active, refresh, fetchImpl])
  useEffect(() => {
    if (!active || ANTIGRAVITY_CONSUMER_TOS_STRICT) return
    const timer = setInterval(() => { if (document.visibilityState === "visible") setRefresh(value => value + 1) }, AI_CONNECTION_USAGE_REREAD_MS)
    return () => clearInterval(timer)
  }, [active])
  if (!active) return null
  const limits = buildAiConnectionLimitsLeft({ providerId: "antigravity", usage: reading?.usage ?? null, nowMs })
  return <section className="min-w-0 space-y-3" data-testid="ai-connection-antigravity-limits" aria-busy={pending}>
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
      <h4 className={SETTINGS_GROUP_TITLE_CLASS}>{t("settings.aiConnections.limitsLeft")}</h4>
      {pending && !reading ? <span role="status" className={AI_CONNECTION_COPY_CLASS}>{t("common.checking")}</span>
        : <Button variant="ghost" size="icon" className="h-[max(var(--cv-control-lg),44px)] w-11 shrink-0 sm:h-8 sm:w-8" aria-label={t("common.refresh")} title={t("common.refresh")} onClick={() => { setReading(null); setRefresh(value => value + 1) }}><RefreshCw aria-hidden className="size-[var(--cv-icon)]" /></Button>}
    </div>
    <div className={SETTINGS_CARD_CLASS + " min-w-0 space-y-3 p-4"}>
      <ProviderRateLimitWindowList windows={limits.rows} rowTextClass="text-platform-body-lg cv-ai-type-caption" testId="ai-connection-limits-rows" />
      {!pending && limits.empty ? <p className={AI_CONNECTION_COPY_CLASS} data-testid="ai-connection-limits-empty">
        {phase === "failed" ? t("settings.providers.statusUnavailable") : t("settings.aiConnections.limitsNotReportedYet", { name: "Antigravity" })}</p> : null}
    </div>
  </section>
}
