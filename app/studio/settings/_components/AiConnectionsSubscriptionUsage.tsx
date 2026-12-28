"use client"

import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { Button } from "@/components/ui/button"
import { RefreshCw } from "@/components/ui/icons"
import type { CodevalancheConfiguredConnection } from "@/lib/ai/codevalancheConfiguredConnections"
import { readCodevalancheDesktopModelsAuthorityProfileScope, subscribeCodevalancheDesktopModelsAuthoritySnapshot } from "@/lib/desktop/codevalancheDesktopModelsAuthoritySnapshot"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_CARD_CLASS, SETTINGS_GROUP_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"
import { AI_CONNECTION_COPY_CLASS } from "./aiConnectionsPresentation"
import { useCodevalancheDesktopSettingsSectionActive } from "./codevalancheDesktopSettingsSectionActivity"
import { projectAiConnectionsSubscriptionUsage, resolveAiConnectionsSubscriptionUsageTarget, type AiConnectionsSubscriptionUsageReading } from "./aiConnectionsSubscriptionUsageProjection"
import { ANTHROPIC_USAGE_CARD_AGE_TICK_MS, createAnthropicUsageCardClock, PROVIDER_RATE_LIMIT_OBSERVATION_FRESH_MS } from "./anthropicUsageCardModel"
import { buildAiConnectionLimitsLeft } from "./aiConnectionLimitsLeftModel"
import { formatCodevalancheProviderPlanTier, ProviderRateLimitWindowList } from "./ProviderSubscriptionShared"
import { buildCodevalancheLimitsPanelModel, readCodevalancheLimitsUsageAnswer, resolveCodevalancheDesktopRateLimitWindowName, type CodevalancheLimitsUsageAnswer } from "@/lib/desktop/limits/index.ts"
import { limitingWindow } from "./CodevalancheDesktopSettingsLimitsSection"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import { AiConnectionSavedResets } from "./AiConnectionSavedResets"
import { buildAiConnectionSavedResets } from "./aiConnectionSavedResetsModel"
import { buildAiConnectionCreditsRows } from "./aiConnectionCreditsModel"
import { AiConnectionClaudeResets } from "./AiConnectionClaudeResets"
import { describeAiConnectionPaceWarning } from "./aiConnectionPaceWarningModel"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

/** How often an open account page reads its usage again. */
export const AI_CONNECTION_USAGE_REREAD_MS = 60_000

/**
 * A usage read that has not answered by then gives up, so the card offers
 * Refresh instead of "Checking…" for ever (owner, 8 Nov 2026, 1.1.36: a slow
 * app left Claude's Usage limit on "Checking…"). Same 20 s as the sidebar.
 */
export const AI_CONNECTION_USAGE_READ_TIMEOUT_MS = 20_000

/** Exact source presentation. Neither quota nor local history qualifies authentication, a role or a run. */
export function AiConnectionsSubscriptionUsage({ entry, profileKey, fetchImpl = codevalancheRouteFetch }: {
  entry: CodevalancheConfiguredConnection
  profileKey: string | null
  fetchImpl?: typeof fetch
}) {
  const active = useCodevalancheDesktopSettingsSectionActive()
  const scope = useSyncExternalStore(subscribeCodevalancheDesktopModelsAuthoritySnapshot, readCodevalancheDesktopModelsAuthorityProfileScope, () => null)
  const target = useMemo(() => resolveAiConnectionsSubscriptionUsageTarget(entry, profileKey), [entry, profileKey])
  const key = active && profileKey === scope ? target?.key ?? null : null
  const providerId = target?.providerId, legacyConnectionId = target?.legacyConnectionId, managed = target?.managed
  const configuredConnectionId = target?.configuredConnectionId, authenticationGeneration = target?.authenticationGeneration
  const currentKey = useRef(key); currentKey.current = key
  const [reading, setReading] = useState<{ key: string; value: AiConnectionsSubscriptionUsageReading; resetCredits: CodevalancheLimitsUsageAnswer["codexResetCredits"] } | null>(null)
  const { translator, presentation } = useCodevalancheLocalization()
  const [pending, setPending] = useState(false), [refresh, setRefresh] = useState(0)
  const [usageNowMs, setUsageNowMs] = useState<number | null>(null)
  useEffect(() => {
    // A periodic re-read keeps the reading on screen; only another account clears it.
    setReading(previous => previous?.key === key ? previous : null)
    if (!key || !providerId || !legacyConnectionId || managed === undefined || !configuredConnectionId || authenticationGeneration === undefined) { setPending(false); return }
    const requestTarget = { key, providerId, legacyConnectionId, managed, configuredConnectionId, authenticationGeneration }
    const controller = new AbortController()
    const current = () => !controller.signal.aborted && currentKey.current === key && readCodevalancheDesktopModelsAuthorityProfileScope() === profileKey
    // A profile round trip also invalidates this request. Returning to A cannot revive an earlier A read.
    const unsubscribe = subscribeCodevalancheDesktopModelsAuthoritySnapshot(() => {
      if (readCodevalancheDesktopModelsAuthorityProfileScope() !== profileKey) {
        controller.abort(); setReading(null); setPending(false)
      }
    })
    setPending(true)
    const giveUp = setTimeout(() => {
      const mine = current()
      controller.abort()
      if (mine) setPending(false)
    }, AI_CONNECTION_USAGE_READ_TIMEOUT_MS)
    void (async () => {
      try {
        // Codex merges the windows its own session files recorded (local=codex); Claude's card needs only its
        // reported windows, and neither waits for the whole local Claude history to be added up.
        const response = await fetchImpl(providerId === "codex" ? `${codevalancheRoutePath("/api/codevalanche-desktop/usage")}?local=codex` : codevalancheRoutePath("/api/codevalanche-desktop/usage"), { cache: "no-store", signal: controller.signal })
        if (!current()) return
        if (!response.ok) return
        const body: unknown = await response.json()
        const value = projectAiConnectionsSubscriptionUsage(requestTarget, body)
        // Saved Codex resets (formerly on Settings > Limits) belong to the main Codex sign-in only.
        const resetCredits = providerId === "codex" && !managed && value.usage
          ? readCodevalancheLimitsUsageAnswer(body)?.codexResetCredits ?? null : null
        // The clock moves with the answer, or a reading measured since its last tick would look like one from the future.
        if (current()) { setReading({ key, value, resetCredits }); setUsageNowMs(Date.now()) }
      } catch { // A read that failed says nothing about the limits: the last reading stays, with its age.
        if (current()) setUsageNowMs(Date.now())
      } finally { clearTimeout(giveUp); if (current()) setPending(false) }
    })()
    return () => { clearTimeout(giveUp); controller.abort(); unsubscribe() }
  }, [key, refresh, fetchImpl, profileKey, providerId, legacyConnectionId, managed, configuredConnectionId, authenticationGeneration])
  useEffect(() => {
    if (!key) return
    const refreshEvery = Math.ceil(AI_CONNECTION_USAGE_REREAD_MS / ANTHROPIC_USAGE_CARD_AGE_TICK_MS)
    let ageSamples = 0
    const clock = createAnthropicUsageCardClock({
      now: Date.now,
      schedule: (fn, ms) => setInterval(fn, ms),
      cancel: handle => clearInterval(handle as ReturnType<typeof setInterval>),
      onNow(nowMs) {
        setUsageNowMs(nowMs)
        // The first sample is immediate. Only subsequent samples count toward a reread.
        const shouldRead = ageSamples > 0 && ageSamples % refreshEvery === 0
        ageSamples += 1
        if (shouldRead && document.visibilityState === "visible") setRefresh(value => value + 1)
      },
    })
    clock.start()
    return () => clock.stop()
  }, [key])
  if (!key || !target) return null
  const value = reading?.key === key ? reading.value : null
  const usage = value?.usage
  const nowMs = usageNowMs ?? Number.NaN
  // The account projection already checked both identities. Never feed an
  // unfiltered response (including the primary account) to the overview.
  const windows = (usage?.rateLimitWindows ?? []).map(window => {
    const observedAt = window.observedAt ?? usage?.rateLimitObservedAt
    const used = window.usedPercent
    const dated = observedAt != null && observedAt > 0 && observedAt <= nowMs
    const reset = window.resetsAt
    return {
      ...window,
      resetsAt: reset != null && Number.isFinite(new Date(reset * 1000).getTime()) ? reset : null,
      observedAt: dated ? observedAt : null,
      usedPercent: dated && used != null && used >= 0 && used <= 100 ? used : null,
    }
  })
  const credits = reading?.key === key && usageNowMs !== null ? reading.resetCredits : null
  // Each reset with its own Use button; a reading from before resets kept their ids shows only the count.
  const resetRows = credits ? buildAiConnectionSavedResets(credits, nowMs, t, presentation) : null
  const panel = buildCodevalancheLimitsPanelModel({
    answer: { providers: { [target.providerId]: { rateLimitWindows: windows } }, codexResetCredits: resetRows ? null : credits },
    nowMs, t: (key, values) => translator.t(key, values), presentation,
  })
  const savedResets = panel.savedResets
  const card = target.providerId === "codex" ? panel.codex : panel.claude
  // Your AIs has a shorter freshness period. Do not select a winner if
  // any window was omitted, merged, or already marked stale on this page.
  const summary = card.rows.length === windows.length && windows.every(window =>
    window.observedAt !== null && nowMs - window.observedAt <= PROVIDER_RATE_LIMIT_OBSERVATION_FRESH_MS)
    ? limitingWindow(card) : null
  const measured = windows.filter(window => window.usedPercent !== null
    && (window.resetsAt === null || window.resetsAt * 1000 > nowMs))
  const limits = buildAiConnectionLimitsLeft({
    providerId: target.providerId, usage: usage ? { ...usage, rateLimitWindows: measured } : null, nowMs,
  })
  // Keep the original account labels (including Claude's model-specific
  // windows), bars and notices. Only promote the matching row once.
  const index = summary ? measured.findIndex(window => summary.key === target.providerId + ":"
    + resolveCodevalancheDesktopRateLimitWindowName({ windowName: window.windowName, windowMinutes: window.windowMinutes })) : -1
  const leading = summary && limits.rows[index] ? {
    ...limits.rows[index], percentText: summary.leftText, measuredText: summary.ageText, resetText: summary.resetText,
  } : null
  // Owner, 21 Nov 2026: the credits the account has sit in "Limits left", as credits.
  const creditRows = value?.supplement && usageNowMs !== null ? buildAiConnectionCreditsRows({ providerId: target.providerId,
    credits: value.supplement.credits, extraUsage: value.supplement.extraUsage, observedAt: value.usage?.rateLimitObservedAt ?? null,
    nowMs: usageNowMs, locale: presentation.locale, t: (key, values) => translator.t(key, values) }) : []
  const paceWarning = target.providerId === "anthropic-cli" ? describeAiConnectionPaceWarning(measured, nowMs, (key, values) => translator.t(key, values)) : null
  const week = measured.find(window => window.windowName === "seven_day")
  // Owner, 30 Oct 2026: the account's limits are their own card on its page, above its models.
  // Round 2 (9 Nov 2026, #8): Codex and Claude, the same "Limits left" card.
  return <section className="min-w-0 space-y-3" data-testid="ai-connection-subscription-usage" aria-busy={pending}>
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
      <h4 className={SETTINGS_GROUP_TITLE_CLASS}>{t("settings.aiConnections.limitsLeft")}</h4>
      {pending && !value ? <span role="status" className={AI_CONNECTION_COPY_CLASS}>{t("common.checking")}</span>
        : <Button variant="ghost" size="icon" className="h-[max(var(--cv-control-lg),44px)] w-11 shrink-0 sm:h-8 sm:w-8" aria-label={t("common.refresh")} title={t("common.refresh")}
          onClick={() => {
            setPending(true)
            setReading(null)
            setRefresh(value => value + 1)
          }}><RefreshCw aria-hidden className="size-[var(--cv-icon)]" /></Button>}
    </div>
    <div className={SETTINGS_CARD_CLASS + " min-w-0 space-y-3 p-4"}>
    {limits.planTierText ? <p className={AI_CONNECTION_COPY_CLASS}>{t("settings.common.planValue", { plan: formatCodevalancheProviderPlanTier(limits.planTierText) })}</p> : null}
    {paceWarning ? <p role="status" className="text-platform-body-lg cv-ai-type-caption text-[var(--cv-fg)]" data-testid="ai-connection-pace-warning">{paceWarning}</p> : null}
    {leading ? <ProviderRateLimitWindowList windows={[leading]} rowTextClass="text-platform-body-lg cv-ai-type-caption font-medium" testId="ai-connection-limiting-window" /> : null}
    {card.rows.filter(row => row.percentLeft === null).map(row =>
      <p key={row.key} className={AI_CONNECTION_COPY_CLASS}>
        {[row.title, t("settings.providers.noReading"), row.ageText ?? t("settings.providers.ageUnknown"), row.resetText].join(" · ")}
      </p>)}
    {limits.notice ? <p className={AI_CONNECTION_COPY_CLASS} data-testid="ai-connection-limits-notice">{limits.notice}</p> : null}
    <ProviderRateLimitWindowList windows={limits.rows.filter((_, i) => i !== index)} rowTextClass="text-platform-body-lg cv-ai-type-caption" testId="ai-connection-limits-rows" />
    {creditRows.map(row => <p key={row.id} className={AI_CONNECTION_COPY_CLASS + " flex min-w-0 justify-between gap-3"} data-testid={"ai-connection-" + row.id}>
      <span>{row.label}</span><span className="tabular-nums text-[var(--cv-fg)]">{row.value}</span></p>)}
    {target.providerId === "anthropic-cli" && !target.managed && value?.usage ? <AiConnectionClaudeResets weekResetsAt={week?.resetsAt ?? null} nowMs={nowMs} /> : null}
    {resetRows ? <AiConnectionSavedResets resets={resetRows} presentation={presentation} fetchImpl={fetchImpl} onUsed={() => setRefresh(value => value + 1)} />
      : savedResets ? <p className={AI_CONNECTION_COPY_CLASS} data-testid="ai-connection-saved-resets-count">
        {[savedResets.countText, savedResets.expiryText].filter(Boolean).join(" · ")}</p> : null}
    {!pending && !card.rows.length && limits.empty ? <p className={AI_CONNECTION_COPY_CLASS} data-testid="ai-connection-limits-empty">{!value?.usage
      ? t("settings.providers.statusUnavailable") : limits.empty === "after_next_message"
      ? t("settings.aiConnections.limitsAfterNextMessage", { name: "Claude" }) : t("settings.aiConnections.limitsNotReportedYet", { name: "Codex" })}</p> : null}
    </div>
  </section>
}
