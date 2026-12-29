"use client"
import { CODEVALANCHE_SETTINGS_ERROR_CODE, CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"

/**
 * Settings → Limits (Astra 85), built to the approved mockup in
 * docs/mockups/limite/. Read-only: one row per limit window, saved Codex resets
 * when Codex reports them, and nothing that uses one. Every value comes from
 * `buildCodevalancheLimitsPanelModel`, which owns the honesty rules.
 */

import { useEffect, useMemo, useState } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { getSharedClock } from "@/lib/ui/sharedClock"

import {
  buildCodevalancheLimitsPanelModel,
  type CodevalancheLimitsProviderCard,
  readCodevalancheLimitsUsageAnswer,
  type CodevalancheLimitsUsageAnswer,
  type CodevalancheLimitsWindowRow,
} from "@/lib/desktop/limits/index.ts"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_GROUP_TITLE_TRAILING_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
} from "@/lib/ui/settings-layout-styles"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

const USAGE_ENDPOINT = `${codevalancheRoutePath("/api/codevalanche-desktop/usage")}?local=1`
const REFRESH_TICK_MS = 60_000
const MUTED = "text-platform-caption text-[var(--cv-fg-muted)]"
const LOW_TEXT = "text-[var(--cv-danger)]"

type LimitsUsageRead = { kind: "loading" } | { kind: "failed" } | { kind: "ready"; answer: CodevalancheLimitsUsageAnswer }

/** Compare the tightest current plan windows. No extrapolation across stale or missing readings. */
export function limitingWindow(card: CodevalancheLimitsProviderCard) {
  if (!card.rows.length || card.rows.some(row => row.stale || row.percentLeft === null)) return null
  return card.rows.reduce((a,b) => a.percentLeft! <= b.percentLeft! ? a : b)
}

export function CodevalancheDesktopSettingsLimitsSection(props: {
  /** Tests and previews pass a fixed answer instead of reading the route. */
  answer?: CodevalancheLimitsUsageAnswer
  nowMs?: number
}) {
  const { translator, presentation } = useCodevalancheLocalization()
  const [state, setState] = useState<LimitsUsageRead>(() => props.answer ? { kind: "ready", answer: props.answer } : { kind: "loading" })
  const [nowMs, setNowMs] = useState(() => props.nowMs ?? Date.now())
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (props.answer) return
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await requestCodevalancheRoute(USAGE_ENDPOINT, { signal: controller.signal })
        if (!response.ok) throw new CodevalancheSettingsError(CODEVALANCHE_SETTINGS_ERROR_CODE.limitsUsageRequestFailed, String(response.status))
        const answer = readCodevalancheLimitsUsageAnswer(await response.json())
        if (!answer) throw new CodevalancheSettingsError(CODEVALANCHE_SETTINGS_ERROR_CODE.limitsUsageRequestFailed, String(response.status))
        setState({ kind: "ready", answer })
        setNowMs(Date.now())
      } catch {
        if (!controller.signal.aborted) setState((current) => current.kind === "ready" ? current : { kind: "failed" })
      }
    })()
    return () => controller.abort()
  }, [props.answer, attempt])

  // Ages and "may be out of date" move with the clock while the page is open.
  useEffect(() => {
    if (props.nowMs !== undefined) return
    return getSharedClock(REFRESH_TICK_MS).subscribe(setNowMs)
  }, [props.nowMs])

  const model = useMemo(() => state.kind === "ready"
    ? buildCodevalancheLimitsPanelModel({ answer: state.answer, nowMs, t: (key, values) => translator.t(key, values), presentation })
    : null, [state, nowMs, translator, presentation])
  const t = (key: string, values?: Record<string, string | number>) => translator.t(key, values)

  return (
    <div className={SETTINGS_PAGE_CLASS} data-testid="settings-limits">
      <div className="space-y-2">
        <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{t("settings.limits.title")}</h2>
        <p className="max-w-[70ch] text-platform-body text-[var(--cv-fg-secondary)]">{t("settings.limits.lead")}</p>
      </div>
      {state.kind === "failed" ? (
        <div className={cn(SETTINGS_CARD_CLASS, "flex items-center justify-between gap-4 px-4 py-3")} role="alert">
          <span className="text-platform-body">{t("settings.limits.loadFailed")}</span>
          <Button variant="outline" size="sm" onClick={() => { setState({ kind: "loading" }); setAttempt((value) => value + 1) }}>
            {t("common.tryAgain")}
          </Button>
        </div>
      ) : null}
      {model ? (
        <>
          <div className="grid gap-2 sm:grid-cols-2" data-testid="limits-overview">
            {[model.codex, model.claude].map(card => {
              const row = limitingWindow(card)
              return <div key={card.providerId} className={cn(SETTINGS_CARD_CLASS, "p-3")}>
                <strong>{card.label}</strong>
                {row ? <>
                  <div className={cn("text-sm font-medium", row.low && LOW_TEXT)}>{row.title} · {row.leftText}</div>
                  <span className={MUTED}>{row.resetText}</span>
                </> : <p className={MUTED}>{studioT("studio.quota.unconfirmed")}</p>}
              </div>
            })}
          </div>
          <ProviderGroup card={model.codex} trailing={t("settings.limits.timezone")}>
            {model.savedResets ? (
              <div className={cn(SETTINGS_CARD_CLASS, "flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-4")} data-testid="limits-saved-resets">
                <div className="flex min-w-0 flex-col">
                  <strong className="text-platform-body font-semibold">{model.savedResets.countText}</strong>
                  {model.savedResets.expiryText ? <span className={MUTED}>{model.savedResets.expiryText}</span> : null}
                </div>
                <span className={cn(MUTED, "max-w-[44ch] text-end")}>{model.savedResets.howText}</span>
              </div>
            ) : null}
          </ProviderGroup>
          <ProviderGroup card={model.claude}>
            <p className={MUTED}>{model.claudeNote}</p>
          </ProviderGroup>
        </>
      ) : null}
    </div>
  )
}

function ProviderGroup(props: { card: CodevalancheLimitsProviderCard; trailing?: string; children?: React.ReactNode }) {
  const { card } = props
  const headingId = `limits-${card.providerId}`
  return (
    <section className={SETTINGS_GROUP_CLASS} aria-labelledby={headingId} data-testid={`limits-provider-${card.providerId}`}>
      <div className="flex items-baseline justify-between gap-4">
        <h3 id={headingId} className={SETTINGS_GROUP_TITLE_CLASS}>{card.label}</h3>
        {props.trailing && card.rows.length > 0 ? <span className={SETTINGS_GROUP_TITLE_TRAILING_CLASS}>{props.trailing}</span> : null}
      </div>
      <div className={SETTINGS_CARD_CLASS}>
        {card.unknownText ? (
          <div className="px-4 py-4 text-platform-caption text-[var(--cv-fg-muted)]" data-testid="limits-unknown">{card.unknownText}</div>
        ) : (
          <ul className="m-0 list-none p-0">
            {card.rows.map((row) => <WindowRow key={row.key} row={row} />)}
          </ul>
        )}
      </div>
      {props.children}
    </section>
  )
}

function WindowRow({ row }: { row: CodevalancheLimitsWindowRow }) {
  return (
    <li
      className="grid min-h-[60px] grid-cols-[minmax(0,1fr)_80px] items-center gap-4 border-b border-[var(--cv-border-subtle)] px-4 py-3 last:border-b-0 lg:grid-cols-[minmax(0,1fr)_160px_minmax(90px,auto)_200px]"
      data-testid="limits-window-row"
    >
      <div className="flex min-w-0 flex-col">
        <strong className="text-platform-body font-semibold">{row.title}</strong>
        <span className={MUTED}>{row.resetText}</span>
      </div>
      {row.percentLeft !== null ? (
        <div
          className="col-span-full h-1.5 overflow-hidden rounded-[var(--cv-radius-pill)] bg-[var(--cv-surface-raised)] lg:col-span-1"
          role="meter"
          aria-label={row.meterLabel}
          aria-valuenow={row.percentLeft}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <span
            className={cn("block h-full", row.low ? "bg-[var(--cv-danger)]" : "bg-[var(--cv-accent)]")}
            style={{ width: `${row.percentLeft}%` }}
          />
        </div>
      ) : <span className="hidden lg:block" />}
      <span className={cn("whitespace-nowrap text-end text-platform-body font-semibold tabular-nums", row.low && LOW_TEXT)}>{row.leftText ?? ""}</span>
      <span className={cn("text-end text-platform-caption", row.stale ? "italic text-[var(--cv-fg-secondary)]" : "text-[var(--cv-fg-muted)]")}>
        {row.ageText ?? ""}
      </span>
    </li>
  )
}
