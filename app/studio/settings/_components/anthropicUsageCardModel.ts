/**
 * anthropicUsageCardModel.ts
 *
 * The usage block of the Anthropic settings card, computed by a function a
 * test can execute instead of by JSX nobody can run. Same reason the composer
 * indicator grew `usageIndicatorModel.ts`: the card was asserting three things
 * about the present that it had no evidence for.
 *
 * What the card used to render, and why each was a fabrication:
 *
 *   1. A green "live" pill, hardcoded in the markup. It was printed whenever
 *      a usage row existed at all, so a status observed four days ago was
 *      announced as live. Nothing in the payload was consulted.
 *
 *   2. "5-hour limit", hardcoded. The store records the window the provider
 *      NAMED (`rateLimitType`); when Claude reported a weekly window the card
 *      still said 5-hour. The window is now named by the provider or not at
 *      all.
 *
 *   3. `toLocaleTimeString` on the reset moment, i.e. a bare "06:45 PM". A
 *      four-day-old reset therefore read as this evening. Reset moments now
 *      go through `describeCodevalancheDesktopRateLimitReset`, which never renders
 *      a bare clock reading for a moment that has passed.
 *
 * The rule this file enforces: LIVE IS A CLAIM, AND CLAIMS NEED EVIDENCE. The
 * only thing that earns the live pill is a freshness classification of
 * "current" computed from the provider's own reset time or observation stamp.
 * Everything else renders as stale (with its age) or unknown, and a stale
 * reading is labelled as last-seen rather than as now.
 */

import {
  classifyCodevalancheDesktopRateLimitFreshness,
  formatCodevalancheDesktopRateLimitWindow,
  isCodevalancheDesktopRateLimitStatus,
} from "../../../../lib/desktop/limits/index.ts"
import {
  formatCodevalancheSettingsDate,
  formatCodevalancheSettingsTime,
  readCodevalancheSettingsFormattingLocale,
  translateCodevalancheSettings as settingsT,
} from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import type { CodevalancheSettingsTranslationKey } from "../../../../lib/localization/codevalancheSettingsLocaleKeys.ts"
import type { UsagePart, UsageRow, UsageWindow } from "../../../../lib/generated/contracts/workspace-routes/usage-limits.ts"

export type AnthropicUsageCardSnapshot = UsagePart<UsageRow, {
  fiveHourStatus?: string | null
  fiveHourResetsAt?: number | null
  rateLimitType?: string | null
  rateLimitObservedAt?: number | null
  /** True when Claude Code said extra usage is serving the rejected window. */
  isUsingOverage?: boolean | null
  rateLimitWindows?: ProviderRateLimitWindowSnapshot[] | null
  planTier?: string | null
  lastTurnInputTokens?: number | null
  lastTurnCacheReadInputTokens?: number | null
  lastTurnCacheCreationInputTokens?: number | null
  lastTurnOutputTokens?: number | null
}>

/** One rolling window exactly as the provider reported it (usage-store shape). */
export type ProviderRateLimitWindowSnapshot = UsagePart<UsageWindow, {
  windowName?: string | null
  windowMinutes?: number | null
  resetsAt?: number | null
  usedPercent?: number | null
  observedAt?: number | null
}>

export type ProviderRateLimitWindowRow = {
  /** e.g. "5-hour", "weekly" — the provider's own window name, humanized. */
  label: string
  /** "62% used" — null when the provider reported no percentage. */
  percentText: string | null
  /** Bounded 0-100 for a fill bar, matching `percentText` ("62% left" draws 62); null when unreported. */
  percentValue: number | null
  /** Reset phrase from the shared describer, or null when unusable. */
  resetText: string | null
  /**
   * "stale — last seen 25 hours ago", or null while the reading still
   * describes now. See `isStale`.
   */
  measuredText: string | null
  /**
   * The percentage is a PAST observation, not the present.
   *
   * A reset time in the future says the WINDOW has not rolled over; it says
   * nothing about whether the number inside it is current, and for a weekly
   * window it stays in the future for six days. That gap is what shipped: the
   * Codex rate-limit probe spawns the vendored Codex binary, that binary is an
   * on-demand runtime pack which is not installed, so every refresh returned
   * false and the card kept painting a day-old "54%" as a live green bar with
   * no age on it. A reading nothing can refresh must say so.
   */
  isStale: boolean
  tone: "ok" | "warning" | "danger" | "unknown"
}

/**
 * How long a reported percentage may be presented as the present.
 *
 * `ensureFreshCodevalancheDesktopCodexRateLimits` re-reads anything older than
 * five minutes, so three missed cycles mean the refresh is FAILING rather than
 * merely idle — and a failing refresh is exactly the case the user must be able
 * to see, because the number will otherwise never move again.
 */
export const PROVIDER_RATE_LIMIT_OBSERVATION_FRESH_MS = 15 * 60_000

/**
 * Which window the provider named, before any surface words it. Settings and
 * the composer's context popover phrase the same kinds in their own bundles.
 */
export type ProviderRateLimitWindowKind =
  /** `model`: a family metered on its own, as Antigravity's `five_hour_<family>` (f94). */
  | { kind: "fiveHour"; model?: string }
  | { kind: "weeklyAllModels" }
  | { kind: "weeklyModel"; model: string }
  | { kind: "weekly" }
  /** The provider's own name, humanized; "unknown" when it sent none. */
  | { kind: "named"; name: string }

/** Families whose spelling is not their key title-cased (Antigravity's shared Claude and GPT quota). */
const RATE_LIMIT_FAMILY_NAMES: Readonly<Record<string, string>> = { claude_gpt: "Claude & GPT" }
function rateLimitFamilyName(key: string): string {
  return RATE_LIMIT_FAMILY_NAMES[key] ?? key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
}

export function classifyProviderRateLimitWindow(
  windowName: string | null | undefined,
  windowMinutes: number | null,
): ProviderRateLimitWindowKind {
  const normalized = typeof windowName === "string" ? windowName.trim().toLowerCase().replace(/[\s-]+/g, "_") : ""
  if (normalized.startsWith("five_hour_")) return { kind: "fiveHour", model: rateLimitFamilyName(normalized.slice("five_hour_".length)) }
  if (normalized === "five_hour" || normalized === "5_hour" || windowMinutes === 300) return { kind: "fiveHour" }
  // Claude Code's own `rate_limit_event` names its weekly windows
  // `seven_day` for all models and `seven_day_<model>` per model.
  if (normalized === "seven_day") return { kind: "weeklyAllModels" }
  if (normalized.startsWith("seven_day_")) {
    return { kind: "weeklyModel", model: rateLimitFamilyName(normalized.slice("seven_day_".length)) }
  }
  if (normalized === "weekly" || windowMinutes === 10_080) return { kind: "weekly" }
  return { kind: "named", name: formatCodevalancheDesktopRateLimitWindow(windowName ?? null) }
}

export function formatAnthropicUsageWindowLabel(
  windowName: string | null | undefined,
  windowMinutes: number | null,
  translate: (key: CodevalancheSettingsTranslationKey) => string = settingsT,
): string {
  const window = classifyProviderRateLimitWindow(windowName, windowMinutes)
  switch (window.kind) {
    case "fiveHour": return window.model ? `${translate("settings.providers.duration.fiveHour")} · ${window.model}` : translate("settings.providers.duration.fiveHour")
    case "weeklyAllModels": return translate("settings.providers.duration.weeklyAllModels")
    case "weeklyModel": return `${translate("settings.providers.duration.weekly")} · ${window.model}`
    case "weekly": return translate("settings.providers.duration.weekly")
    case "named": return formatProviderRateLimitDuration(windowMinutes, translate as DurationTranslate) ?? window.name
  }
}

type DurationTranslate = (key: CodevalancheSettingsTranslationKey, values?: { count: number }) => string
/**
 * Your AIs (owner, 8 Nov 2026): a window is named by how long it lasts, as
 * the provider reported it: daily, monthly, "N-hour", "N-day". Null when it
 * reported no length; the caller then keeps the provider's own name.
 */
export function formatProviderRateLimitDuration(windowMinutes: number | null, translate: DurationTranslate = settingsT): string | null {
  if (windowMinutes === null || !Number.isFinite(windowMinutes) || windowMinutes <= 0) return null
  if (windowMinutes === 1_440) return translate("settings.providers.duration.daily")
  if (windowMinutes >= 28 * 1_440 && windowMinutes <= 31 * 1_440) return translate("settings.providers.duration.monthly")
  if (windowMinutes % 1_440 === 0) return translate("settings.providers.duration.days", { count: windowMinutes / 1_440 })
  if (windowMinutes % 60 === 0) return translate("settings.providers.duration.hours", { count: windowMinutes / 60 })
  return null
}

/**
 * The parts of one reported window that do not depend on wording: the bounded
 * percentage, when it was observed, whether it is too old to describe now, and
 * the tone it earns. A stale percentage does not get to grade itself: "ok" is a
 * claim about the headroom the user has NOW, and the reading has no evidence.
 */
export type ProviderRateLimitWindowReading = {
  percent: number | null
  observedAt: number | null
  isStale: boolean
  tone: ProviderRateLimitWindowRow["tone"]
}

export function readProviderRateLimitWindow(
  window: ProviderRateLimitWindowSnapshot,
  nowMs: number,
  observedAtMs?: number | null,
): ProviderRateLimitWindowReading {
  const percent = typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent)
    ? Math.max(0, Math.min(100, window.usedPercent))
    : null
  const observedAt = typeof window.observedAt === "number" && Number.isFinite(window.observedAt)
    ? window.observedAt
    : typeof observedAtMs === "number" && Number.isFinite(observedAtMs)
      ? observedAtMs
      : null
  // A percentage is the only part of the row that ages. The reset moment is
  // a fact about the window and stays true however old the observation is,
  // so it is never suppressed here.
  const age = observedAt === null ? null : nowMs - observedAt
  const isStale = percent !== null
    && age !== null
    && age >= 0
    && age > PROVIDER_RATE_LIMIT_OBSERVATION_FRESH_MS
  return {
    percent,
    observedAt,
    isStale,
    tone: percent === null || isStale
      ? "unknown"
      : percent >= 90 ? "danger" : percent >= 70 ? "warning" : "ok",
  }
}

/**
 * Every provider-reported rolling window, one row each, in the provider's own
 * order. A window with no percentage still earns a row when it reported a
 * reset — "resets Thursday 09:00" is a fact worth seeing — and the tone only
 * grades percentages the provider actually sent.
 */
export function buildProviderRateLimitWindowRows(input: {
  windows: ProviderRateLimitWindowSnapshot[] | null | undefined
  nowMs: number
  /**
   * Observation moment for windows that did not carry their own. The Codex
   * store stamps every window, but a provider that stamps once per snapshot
   * still gets an honest age.
   */
  observedAtMs?: number | null
  /**
   * APP-17: drop per-model weekly windows (`seven_day_<model>`). Claude's
   * Settings card shows only the 5-hour and all-models weekly windows; the
   * per-model row was fed by a probe that needed the CLI's sign-in.
   */
  omitPerModelWindows?: boolean
}): ProviderRateLimitWindowRow[] {
  const rows: ProviderRateLimitWindowRow[] = []
  for (const window of input.windows ?? []) {
    if (!window || typeof window !== "object") continue
    if (input.omitPerModelWindows
      && classifyProviderRateLimitWindow(window.windowName, window.windowMinutes ?? null).kind === "weeklyModel") continue
    const { percent, observedAt, isStale, tone } = readProviderRateLimitWindow(window, input.nowMs, input.observedAtMs)
    const resetText = describeWindowReset(window.resetsAt ?? null, input.nowMs)
    if (percent === null && resetText === null) continue
    const ageText = isStale ? describeAge(observedAt, input.nowMs) : null
    const minutes = typeof window.windowMinutes === "number" && Number.isFinite(window.windowMinutes)
      ? window.windowMinutes
      : null
    const named = formatAnthropicUsageWindowLabel(window.windowName, minutes)
    rows.push({
      // Codex files windows under the slot words "primary"/"secondary"; those are never a name.
      label: named === "unknown" || named === "primary" || named === "secondary" ? settingsT("settings.providers.usageWindow") : named,
      percentText: percent === null ? null : settingsT("settings.providers.percent", { count: Math.round(percent) }),
      percentValue: percent,
      resetText,
      measuredText: isStale
        ? ageText
          ? settingsT("settings.providers.staleLastSeen", { time: ageText })
          : settingsT("settings.providers.stale")
        : null,
      isStale,
      tone,
    })
  }
  return rows
}


/**
 * The reference spelling the owner asked for (Claude Code's own popover):
 * under a day away -> "Resets in 2 hr 9 min"; further out -> "Resets Mon
 * 10:00 PM"; past or unreadable -> nothing rather than a stale-looking time.
 */
function describeWindowReset(resetsAtUnixSeconds: number | null, nowMs: number): string | null {
  if (resetsAtUnixSeconds === null || !Number.isFinite(resetsAtUnixSeconds)) return null
  const resetMs = resetsAtUnixSeconds * 1_000
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) return null
  const deltaMinutes = Math.round((resetMs - nowMs) / 60_000)
  if (deltaMinutes < 60) return settingsT("settings.providers.resetsInMinutes", { count: Math.max(1, deltaMinutes) })
  if (deltaMinutes < 24 * 60) {
    const hours = Math.floor(deltaMinutes / 60)
    const minutes = deltaMinutes % 60
    return minutes === 0
      ? settingsT("settings.providers.resetsInHours", { count: hours })
      : settingsT("settings.providers.resetsInHoursMinutes", { hours, minutes })
  }
  const resetsAt = new Date(resetMs)
  const date = formatCodevalancheSettingsDate(resetsAt, { month: "short", year: false })
  const time = formatCodevalancheSettingsTime(resetsAt)
  return settingsT("settings.providers.resetsAt", { date, time })
}

export type AnthropicUsageCardFreshness = "live" | "stale" | "unknown"

export type AnthropicUsageCardModel = {
  /** True only when there is something honest to show. */
  visible: boolean
  /**
   * "live" is earned, never assumed. It requires a freshness classification
   * of "current" from the provider's own reset time or observation stamp.
   */
  freshness: AnthropicUsageCardFreshness
  /** The words next to the dot. Never the bare word "live" unless earned. */
  freshnessText: string
  /** How old the reading is, when it can be dated. Null when it cannot. */
  ageText: string | null
  /** e.g. "5-hour limit - Within limit", or "...- last seen Within limit". */
  limitText: string | null
  limitTone: "ok" | "warning" | "danger" | "unknown"
  /** Reset phrase from the shared describer, or null when unusable. */
  resetText: string | null
  /**
   * APP-15 (19 Oct 2026): the plain "limit reached" line, e.g. "5-hour limit
   * — Rate limited · Resets in 2 hours". Built ONLY from what Claude Code itself
   * said in its stream (`rate_limit_event` status `rejected` and its reset),
   * and only while that reading still describes now. Null otherwise, and null
   * while extra usage is serving the window (the run is not stopped).
   */
  limitNotice: string | null
  /**
   * APP-17: "5-hour limit — Approaching limit" when Claude Code's stream said
   * `allowed_warning` for a window it sent NO percentage for (a percentage,
   * when sent, is already its own row). Null otherwise.
   */
  warningNotice: string | null
  /**
   * APP-17: tokens Claude Code recorded in its own local session history over
   * the last 24 hours, 7 days and 30 days. Null when nothing was recorded.
   */
  localHistoryTokensText: string | null
  /** Plan tier exactly as the credential named it. Null when unnamed. */
  planTierText: string | null
  lastTurnText: string | null
  /** Every rolling window the provider reported (5-hour, weekly, …). */
  windowRows: ProviderRateLimitWindowRow[]
}

function emptyAnthropicUsageCardModel(): AnthropicUsageCardModel {
  return {
    visible: false,
    freshness: "unknown",
    freshnessText: settingsT("settings.providers.noReading"),
    ageText: null,
    limitText: null,
    limitTone: "unknown",
    resetText: null,
    limitNotice: null,
    warningNotice: null,
    localHistoryTokensText: null,
    planTierText: null,
    lastTurnText: null,
    windowRows: [],
  }
}

/**
 * APP-17: token totals Claude Code wrote into its own session history on disk
 * (the `projects` folder of its config directory), as the usage route
 * publishes them. Fresh tokens are input + output; cache traffic travels
 * beside them and is never folded in.
 */
export type ClaudeLocalHistoryTokenWindow = {
  inputTokens: number
  outputTokens: number
  cacheCreationInputTokens: number
  cacheReadInputTokens: number
}

export type ClaudeLocalHistoryTokenTotals = {
  day: ClaudeLocalHistoryTokenWindow
  week: ClaudeLocalHistoryTokenWindow
  month: ClaudeLocalHistoryTokenWindow
}

export function describeClaudeLocalHistoryTokens(
  totals: ClaudeLocalHistoryTokenTotals | null | undefined,
  translate: typeof settingsT = settingsT,
): string | null {
  if (!totals || typeof totals !== "object") return null
  const fresh = (window: ClaudeLocalHistoryTokenWindow | undefined): number | null => {
    if (!window || typeof window !== "object") return null
    const read = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
    return read(window.inputTokens) + read(window.outputTokens)
  }
  const day = fresh(totals.day)
  const week = fresh(totals.week)
  const month = fresh(totals.month)
  // Nothing recorded is shown as nothing, never as "0 tokens".
  if (day === null || week === null || month === null || month === 0) return null
  const format = (count: number) => {
    try {
      return new Intl.NumberFormat(readCodevalancheSettingsFormattingLocale(), { notation: "compact", maximumFractionDigits: 1 }).format(count)
    } catch {
      return String(count)
    }
  }
  return translate("settings.providers.localHistoryTokens", { day: format(day), week: format(week), month: format(month) })
}

export function buildAnthropicUsageCardModel(input: {
  usage: AnthropicUsageCardSnapshot | null
  nowMs: number
  translate?: typeof settingsT
  localHistory?: ClaudeLocalHistoryTokenTotals | null
}): AnthropicUsageCardModel {
  const translate = input.translate ?? settingsT
  const usage = input.usage
  const localHistoryTokensText = describeClaudeLocalHistoryTokens(input.localHistory, translate)
  if (!usage) {
    return localHistoryTokensText
      ? { ...emptyAnthropicUsageCardModel(), visible: true, localHistoryTokensText }
      : emptyAnthropicUsageCardModel()
  }

  const status = usage.fiveHourStatus ?? null
  const resetsAt = usage.fiveHourResetsAt ?? null
  const observedAt = usage.rateLimitObservedAt ?? null
  const hasLimitSignal = status !== null || resetsAt !== null

  const freshnessClass = hasLimitSignal
    ? classifyCodevalancheDesktopRateLimitFreshness({
        resetsAtUnixSeconds: resetsAt,
        observedAtMs: observedAt,
        nowMs: input.nowMs,
      })
    : "unknown"
  const freshness: AnthropicUsageCardFreshness = freshnessClass === "current"
    ? "live"
    : freshnessClass === "expired" ? "stale" : "unknown"

  const ageText = describeAge(observedAt, input.nowMs)
  const resetText = describeWindowReset(resetsAt, input.nowMs)

  const window = formatAnthropicUsageWindowLabel(usage.rateLimitType, null, translate)
  const windowLabel = window === "unknown"
    ? translate("settings.providers.usageLimit")
    : translate("settings.providers.windowLimit", { window })
  const limitText = hasLimitSignal
    ? freshness === "live"
      ? translate("settings.providers.windowStatus", { window: windowLabel, status: statusLabel(status, translate) })
      // A status we cannot date is not restated as if it described now.
      : isCodevalancheDesktopRateLimitStatus(status)
        ? translate("settings.providers.windowUnknownNowLastSeen", { window: windowLabel, status: statusLabel(status, translate) })
        : translate("settings.providers.windowUnknownNow", { window: windowLabel })
    : null

  const lastTurnText = describeLastTurn(usage)
  const windowRows = buildProviderRateLimitWindowRows({
    windows: usage.rateLimitWindows,
    nowMs: input.nowMs,
    observedAtMs: observedAt,
    omitPerModelWindows: true,
  })
  const limitNotice = freshness === "live" && status === "rejected" && usage.isUsingOverage !== true && limitText
    ? [limitText, resetText].filter((part): part is string => Boolean(part)).join(" · ")
    : null
  // When the named window already has a percentage row, that row says it better.
  const namedWindow = classifyProviderRateLimitWindow(usage.rateLimitType, null)
  const namedWindowHasPercent = (usage.rateLimitWindows ?? []).some((candidate) =>
    candidate && typeof candidate.usedPercent === "number" && Number.isFinite(candidate.usedPercent)
    && sameWindowKind(classifyProviderRateLimitWindow(candidate.windowName, candidate.windowMinutes ?? null), namedWindow))
  const warningNotice = freshness === "live" && status === "allowed_warning" && !namedWindowHasPercent && limitText
    ? [limitText, resetText].filter((part): part is string => Boolean(part)).join(" · ")
    : null
  return {
    visible: limitText !== null || lastTurnText !== null || usage.planTier != null
      || windowRows.length > 0 || localHistoryTokensText !== null,
    freshness,
    freshnessText: freshness === "live"
      ? translate("settings.providers.live")
      : freshness === "stale"
        ? ageText
          ? translate("settings.providers.staleLastSeen", { time: ageText })
          : translate("settings.providers.stale")
        : translate("settings.providers.ageUnknown"),
    ageText,
    limitText,
    limitTone: freshness === "live" ? statusTone(status) : "unknown",
    resetText,
    limitNotice,
    warningNotice,
    localHistoryTokensText,
    planTierText: nonEmpty(usage.planTier),
    lastTurnText,
    windowRows,
  }
}

/**
 * How often an OPEN panel must re-read the wall clock.
 *
 * The card computed its model once, from the moment the fetch landed, and
 * memoized on that moment. Every honesty rule above is a function of `nowMs`,
 * so freezing `nowMs` at fetch time froze the verdict with it: a panel opened
 * while a reading was current announced "live" for as long as it stayed open,
 * hours after the window had rolled over. That is the same fabricated
 * liveness the model exists to prevent, one layer up - the model was honest
 * and the caller was asking it about the past.
 *
 * Thirty seconds is short enough that no age label the model can render is
 * ever visibly wrong ("under a minute ago" is its finest grain) and long
 * enough to cost nothing.
 */
export const ANTHROPIC_USAGE_CARD_AGE_TICK_MS = 30_000

export type AnthropicUsageCardClockIo = {
  /** The wall clock. Read on every tick, never captured once. */
  now: () => number
  /** setInterval-shaped. Returns an opaque handle for `cancel`. */
  schedule: (fn: () => void, ms: number) => unknown
  cancel: (handle: unknown) => void
  /** Receives each observation moment, starting immediately on `start`. */
  onNow: (nowMs: number) => void
  /** Override for tests. Defaults to ANTHROPIC_USAGE_CARD_AGE_TICK_MS. */
  tickMs?: number
}

/**
 * The clock an open usage panel ages against.
 *
 * Extracted from the component so the re-ageing is a property a test can drive
 * rather than a `useEffect` nobody can execute. `start` publishes the current
 * moment at once - a panel must never render against a clock of zero - and
 * then republishes it on every tick until `stop`.
 */
export function createAnthropicUsageCardClock(io: AnthropicUsageCardClockIo): {
  start: () => void
  stop: () => void
} {
  const tickMs = typeof io.tickMs === "number" && Number.isFinite(io.tickMs) && io.tickMs > 0
    ? io.tickMs
    : ANTHROPIC_USAGE_CARD_AGE_TICK_MS
  let handle: unknown = null
  return {
    start() {
      if (handle !== null) return
      io.onNow(io.now())
      handle = io.schedule(() => io.onNow(io.now()), tickMs)
    },
    stop() {
      if (handle === null) return
      io.cancel(handle)
      handle = null
    },
  }
}

function sameWindowKind(left: ProviderRateLimitWindowKind, right: ProviderRateLimitWindowKind): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === "weeklyModel" && right.kind === "weeklyModel") return left.model === right.model
  if (left.kind === "named" && right.kind === "named") return left.name === right.name
  return true
}

function statusLabel(status: string | null, translate: typeof settingsT = settingsT): string {
  if (status === "allowed") return translate("settings.providers.withinLimit")
  if (status === "allowed_warning") return translate("settings.providers.approachingLimit")
  if (status === "rejected") return translate("settings.providers.rateLimited")
  return "unknown"
}

function statusTone(status: string | null): AnthropicUsageCardModel["limitTone"] {
  if (status === "allowed") return "ok"
  if (status === "allowed_warning") return "warning"
  if (status === "rejected") return "danger"
  return "unknown"
}

function describeLastTurn(usage: AnthropicUsageCardSnapshot): string | null {
  const inputTokens = usage.lastTurnInputTokens ?? null
  const outputTokens = usage.lastTurnOutputTokens ?? null
  const cacheRead = usage.lastTurnCacheReadInputTokens ?? null
  const cacheCreation = usage.lastTurnCacheCreationInputTokens ?? null
  if (inputTokens === null && outputTokens === null) return null
  const total = (inputTokens ?? 0) + (outputTokens ?? 0)
  // Cache is reported ALONGSIDE the fresh total, never folded into it. A turn
  // that read 200k cached tokens next to 500 fresh ones is a large turn, and
  // "Last turn 500 tokens" was the wrong number rather than a rounded one.
  // Creation and read stay separate because they are different prices.
  //
  // Only rendered when the provider actually reported a figure: null means
  // unreported, which this card must not show as 0 — everywhere else in this
  // store an absent reading is absent, not zero.
  const cacheParts: string[] = []
  if (cacheRead !== null) cacheParts.push(settingsT("settings.providers.cacheRead", { count: cacheRead }))
  if (cacheCreation !== null) cacheParts.push(settingsT("settings.providers.cacheWrite", { count: cacheCreation }))
  const cacheText = cacheParts.length > 0
    ? settingsT("settings.providers.cacheDetails", { details: cacheParts.join(", ") })
    : ""
  return settingsT("settings.providers.lastTurnTokens", { count: total, cache: cacheText })
}

/**
 * Deterministic, coarse age. A clock that runs backwards yields null rather
 * than a negative age dressed up as freshness.
 */
function describeAge(observedAtMs: number | null, nowMs: number): string | null {
  if (observedAtMs === null || !Number.isFinite(observedAtMs) || !Number.isFinite(nowMs)) return null
  const age = nowMs - observedAtMs
  if (age < 0) return null
  const minutes = Math.floor(age / 60_000)
  if (minutes < 1) return settingsT("time.relative.now")
  if (minutes < 60) return settingsT("time.relative.minutesAgo", { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return settingsT("time.relative.hoursAgo", { count: hours })
  return settingsT("time.relative.daysAgo", { count: Math.floor(hours / 24) })
}

function nonEmpty(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}
