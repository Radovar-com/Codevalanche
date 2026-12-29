/**
 * codevalancheSubscriptionRingsModel.ts
 *
 * What the subscription rings and their card say, computed where a test can run
 * it. One ring per connected subscription account:
 *
 *   - INNER ring  = the 5-hour window, OUTER ring = the weekly window. Claude
 *     draws both; Codex draws the weekly ring and adds the inner one when it
 *     also reports a 5-hour window.
 *   - A ring fills with the share REMAINING ("% left"), and its colour is the
 *     SEVERITY of that figure, not the identity of the window, read like a
 *     traffic light: green while at least half is left, amber under half, red
 *     under 20% left (owner, 14 Oct 2026, after comparing with a usage app that
 *     showed his weekly window amber at 31% left).
 *   - The card lists every window the provider reported (per-model weekly
 *     windows included), each with its pace against the clock.
 *
 * The honesty rules are the repo's, reused rather than restated:
 *
 *   - Window kinds, bounded percentages, observation stamps and the 15-minute
 *     freshness come from `anthropicUsageCardModel` (`classifyProviderRate-
 *     LimitWindow`, `readProviderRateLimitWindow`).
 *   - A missing percentage is an EMPTY ring and no figure, never a fill.
 *   - A reading that is too old, or whose window has already rolled over, does
 *     not describe the present: it is dimmed, carries "Updated 23 min ago", is
 *     not graded (a stale number does not get to be green or red) and gets no
 *     pace (an extrapolation of a past reading would be a second fabrication).
 *
 * Every word is a Studio locale key; durations are assembled per language, not
 * in code.
 */

import type { UsageClaudeExtra, UsageCodexCredits, UsageFields, UsageSavedResets } from "../../../lib/generated/contracts/workspace-routes/usage-limits.ts"
import {
  classifyProviderRateLimitWindow,
  PROVIDER_RATE_LIMIT_OBSERVATION_FRESH_MS,
  readProviderRateLimitWindow,
  type ProviderRateLimitWindowKind,
  type ProviderRateLimitWindowSnapshot,
} from "../settings/_components/anthropicUsageCardModel.ts"
import type { CodevalancheMessageValues, CodevalancheTranslator } from "../../../lib/localization/codevalancheLocaleMessages.ts"
import type { CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocaleKeys.ts"
import { isRecord } from "../../../lib/isRecord.ts"
import { formatCodevalancheStudioDateTime, translateCodevalancheStudio } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { AntigravityQuotaSnapshot } from "./codevalancheAntigravityQuota.ts"
import {
  CODEVALANCHE_SUBSCRIPTION_FIVE_HOUR_MINUTES,
  CODEVALANCHE_SUBSCRIPTION_WEEKLY_MINUTES,
  codevalancheSubscriptionPaceMarkPercent,
  computeCodevalancheSubscriptionPace,
  splitCodevalancheSubscriptionDuration,
} from "./codevalancheSubscriptionPace.ts"
import type {
  CodevalancheSubscriptionAccount,
  CodevalancheSubscriptionDriverId,
  CodevalancheSubscriptionProvider,
} from "./codevalancheSubscriptionAccounts.ts"

type Translate = (key: CodevalancheStudioLocaleKey, values?: CodevalancheMessageValues) => string

/** Under this share left the ring is amber; under the next one it is red. */
const CODEVALANCHE_SUBSCRIPTION_WARNING_LEFT_PERCENT = 50
const CODEVALANCHE_SUBSCRIPTION_DANGER_LEFT_PERCENT = 20

export type CodevalancheSubscriptionSeverity = "ok" | "warning" | "danger"

/** The share left and how serious it is. Null severity = not graded (unreported or stale). */
export function gradeCodevalancheSubscriptionLeftPercent(leftPercent: number): CodevalancheSubscriptionSeverity {
  if (leftPercent < CODEVALANCHE_SUBSCRIPTION_DANGER_LEFT_PERCENT) return "danger"
  if (leftPercent < CODEVALANCHE_SUBSCRIPTION_WARNING_LEFT_PERCENT) return "warning"
  return "ok"
}

type CodevalancheSubscriptionPaceView = {
  /** Where the pace tick sits on the remaining-share bar, 0-100. */
  readonly markPercent: number
  readonly standing: "reserve" | "deficit" | "onPace"
  /** "22% in reserve" / "23% in deficit" / "On pace". */
  readonly standingText: string
  /** "Lasts until reset" / "Runs out in 1d 17h" / "Limit reached"; null when unknowable. */
  readonly projectionText: string | null
  readonly projection: "lasts" | "runsOut" | "exhausted" | "unknown"
}

export type CodevalancheSubscriptionWindowView = {
  /** "fiveHour", "weekly", "model:opus" or "named:<name>". */
  readonly id: string
  /** Which ring this window is drawn on, if any. */
  readonly geometry: "inner" | "outer" | null
  /** "5h · inner", "Weekly · outer", a model's name, or the provider's own name. */
  readonly title: string
  /** 0-100 share remaining; null when the provider reported no percentage. */
  readonly leftPercent: number | null
  /** "36% left"; null with no percentage. */
  readonly leftText: string | null
  /** "Resets in 3h 51m"; null when the reset is unknown or already past. */
  readonly resetText: string | null
  readonly stale: boolean
  /** "Updated 23 min ago"; null while current or when the age cannot be dated. */
  readonly staleText: string | null
  /** Null when there is no percentage or the reading is stale. */
  readonly severity: CodevalancheSubscriptionSeverity | null
  /** Null when there is no pace to speak of (see the module note). */
  readonly pace: CodevalancheSubscriptionPaceView | null
}

export type CodevalancheSubscriptionRingTrack = {
  readonly leftPercent: number | null
  readonly severity: CodevalancheSubscriptionSeverity | null
  readonly stale: boolean
}

export type CodevalancheSubscriptionRingView = {
  readonly key: string
  readonly provider: CodevalancheSubscriptionProvider | "antigravity"
  readonly driverId: CodevalancheSubscriptionDriverId | null
  readonly agentId?: string
  readonly providerLabel: string
  /** Shown only when the provider has several accounts, so each ring can be told apart. */
  readonly accountLabel: string | null
  readonly planLabel: string | null
  /** The ring's accessible name. */
  readonly name: string
  /** Any ring window is a past reading. */
  readonly stale: boolean
  /** The 5-hour ring; null = not drawn (Codex without a 5-hour window). */
  readonly inner: CodevalancheSubscriptionRingTrack | null
  /** The main quota ring; always drawn. */
  readonly outer: CodevalancheSubscriptionRingTrack
  readonly outerWindowId?: string
  readonly rows: readonly CodevalancheSubscriptionWindowView[]
  readonly details?: readonly CodevalancheSubscriptionDetailView[]
}

type CodevalancheSubscriptionDetailView = {
  readonly id: string
  readonly label: string
  readonly value: string | null
  readonly notes?: readonly string[]
}

const ANTIGRAVITY_WINDOWS = [
  { id: "gemini-5h", label: "Gemini", hours: 5 },
  { id: "gemini-weekly", label: "Gemini", weekly: true },
  { id: "gemini-argon-wtu-weekly", label: "Gemini 4 Argon", weekly: true },
] as const

/** Model family names, as Antigravity's own quota screen names them. */
const ANTIGRAVITY_FAMILIES: Readonly<Record<string, string>> = {
  gemini: "Gemini", claude_gpt: "Claude & GPT", claude: "Claude", gpt: "GPT",
  gemini_argon: "Gemini Argon", gemini_carbon: "Gemini Carbon",
}

/**
 * A window the native reading filed (`five_hour_gemini`, `seven_day_claude_gpt`,
 * a bare family for older accounts): its family and length. A family with no
 * known name keeps Google's group name, spaced and capitalised.
 */
export function describeAntigravityUsageWindow(id: string): readonly ({ id: string; label: string; hours: number } | { id: string; label: string; weekly: true } | { id: string; label: string })[] {
  const match = /^(five_hour|seven_day)_(.+)$/u.exec(id)
  const family = match ? match[2] : id
  const label = ANTIGRAVITY_FAMILIES[family]
    ?? family.split("_").filter(Boolean).map(part => part[0].toUpperCase() + part.slice(1)).join(" ")
  if (!label) return []
  if (match?.[1] === "five_hour") return [{ id, label, hours: 5 }]
  if (match?.[1] === "seven_day") return [{ id, label, weekly: true }]
  return [{ id, label }]
}

/** Keep the provider's separate quota buckets and use the least remaining share for the glyph. */
export function buildAntigravitySubscriptionRing(
  snapshot: AntigravityQuotaSnapshot | null | undefined,
  nowMs: number,
  translator: CodevalancheTranslator,
): CodevalancheSubscriptionRingView | null {
  if (!snapshot) return null
  const observedMs = Date.parse(snapshot.observedAt)
  const ageMs = Math.max(0, nowMs - observedMs)
  const relativeTime = new Intl.RelativeTimeFormat(translator.formattingLocale, { style: "short" })
  // The demo's named buckets first, then every window the installed app read from Google (f94).
  const windows = [...ANTIGRAVITY_WINDOWS, ...snapshot.buckets
    .filter(bucket => !ANTIGRAVITY_WINDOWS.some(window => window.id === bucket.id))
    .flatMap(bucket => describeAntigravityUsageWindow(bucket.id))]
  const rows = windows.flatMap((window): CodevalancheSubscriptionWindowView[] => {
    const bucket = snapshot.buckets.find(item => item.id === window.id)
    if (!bucket) return []
    const leftPercent = bucket.remainingFraction === null ? null : bucket.remainingFraction * 100
    const stale = ageMs > PROVIDER_RATE_LIMIT_OBSERVATION_FRESH_MS || Boolean(bucket.resetAt && Date.parse(bucket.resetAt) <= nowMs)
    // An older account's per-model quota has no length: no cadence is invented.
    const duration = "hours" in window ? translator.t("studio.subscriptions.duration.hours", { hours: window.hours })
      : "weekly" in window ? translator.t("studio.conversationAdvisory.weekly") : null
    return [{
      id: bucket.id,
      geometry: null,
      title: duration ? `${window.label} · ${duration}` : window.label,
      leftPercent,
      leftText: leftPercent === null ? null : translator.t("studio.subscriptions.percentLeft", { percent: Math.round(leftPercent) }),
      resetText: bucket.resetAt ? translator.t("studio.conversationAdvisory.reset", {
        time: formatCodevalancheStudioDateTime(bucket.resetAt, translator),
      }) : null,
      stale,
      staleText: stale ? translator.t("studio.subscriptions.updatedAgo", {
        age: relativeTime.format(-Math.max(1, Math.floor(ageMs / 60_000)), "minute"),
      }) : null,
      severity: leftPercent === null || stale ? null : gradeCodevalancheSubscriptionLeftPercent(leftPercent),
      pace: null,
    }]
  })
  if (rows.length === 0) return null
  const ranked = rows.flatMap(row => row.leftPercent === null ? [] : [{ row, left: row.leftPercent }])
  ranked.sort((first, second) => Number(first.row.stale) - Number(second.row.stale) || first.left - second.left)
  const lowest = ranked[0]?.row
  const summary = lowest?.leftText ?? translator.t("studio.subscriptions.ring.noReading")
  return {
    key: "antigravity:main",
    provider: "antigravity",
    driverId: null,
    agentId: "dedicated:antigravity",
    providerLabel: "Antigravity",
    accountLabel: null,
    planLabel: snapshot.simulated ? translator.t("studio.subscriptions.simulated") : null,
    name: translator.t("studio.subscriptions.ring.name", { provider: "Antigravity", summary: lowest?.staleText
      ? translator.t("studio.subscriptions.ring.stale", { summary, updated: lowest.staleText }) : summary }),
    stale: lowest?.stale ?? rows.every(row => row.stale),
    inner: null,
    outer: { leftPercent: lowest?.leftPercent ?? null, severity: lowest?.severity ?? null, stale: lowest?.stale ?? false },
    outerWindowId: lowest?.id,
    rows,
  }
}

type WindowGroup =
  | { readonly id: "fiveHour"; readonly order: 0 }
  | { readonly id: "weekly"; readonly order: 1 }
  | { readonly id: string; readonly order: 2 | 3 }

function groupOf(kind: ProviderRateLimitWindowKind): WindowGroup {
  switch (kind.kind) {
    case "fiveHour": return { id: "fiveHour", order: 0 }
    case "weeklyAllModels":
    case "weekly": return { id: "weekly", order: 1 }
    case "weeklyModel": return { id: `model:${kind.model.toLowerCase()}`, order: 2 }
    case "named": return { id: `named:${kind.name.toLowerCase()}`, order: 3 }
  }
}

type Candidate = {
  readonly group: WindowGroup
  readonly kind: ProviderRateLimitWindowKind
  readonly window: ProviderRateLimitWindowSnapshot
  readonly index: number
  /** Bounded 0-100 consumed; null = unreported. */
  readonly percent: number | null
  readonly observedAt: number | null
  /** The repo's 15-minute freshness rule, judged against the window's own stamp or the account's. */
  readonly tooOld: boolean
  readonly hasReset: boolean
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function buildSubscriptionDetails(
  account: CodevalancheSubscriptionAccount,
  nowMs: number,
  t: Translate,
  formatNumber: (value: number | `${number}`) => string,
  duration: (minutes: number) => string,
): CodevalancheSubscriptionDetailView[] {
  const usage = account.supplementalUsage
  const fresh = (value: unknown) => finite(value) && value > 0 && value <= nowMs
    && nowMs - value <= PROVIDER_RATE_LIMIT_OBSERVATION_FRESH_MS
  const details: CodevalancheSubscriptionDetailView[] = []

  if (usage?.provider === "codex") {
    const credits: UsageFields<UsageCodexCredits> | null = isRecord(usage.credits) ? usage.credits : null
    if (credits && fresh(credits.observedAt ?? account.observedAtMs)) {
      const balance = typeof credits.balance === "string" && /^\d{1,32}(?:\.\d{1,32})?$/u.test(credits.balance)
        ? credits.balance as `${number}` : null
      const value = credits.unlimited === true ? t("studio.subscriptions.credits.unlimited")
        : balance !== null ? formatNumber(Math.floor(Number(balance)))
          : credits.hasCredits === true ? t("studio.subscriptions.extra.available")
            : credits.hasCredits === false ? t("studio.subscriptions.credits.none") : null
      if (value !== null) details.push({ id: "credits", label: t("studio.subscriptions.credits.balance"), value })
    }

    const saved: UsageFields<UsageSavedResets> | null = isRecord(usage.savedResets) ? usage.savedResets : null
    const resetReadingAt = saved?.observedAt
    // The server count describes its observation. An intervening expiry can change it.
    const expiredSinceReading = finite(resetReadingAt) && Array.isArray(saved?.expiresAt)
      && saved.expiresAt.some(at => finite(at) && at * 1_000 > resetReadingAt && at * 1_000 <= nowMs)
    if (saved && fresh(resetReadingAt) && !expiredSinceReading && finite(saved.availableCount)
      && Number.isSafeInteger(saved.availableCount) && saved.availableCount > 0) {
      details.push({ id: "savedResets", label: t("studio.subscriptions.credits.savedResets"), value: formatNumber(saved.availableCount) })
    }
  }

  if (usage?.provider === "claude") {
    const reading: UsageFields<UsageClaudeExtra> | null = isRecord(usage.extraUsage) ? usage.extraUsage : null
    const extra = reading && fresh(reading.observedAt) ? reading : null
    const reset = finite(usage.resetsAt) ? (usage.resetsAt * 1_000 - nowMs) / 60_000 : null
    const liveStatus = fresh(usage.statusObservedAt) && (reset === null || reset > 0)
    const value = liveStatus && usage.isUsingOverage === true ? t("studio.subscriptions.extra.inUse")
      : liveStatus && usage.status === "rejected" ? t("studio.subscriptions.pace.exhausted")
        : extra?.enabled === false ? t("studio.subscriptions.extra.off")
          : extra?.outOfCredits === true ? t("studio.subscriptions.credits.none")
          : liveStatus && (usage.status === "allowed" || usage.status === "allowed_warning") ? t("studio.subscriptions.extra.available")
            : extra?.enabled === true ? t("studio.subscriptions.extra.on") : null
    const notes: string[] = []
    if (extra?.enabled !== false && finite(extra?.utilization) && extra.utilization >= 0) {
      notes.push(t("studio.subscriptions.extra.percentUsed", { percent: formatNumber(extra.utilization) }))
    }
    if (extra && finite(extra.limitCredits) && extra.limitCredits >= 0) {
      notes.push(`${t("studio.subscriptions.extra.monthlyLimit")}: ${formatNumber(extra.limitCredits)}`)
    }
    if (liveStatus && reset !== null) notes.push(t("studio.subscriptions.resetsIn", { duration: duration(reset) }))
    if (value !== null || notes.length > 0) details.push({ id: "extraUsage", label: t("studio.subscriptions.extra.label"), value, notes })
  }

  return details
}

/** The store can hold two readings of one window (a stream stamp and a probe). One speaks for it. */
function betterCandidate(left: Candidate, right: Candidate): Candidate {
  if ((left.percent !== null) !== (right.percent !== null)) return left.percent !== null ? left : right
  const leftAt = left.observedAt ?? Number.NEGATIVE_INFINITY
  const rightAt = right.observedAt ?? Number.NEGATIVE_INFINITY
  if (leftAt !== rightAt) return leftAt > rightAt ? left : right
  if (left.hasReset !== right.hasReset) return left.hasReset ? left : right
  // "weekly for every model" is the whole-account figure; prefer it to a bare "weekly".
  const leftAllModels = left.kind.kind === "weeklyAllModels"
  const rightAllModels = right.kind.kind === "weeklyAllModels"
  if (leftAllModels !== rightAllModels) return leftAllModels ? left : right
  return left.index <= right.index ? left : right
}

function pickWindows(account: CodevalancheSubscriptionAccount, nowMs: number): Candidate[] {
  const best = new Map<string, Candidate>()
  account.windows.forEach((window, index) => {
    if (!window || typeof window !== "object") return
    const minutes = finite(window.windowMinutes) ? window.windowMinutes : null
    const kind = classifyProviderRateLimitWindow(window.windowName, minutes)
    const reading = readProviderRateLimitWindow(window, nowMs, account.observedAtMs)
    const candidate: Candidate = {
      group: groupOf(kind),
      kind,
      window,
      index,
      percent: reading.percent,
      observedAt: reading.observedAt,
      tooOld: reading.isStale,
      hasReset: finite(window.resetsAt),
    }
    const held = best.get(candidate.group.id)
    best.set(candidate.group.id, held ? betterCandidate(held, candidate) : candidate)
  })
  return [...best.values()].sort((a, b) => a.group.order - b.group.order || a.index - b.index)
}

/** Same one-line rule as the Settings plan label: a bare lowercase word gets its first letter raised. */
export function formatCodevalancheSubscriptionPlanLabel(planTier: string | null | undefined): string | null {
  const value = typeof planTier === "string" ? planTier.trim() : ""
  if (!value) return null
  return /^[a-z]+$/u.test(value) ? `${value.charAt(0).toUpperCase()}${value.slice(1)}` : value
}

function defaultFormattingLocale(): string {
  try {
    const locale = (globalThis as { navigator?: { language?: string } }).navigator?.language
    return typeof locale === "string" && locale ? locale : "en-US"
  } catch {
    return "en-US"
  }
}

export type CodevalancheSubscriptionRingsInput = {
  readonly accounts: readonly CodevalancheSubscriptionAccount[]
  readonly nowMs: number
  readonly translate?: Translate
  /** The `Intl` locale for the relative age ("23 min. ago"). */
  readonly formattingLocale?: string
}

export function buildCodevalancheSubscriptionRings(
  input: CodevalancheSubscriptionRingsInput,
): CodevalancheSubscriptionRingView[] {
  const t: Translate = input.translate ?? translateCodevalancheStudio
  const locale = input.formattingLocale ?? defaultFormattingLocale()
  const { nowMs } = input
  const siblings = new Map<CodevalancheSubscriptionProvider, number>()
  for (const account of input.accounts) siblings.set(account.provider, (siblings.get(account.provider) ?? 0) + 1)

  const duration = (minutes: number): string => {
    const parts = splitCodevalancheSubscriptionDuration(minutes)
    switch (parts.kind) {
      case "days": return t("studio.subscriptions.duration.days", { days: parts.days })
      case "daysHours": return t("studio.subscriptions.duration.daysHours", { days: parts.days, hours: parts.hours })
      case "hours": return t("studio.subscriptions.duration.hours", { hours: parts.hours })
      case "hoursMinutes": return t("studio.subscriptions.duration.hoursMinutes", { hours: parts.hours, minutes: parts.minutes })
      case "minutes": return t("studio.subscriptions.duration.minutes", { minutes: parts.minutes })
    }
  }

  const age = (ms: number): string => {
    const minutes = Math.max(1, Math.round(ms / 60_000))
    try {
      const format = new Intl.RelativeTimeFormat(locale, { numeric: "always", style: "short" })
      if (minutes < 60) return format.format(-minutes, "minute")
      if (minutes < 24 * 60) return format.format(-Math.floor(minutes / 60), "hour")
      return format.format(-Math.floor(minutes / (24 * 60)), "day")
    } catch {
      // A locale ICU cannot build still gets a true, if plainer, age.
      return duration(minutes)
    }
  }

  const formatNumber = (value: number | `${number}`): string => {
    const maximumFractionDigits = typeof value === "string" ? 32 : 2
    try { return new Intl.NumberFormat(locale, { maximumFractionDigits }).format(value) }
    catch { return String(value) }
  }

  const buildRow = (candidate: Candidate): CodevalancheSubscriptionWindowView => {
    const { window, kind, group } = candidate
    const minutes = finite(window.windowMinutes) ? window.windowMinutes : null
    const resetsAt = finite(window.resetsAt) ? window.resetsAt : null
    const minutesUntilReset = resetsAt === null ? null : (resetsAt * 1_000 - nowMs) / 60_000
    const resetKnown = minutesUntilReset !== null && minutesUntilReset > 0
    const observedAt = candidate.observedAt
    const percent = candidate.percent
    // A window whose reset is behind us has rolled over: the figure belongs to the last one.
    const rolledOver = percent !== null && resetsAt !== null && !resetKnown
    const stale = percent !== null && (candidate.tooOld || rolledOver)
    const leftPercent = percent === null ? null : Math.max(0, Math.min(100, 100 - percent))

    const defaultMinutes = group.id === "fiveHour"
      ? CODEVALANCHE_SUBSCRIPTION_FIVE_HOUR_MINUTES
      : group.id === "weekly" || group.id.startsWith("model:") ? CODEVALANCHE_SUBSCRIPTION_WEEKLY_MINUTES : null
    const pace = percent === null || stale ? null : computeCodevalancheSubscriptionPace({
      usedPercent: percent,
      resetsAtUnixSeconds: resetsAt,
      windowMinutes: minutes ?? defaultMinutes,
      nowMs,
    })
    const severity = leftPercent === null || stale ? null : gradeCodevalancheSubscriptionLeftPercent(leftPercent)

    return {
      id: group.id,
      geometry: group.id === "fiveHour" ? "inner" : group.id === "weekly" ? "outer" : null,
      title: titleOf(kind, t),
      leftPercent,
      leftText: leftPercent === null ? null : t("studio.subscriptions.percentLeft", { percent: Math.round(leftPercent) }),
      resetText: resetKnown ? t("studio.subscriptions.resetsIn", { duration: duration(minutesUntilReset) }) : null,
      stale,
      staleText: stale && observedAt !== null && nowMs >= observedAt
        ? t("studio.subscriptions.updatedAgo", { age: age(nowMs - observedAt) })
        : null,
      severity,
      pace: pace === null ? null : {
        markPercent: codevalancheSubscriptionPaceMarkPercent(pace),
        standing: pace.standing,
        standingText: pace.standing === "reserve"
          ? t("studio.subscriptions.pace.reserve", { percent: Math.abs(pace.reserveRoundedPercent) })
          : pace.standing === "deficit"
            ? t("studio.subscriptions.pace.deficit", { percent: Math.abs(pace.reserveRoundedPercent) })
            : t("studio.subscriptions.pace.onPace"),
        projectionText: pace.projection.kind === "lasts" ? t("studio.subscriptions.pace.lasts")
          : pace.projection.kind === "runsOut" ? t("studio.subscriptions.pace.runsOut", { duration: duration(pace.projection.minutes) })
          : pace.projection.kind === "exhausted" ? t("studio.subscriptions.pace.exhausted")
          : null,
        projection: pace.projection.kind,
      },
    }
  }

  return input.accounts.map((account): CodevalancheSubscriptionRingView => {
    const rows = pickWindows(account, nowMs)
      .map(buildRow)
      // A window with neither a figure nor a reset has nothing to say.
      .filter((row) => row.leftPercent !== null || row.resetText !== null)
    const inner = rows.find((row) => row.geometry === "inner") ?? null
    const outer = rows.find((row) => row.geometry === "outer") ?? null
    const reportsFiveHour = account.windows.some((window) =>
      window && typeof window === "object"
      && classifyProviderRateLimitWindow(window.windowName, finite(window.windowMinutes) ? window.windowMinutes : null).kind === "fiveHour")
    const track = (row: CodevalancheSubscriptionWindowView | null): CodevalancheSubscriptionRingTrack => ({
      leftPercent: row?.leftPercent ?? null,
      severity: row?.severity ?? null,
      stale: row?.stale ?? false,
    })
    // Claude always shows both tracks; Codex adds the inner one only when it reports a 5-hour window.
    const drawsInner = account.provider === "claude" || reportsFiveHour

    const providerLabel = t(account.provider === "claude" ? "studio.subscriptions.provider.claude" : "studio.subscriptions.provider.codex")
    const several = (siblings.get(account.provider) ?? 0) > 1
    const accountLabel = !several ? null : account.alias ?? t("studio.subscriptions.account.main")

    const parts: string[] = []
    if (inner?.leftPercent != null) parts.push(t("studio.subscriptions.ring.fiveHour", { percent: Math.round(inner.leftPercent) }))
    if (outer?.leftPercent != null) parts.push(t("studio.subscriptions.ring.weekly", { percent: Math.round(outer.leftPercent) }))
    let summary = parts.length === 2
      ? t("studio.subscriptions.ring.pair", { first: parts[0]!, second: parts[1]! })
      : parts[0] ?? t("studio.subscriptions.ring.noReading")
    const staleRows = [inner, outer].filter((row): row is CodevalancheSubscriptionWindowView => row !== null && row.stale && row.staleText !== null)
    if (staleRows.length > 0) summary = t("studio.subscriptions.ring.stale", { summary, updated: staleRows[0]!.staleText! })

    return {
      key: account.key,
      provider: account.provider,
      driverId: account.driverId,
      providerLabel,
      accountLabel,
      planLabel: formatCodevalancheSubscriptionPlanLabel(account.planTier),
      name: accountLabel
        ? t("studio.subscriptions.ring.nameWithAccount", { provider: providerLabel, account: accountLabel, summary })
        : t("studio.subscriptions.ring.name", { provider: providerLabel, summary }),
      stale: rows.some((row) => (row.geometry !== null) && row.stale),
      inner: drawsInner ? track(inner) : null,
      outer: track(outer),
      rows,
      details: buildSubscriptionDetails(account, nowMs, t, formatNumber, duration),
    }
  })
}

const SLOT_WORDS: ReadonlySet<string> = new Set(["primary", "secondary"])

function titleOf(kind: ProviderRateLimitWindowKind, t: Translate): string {
  switch (kind.kind) {
    case "fiveHour": return t("studio.subscriptions.window.fiveHourInner")
    case "weeklyAllModels":
    case "weekly": return t("studio.subscriptions.window.weeklyOuter")
    case "weeklyModel": return kind.model
    // A name the provider chose stays the provider's; only its absence is ours to word.
    // Codex's bare slot words ("primary"/"secondary") are not names, they are where the window sat.
    case "named": return kind.name === "unknown" || SLOT_WORDS.has(kind.name.toLowerCase())
      ? t("studio.subscriptions.window.other")
      : kind.name
  }
}
