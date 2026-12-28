/**
 * Settings → Limits, Astra 85. Pure: the usage route's answer in, the rows the
 * page draws and the notices it may raise out. Approved mockup:
 * docs/mockups/limite/. Official sources: audit/ASTRA-85.md, step 1.
 *
 * What it will not do, each one a claim it has no evidence for:
 * - show a percentage the provider did not report, or a "left" for a window
 *   that has already reset since it was read;
 * - present an old reading as current: past STALE_AFTER_MS it says so;
 * - raise a notice from anything but a fresh reading;
 * - show saved resets for Claude Code, which publishes none;
 * - offer to use a saved reset. That choice is made in Codex, with /usage.
 */

import {
  classifyCodevalancheDesktopRateLimitFreshness,
  resolveCodevalancheDesktopRateLimitWindowName,
} from "./codevalancheDesktopRateLimitFreshness.ts"
import {
  formatCodevalancheDate,
  formatCodevalancheTime,
  formatCodevalancheWeekday,
  type CodevalancheTimePresentation,
} from "../../localization/codevalancheTimeFormat.ts"
import { isRecord } from "../../isRecord.ts"
import type { UsageAnswer, UsageFields, UsageLocal, UsagePart, UsageRow, UsageSavedResets, UsageWindow } from "../../generated/contracts/workspace-routes/usage-limits.ts"
import type { CodevalancheMessageValues } from "../../localization/codevalancheLocaleMessages.ts"

const CODEVALANCHE_LIMITS_STALE_AFTER_MS = 30 * 60_000
const CODEVALANCHE_LIMITS_LOW_PERCENT = 20
const CODEVALANCHE_LIMITS_EXPIRY_NOTICE_MS = 24 * 60 * 60_000

type CodevalancheLimitsProviderId = "codex" | "anthropic-cli"

type Translate = (key: string, values?: CodevalancheMessageValues) => string

export type CodevalancheLimitsWindowRow = {
  key: string
  title: string
  /** "Resets today at 14:30", "It has reset since the last check", or "Reset time not reported". */
  resetText: string
  /** 0-100, null when unreported or no longer valid. */
  percentLeft: number | null
  leftText: string | null
  low: boolean
  ageText: string | null
  stale: boolean
  meterLabel: string
}

export type CodevalancheLimitsProviderCard = {
  providerId: CodevalancheLimitsProviderId
  label: string
  rows: CodevalancheLimitsWindowRow[]
  /** Shown instead of rows when nothing has been read yet. */
  unknownText: string | null
}

type CodevalancheLimitsSavedResets = {
  countText: string
  expiryText: string | null
  howText: string
}

export type CodevalancheLimitsNotice = {
  /** Stable for one limit window or one saved reset; "shown once" keys off it. */
  id: string
  title: string
  body: string
}

export type CodevalancheLimitsPanelModel = {
  codex: CodevalancheLimitsProviderCard
  savedResets: CodevalancheLimitsSavedResets | null
  claude: CodevalancheLimitsProviderCard
  claudeNote: string
  notices: CodevalancheLimitsNotice[]
}

type ReportedWindow = UsageFields<UsageWindow>

export type CodevalancheLimitsUsageAnswer = UsagePart<UsageAnswer, {
  providers?: Record<string, unknown> | null
  local?: UsagePart<UsageLocal, { codex?: UsagePart<UsageRow, { rateLimitWindows?: unknown }> | null }> | null
  codexResetCredits?: UsageFields<UsageSavedResets> | null
}>

/** What every screen may use of a usage answer. A part of another shape is a part that did not come; no object is no answer. */
export function readCodevalancheLimitsUsageAnswer(body: unknown) {
  if (!isRecord(body)) return null
  const part = (value: unknown) => isRecord(value) ? value : undefined
  const connections: Record<string, Record<string, unknown> | undefined> = {}
  for (const [id, row] of Object.entries(part(body.connections) ?? {})) connections[id] = part(row)
  return {
    providers: part(body.providers),
    connections: isRecord(body.connections) ? connections : undefined,
    defaultSourceBindings: part(body.defaultSourceBindings),
    local: isRecord(body.local) ? { codex: part(body.local.codex) } : undefined,
    codexResetCredits: part(body.codexResetCredits),
  }
}

const PROVIDER_LABEL: Record<CodevalancheLimitsProviderId, string> = { codex: "Codex", "anthropic-cli": "Claude Code" }

export function buildCodevalancheLimitsPanelModel(input: {
  answer: CodevalancheLimitsUsageAnswer | null
  nowMs: number
  t: Translate
  presentation: CodevalancheTimePresentation
}): CodevalancheLimitsPanelModel {
  const { answer, nowMs, t, presentation } = input
  const notices: CodevalancheLimitsNotice[] = []
  const codexWindows = readWindows(answer?.local?.codex?.rateLimitWindows)
    ?? readWindows(readRecord(answer?.providers?.codex)?.rateLimitWindows)
    ?? []
  const claudeWindows = readWindows(readRecord(answer?.providers?.["anthropic-cli"])?.rateLimitWindows) ?? []
  const codex = buildCard("codex", codexWindows, t("settings.limits.unknownCodex"), input, notices)
  const claude = buildCard("anthropic-cli", claudeWindows, t("settings.limits.unknownClaude"), input, notices)
  const savedResets = buildSavedResets(answer?.codexResetCredits ?? null, nowMs, t, presentation, notices)
  return { codex, savedResets, claude, claudeNote: t("settings.limits.claudeNoBanked"), notices }
}

function buildCard(
  providerId: CodevalancheLimitsProviderId,
  windows: ReportedWindow[],
  unknownText: string,
  input: { nowMs: number; t: Translate; presentation: CodevalancheTimePresentation },
  notices: CodevalancheLimitsNotice[],
): CodevalancheLimitsProviderCard {
  const { nowMs, t, presentation } = input
  const label = PROVIDER_LABEL[providerId]
  const rows: CodevalancheLimitsWindowRow[] = []
  const seen = new Set<string>()
  const ordered = windows
    .map((window) => ({ window, name: resolveCodevalancheDesktopRateLimitWindowName({
      windowName: typeof window.windowName === "string" ? window.windowName : null,
      windowMinutes: finite(window.windowMinutes),
    }) }))
    .filter((entry): entry is { window: ReportedWindow; name: string } => entry.name !== null)
    .sort((left, right) => rank(left.name) - rank(right.name))
  for (const { window, name } of ordered) {
    if (seen.has(name)) continue
    seen.add(name)
    const title = name === "five_hour" ? t("settings.limits.fiveHours")
      : name === "weekly" ? t("settings.limits.weekly")
        : t("settings.limits.otherWindowGeneric")
    const resetsAt = finite(window.resetsAt)
    const observedAt = finite(window.observedAt)
    const used = finite(window.usedPercent)
    const freshness = classifyCodevalancheDesktopRateLimitFreshness({ resetsAtUnixSeconds: resetsAt, observedAtMs: observedAt, nowMs })
    const resetPassed = resetsAt !== null && freshness === "expired"
    const percentLeft = used !== null && !resetPassed ? Math.max(0, Math.min(100, Math.round(100 - used))) : null
    const age = observedAt !== null && observedAt <= nowMs ? nowMs - observedAt : null
    const stale = age === null || age > CODEVALANCHE_LIMITS_STALE_AFTER_MS
    const resetText = resetPassed ? t("settings.limits.resetSince")
      : resetsAt === null ? t("settings.limits.resetUnknown")
        : t("settings.limits.resets", { when: describeWhen(resetsAt * 1_000, nowMs, t, presentation) })
    const low = percentLeft !== null && percentLeft < CODEVALANCHE_LIMITS_LOW_PERCENT
    rows.push({
      key: `${providerId}:${name}`,
      title,
      resetText,
      percentLeft,
      leftText: percentLeft === null ? null : t("settings.limits.left", { percent: percentLeft }),
      low,
      ageText: age === null ? null : t(stale ? "settings.limits.stale" : "settings.limits.age", { age: describeAge(age, t) }),
      stale,
      meterLabel: t("settings.limits.window", { provider: label, window: title }),
    })
    if (low && !stale && freshness === "current" && resetsAt !== null) {
      notices.push({
        id: `low:${providerId}:${name}:${resetsAt}`,
        title: t("settings.limits.lowTitle", { provider: label }),
        body: t(name === "five_hour" ? "settings.limits.lowBody" : "settings.limits.lowBodyWindow", {
          percent: percentLeft,
          window: title,
          when: describeWhen(resetsAt * 1_000, nowMs, t, presentation),
        }),
      })
    }
  }
  return { providerId, label, rows, unknownText: rows.length === 0 ? unknownText : null }
}

function buildSavedResets(
  credits: CodevalancheLimitsUsageAnswer["codexResetCredits"],
  nowMs: number,
  t: Translate,
  presentation: CodevalancheTimePresentation,
  notices: CodevalancheLimitsNotice[],
): CodevalancheLimitsSavedResets | null {
  if (!credits) return null
  const count = typeof credits.availableCount === "number" && Number.isInteger(credits.availableCount)
    ? credits.availableCount : null
  // Unknown or zero: there is nothing to show and nothing to use.
  if (count === null || count <= 0) return null
  const expiries = (Array.isArray(credits.expiresAt) ? credits.expiresAt : [])
    .map(finite)
    .filter((value): value is number => value !== null && value * 1_000 > nowMs)
    .sort((left, right) => left - right)
  const first = expiries[0] ?? null
  const observedAt = finite(credits.observedAt)
  const fresh = observedAt !== null && observedAt <= nowMs && nowMs - observedAt <= CODEVALANCHE_LIMITS_STALE_AFTER_MS
  if (first !== null && fresh && first * 1_000 - nowMs <= CODEVALANCHE_LIMITS_EXPIRY_NOTICE_MS) {
    notices.push({
      id: `expiry:codex:${first}`,
      title: t("settings.limits.expiryTitle"),
      body: t("settings.limits.expiryBody", { when: describeWhen(first * 1_000, nowMs, t, presentation) }),
    })
  }
  return {
    countText: t("settings.limits.banked", { count }),
    expiryText: first === null ? null : t("settings.limits.bankedExpiry", {
      date: formatCodevalancheDate(first * 1_000, presentation, { month: "long", year: false }),
    }),
    howText: t("settings.limits.bankedHow"),
  }
}

/** "today at 14:30", "Monday at 09:00" inside the coming week, else "3 November at 09:00". */
function describeWhen(atMs: number, nowMs: number, t: Translate, presentation: CodevalancheTimePresentation): string {
  const time = formatCodevalancheTime(atMs, presentation)
  if (formatCodevalancheDate(atMs, presentation) === formatCodevalancheDate(nowMs, presentation)) {
    return t("settings.limits.todayAt", { time })
  }
  const day = atMs - nowMs < 6 * 24 * 60 * 60_000
    ? formatCodevalancheWeekday(atMs, presentation, { weekday: "long" })
    : formatCodevalancheDate(atMs, presentation, { month: "long", year: false })
  return t("settings.limits.dayAt", { day, time })
}

function describeAge(ageMs: number, t: Translate): string {
  const minutes = Math.floor(ageMs / 60_000)
  if (minutes < 1) return t("settings.limits.lessThanMinute")
  if (minutes < 60) return t("settings.limits.minutes", { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return t("settings.limits.hours", { n: hours })
  return t("settings.limits.days", { n: Math.floor(hours / 24) })
}

function rank(name: string): number {
  return name === "five_hour" ? 0 : name === "weekly" ? 1 : 2
}

function readWindows(value: unknown): ReportedWindow[] | null {
  if (!Array.isArray(value)) return null
  const windows = value.filter((entry): entry is ReportedWindow => readRecord(entry) !== null)
  return windows.length > 0 ? windows : null
}

function readRecord(value: unknown): UsageFields<UsageRow> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as UsageFields<UsageRow> : null
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

// ---- "Shown once" ---------------------------------------------------------

const SHOWN_STORAGE_KEY = "codevalanche.limits.shownNotices.v1"

/** Notices not shown before; records them so the next read stays quiet. */
export function takeUnshownCodevalancheLimitsNotices(
  notices: readonly CodevalancheLimitsNotice[],
  storage: Pick<Storage, "getItem" | "setItem"> | null,
): CodevalancheLimitsNotice[] {
  if (notices.length === 0) return []
  let shown: string[] = []
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(SHOWN_STORAGE_KEY) ?? "[]")
    if (Array.isArray(parsed)) shown = parsed.filter((entry): entry is string => typeof entry === "string")
  } catch {
    shown = []
  }
  const fresh = notices.filter((notice) => !shown.includes(notice.id))
  if (fresh.length === 0) return []
  try {
    storage?.setItem(SHOWN_STORAGE_KEY, JSON.stringify([...shown, ...fresh.map((notice) => notice.id)].slice(-50)))
  } catch {
    // Without storage a notice may repeat after a restart; it is never lost.
  }
  return fresh
}
