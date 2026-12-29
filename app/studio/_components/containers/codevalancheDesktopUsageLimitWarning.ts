/**
 * codevalancheDesktopUsageLimitWarning.ts
 *
 * The persistent composer banner behind the CLI providers' own "approaching
 * your usage limit" warnings — the standing sibling of the one-shot toast in
 * codevalancheDesktopRateLimitNotice.ts. The toast announces the EDGE (the moment a
 * window starts being approached); this module derives the STATE (the window
 * is still being approached now), so the composer can keep a quiet, dismissible
 * card above itself for as long as that state demonstrably describes the
 * present.
 *
 * Same honesty rules as every other rate-limit surface, all inherited from
 * codevalancheDesktopRateLimitFreshness.ts rather than re-decided here:
 *
 *   - Only a signal classified "current" may render. A stale warning is a
 *     wrong statement about now; silence is merely a missing one.
 *   - Only the provider's own reported status raises the banner. Nothing here
 *     invents a threshold from token counts or percentages the provider did
 *     not phrase as a warning.
 *   - The banner describes the SELECTED model's provider only. A warning on a
 *     provider the composer is not pointed at is the usage panel's business,
 *     not the composer's.
 *
 * Dismissal is scoped to the limit window the warning describes (provider +
 * window name + reset moment), so dismissing today's weekly warning cannot
 * swallow next week's. Stored dismissals are re-classified against the present
 * on every read with the same freshness rule as the signal itself: a dismissal
 * of a window that no longer describes now is dropped, never trusted merely
 * because it was written once.
 */

import type { UsageAnswer, UsageFields, UsagePart, UsageRow, UsageWindow } from "../../../../lib/generated/contracts/workspace-routes/usage-limits.ts"
import { classifyCodevalancheModelSelection } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { CodevalancheUsageDefaultSourceBindingSchema } from "../../../../lib/ai/codevalancheUsageSourceBinding.ts"
import { isCodevalancheConnectionInstanceId } from "../../../../lib/ai/codevalancheConnectionIdentity.ts"
import { readCodevalancheProviderConnectionForDriver, type CodevalancheProviderConnectionEntry } from "../../../../lib/ai/codevalancheProviderConnectionRead.ts"
import { projectCodevalancheProviderConnectionUsage } from "../../settings/_components/providerConnectionUsageProjection.ts"
import type { AiConnectionsSubscriptionUsageTarget } from "../../settings/_components/aiConnectionsSubscriptionUsageProjection.ts"
import { readRenamedWebStorageValue } from "../../../../lib/ui/codevalancheRenamedWebStorage.ts"
import type { CodevalancheTranslator } from "../../../../lib/localization/codevalancheLocaleMessages.ts"
import { readCodevalancheLimitErrorTranslator } from "./codevalancheDesktopLimitErrorPresentation.ts"
import {
  listCodevalancheDesktopAiProviders,
  resolveCodevalancheDesktopAiProviderBillingMode,
} from "../../../../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import {
  classifyCodevalancheDesktopRateLimitFreshness,
  isCodevalancheDesktopRejectionSupersededByWindows,
  describeCodevalancheDesktopRateLimitReset,
  formatCodevalancheDesktopRateLimitWindow,
  // Lot E — E4 (F12).
  resolveCodevalancheDesktopRateLimitWindowName,
  CODEVALANCHE_DESKTOP_RATE_LIMIT_NOTICE_STATUSES,
} from "../../../../lib/desktop/limits/codevalancheDesktopRateLimitFreshness.ts"
import {
  parseCodevalancheDesktopRateLimitSignalEntry,
  type CodevalancheDesktopRateLimitSignal,
} from "./codevalancheDesktopRateLimitNotice.ts"

type CodevalancheStudioUsageLimitWarningSeverity = "approaching" | "reached"

export type CodevalancheStudioUsageLimitWarningView = Readonly<{
  providerId: string
  providerLabel: string
  severity: CodevalancheStudioUsageLimitWarningSeverity
  /** Complete headline, e.g. "Approaching the Claude Code weekly usage limit". */
  title: string
  /** Honest reset phrase from the freshness module, or null when unreported. */
  resetText: string | null
  /**
   * One consequence sentence for the "reached" state — what happens if the
   * user keeps going — or null. Echoes the quota checkpoint's own promise
   * ("Codevalanche will resume this same run"), so the banner states exactly what
   * the run machinery delivers.
   */
  detail: string | null
  /** The provider's own usage page, or null when Codevalanche knows none. */
  usagePageUrl: string | null
  /** Identity of the limit window this warning describes; dismissal is scoped to it. */
  windowKey: string
}>

/**
 * Where each subscription provider lets the user inspect their own usage.
 * Keyed by catalog id and total over the catalog's subscription set — the
 * completeness test fails when a new subscription provider appears without an
 * explicit decision here. `null` is a decision: "Codevalanche knows no stable usage
 * page for this provider", and the banner simply renders without a link.
 */
export const CODEVALANCHE_STUDIO_PROVIDER_USAGE_PAGES: Readonly<Record<string, string | null>> = Object.freeze({
  "anthropic-cli": "https://claude.ai/settings/usage",
  codex: "https://chatgpt.com/codex/settings/usage",
  "zai-plan": null,
})

export function listCodevalancheStudioUsageLimitSubscriptionProviderIds(): string[] {
  return listCodevalancheDesktopAiProviders()
    .filter((provider) => resolveCodevalancheDesktopAiProviderBillingMode(provider.id) === "subscription")
    .map((provider) => provider.id)
}

/**
 * Identity of the limit window a signal describes. Serialised, not joined with
 * a separator: rateLimitType is provider-supplied text, so any separator it
 * happens to contain would collide two windows onto one key. Same construction
 * as the notice tracker's key, for the same reason.
 */
export function buildCodevalancheStudioUsageLimitWindowKey(input: {
  providerId: string
  rateLimitType: string | null
  resetsAtUnixSeconds: number | null
}): string {
  return JSON.stringify([input.providerId, input.rateLimitType, input.resetsAtUnixSeconds])
}

/**
 * The headline, written to a width budget.
 *
 * Codevalanche's phone companion mirrors this card on a ~375px screen, where a
 * headline runs to roughly forty characters a line. Every word here has to
 * earn its place, so "usage limit" is just "limit" once the card's own icon
 * and colour have already said what kind of limit it is — the word survives
 * only when there is no window name to carry the meaning. What does NOT get
 * dropped is the provider and the window: with two subscriptions running,
 * which one stopped and which clock it is on is the whole message.
 *
 * The budget is pinned in `tests/codevalanche-studio-usage-limit-banner.test.mts`
 * against the longest provider label in the catalog, so a new provider with a
 * long name fails a test instead of quietly overflowing a phone.
 */
function buildUsageLimitWarningTitle(
  severity: CodevalancheStudioUsageLimitWarningSeverity,
  providerLabel: string,
  rateLimitType: string | null,
  windowMinutes: number | null,
  t: CodevalancheTranslator["t"],
): string {
  // Lot E — E4 (F12): the window by its length, never the slot word Codex files
  // it under ("OpenAI Codex primary limit reached", report D35). The window key
  // below keeps the provider's own words, so a dismissal stays a dismissal.
  const window = formatCodevalancheDesktopRateLimitWindow(
    resolveCodevalancheDesktopRateLimitWindowName({ windowName: rateLimitType, windowMinutes }),
  )
  // One whole sentence per known window: a window name glued into a sentence
  // does not agree with it in most languages.
  const reached = severity === "reached"
  const values = { provider: providerLabel }
  if (window === "unknown") return t(reached ? "studio.limits.bannerReached" : "studio.limits.bannerApproaching", values)
  if (window === "5-hour") return t(reached ? "studio.limits.bannerReachedFiveHour" : "studio.limits.bannerApproachingFiveHour", values)
  if (window === "weekly") return t(reached ? "studio.limits.bannerReachedWeekly" : "studio.limits.bannerApproachingWeekly", values)
  return t(reached ? "studio.limits.bannerReachedNamed" : "studio.limits.bannerApproachingNamed", { ...values, window })
}

/**
 * What happens if the user keeps going while the limit is reached. This is a
 * PROMISE the run machinery already keeps: the subscription-quota checkpoint
 * pauses the run and resumes the SAME run when the window resets (see
 * `workspaceSubscriptionQuotaCheckpoint*` and the lifecycle's pause copy
 * "Codevalanche will resume this same run"). The banner may only state it because
 * the machinery delivers it.
 */
const CODEVALANCHE_STUDIO_USAGE_LIMIT_REACHED_DETAIL = "studio.limits.bannerRunsResume"

/**
 * The providers whose runs the subscription-quota checkpoint actually pauses.
 * Measured on 0.2.6483, 2026-09-04: the banner promised "Runs pause and resume
 * automatically" over a Codex run that ended "The run failed: You've hit your
 * usage limit" five seconds later. The promise may only be stated where the
 * machinery keeps it. Lot E (E4, F2): the Codex provider now throws the same
 * quota pause as the Claude CLI provider (`throwCodevalancheDesktopCodexCliUsageLimitPause`),
 * so Codex keeps it too.
 */
const CODEVALANCHE_STUDIO_USAGE_LIMIT_PAUSING_PROVIDER_IDS: ReadonlySet<string> = new Set(["anthropic-cli", "codex"])
const CODEVALANCHE_STUDIO_USAGE_LIMIT_REACHED_NO_PAUSE_DETAIL = "studio.limits.bannerRunsFail"

/** `92`, `92.5` — never a rounded-up 100 on a window that is not exhausted. */
function formatUsedPercent(value: number): string {
  return Number.isInteger(value) ? `${value}` : value.toFixed(1)
}

/**
 * The supporting line under the headline. Two jobs, one line, never both.
 *
 * REACHED states the consequence, because "you are out" raises the question
 * "so what happens to my work?" and the answer is reassuring: the quota
 * checkpoint pauses the run and resumes that same run at the reset. Three
 * words carry it.
 *
 * APPROACHING FROM A PERCENTAGE states the percentage. Codevalanche decided WHEN to
 * warn here (the 90% threshold is ours, recorded); showing the number the
 * decision rests on is what keeps that from reading as a verdict the provider
 * issued. The headline already names the window, so the number needs no
 * sentence around it.
 *
 * A warning that came from the provider's own status word gets no second line
 * at all — the provider said it, there is nothing to substantiate.
 */
function buildUsageLimitWarningDetail(
  signal: CodevalancheStudioProviderLimitSignal,
  providerId: string,
  t: CodevalancheTranslator["t"],
): string | null {
  if (signal.severity === "reached") {
    return t(CODEVALANCHE_STUDIO_USAGE_LIMIT_PAUSING_PROVIDER_IDS.has(providerId)
      ? CODEVALANCHE_STUDIO_USAGE_LIMIT_REACHED_DETAIL
      : CODEVALANCHE_STUDIO_USAGE_LIMIT_REACHED_NO_PAUSE_DETAIL)
  }
  if (signal.usedPercent === null) return null
  return t("studio.subscriptions.extra.percentUsed", { percent: formatUsedPercent(signal.usedPercent) })
}

/**
 * The share of a rolling window at which Codevalanche warns, for providers that
 * publish percentages instead of a status vocabulary (Codex).
 *
 * RECORDED OWNER DECISION, 2026-08-12 —
 * `docs/decisions/2026-08-12-owner-decision-codex-approaching-threshold.md`.
 * This is the threshold the official Codex CLI itself warns at, observed by the
 * owner in `codex.exe`; it is not on the wire (the CLI keeps it as a numeric
 * constant in its binary, so no payload and no string table carries it), which
 * is exactly why it is written down rather than read at runtime.
 *
 * One owner in code, on purpose: a second provider adopting this number is a
 * new decision, not an inheritance.
 */
export const CODEVALANCHE_STUDIO_USAGE_LIMIT_WINDOW_APPROACHING_PERCENT = 90

/** One provider-reported limit signal, whichever seam reported it. */
type CodevalancheStudioProviderLimitSignal = {
  severity: CodevalancheStudioUsageLimitWarningSeverity
  rateLimitType: string | null
  resetsAtUnixSeconds: number | null
  /**
   * The provider's own consumed percentage, when this signal came from a
   * window rather than a status word. Carried so the warning can state the
   * measurement it was raised from instead of asserting a verdict the
   * provider never gave.
   */
  usedPercent: number | null
  /** Lot E — E4 (F12): the window's length, when a window reported one; it names the window. */
  windowMinutes?: number | null
}

/**
 * The explicit status vocabulary (Claude CLI's `rate_limit_event`), freshness
 * gated. `allowed` and anything stale produce nothing.
 */
function readStatusLimitSignal(
  signal: CodevalancheDesktopRateLimitSignal,
  nowMs: number,
): CodevalancheStudioProviderLimitSignal | null {
  if (signal.status === null || !CODEVALANCHE_DESKTOP_RATE_LIMIT_NOTICE_STATUSES.includes(signal.status)) return null
  const freshness = classifyCodevalancheDesktopRateLimitFreshness({
    resetsAtUnixSeconds: signal.resetsAtUnixSeconds,
    observedAtMs: signal.observedAtMs,
    nowMs,
  })
  if (freshness !== "current") return null
  return {
    severity: signal.status === "rejected" ? "reached" : "approaching",
    rateLimitType: signal.rateLimitType,
    resetsAtUnixSeconds: signal.resetsAtUnixSeconds,
    usedPercent: null,
  }
}

/**
 * The limit signal carried by the rolling windows some providers (Codex)
 * report INSTEAD of a status vocabulary.
 *
 * Two thresholds, with different provenance, and the difference matters:
 *
 *   - EXHAUSTED (`>= 100`) is not invented here. It is exactly the arithmetic
 *     the product's own Codex quota thrower uses to declare a turn out of
 *     quota (`codevalancheDesktopCodexCliQuota.ts`,
 *     `containsExhaustedQuotaValue`).
 *   - APPROACHING (`>= 90`) is a RECORDED OWNER DECISION — the threshold the
 *     official Codex CLI warns at, written down in
 *     `docs/decisions/2026-08-12-owner-decision-codex-approaching-threshold.md`
 *     because the wire does not carry it. The resulting warning always states
 *     the percentage it was raised from, so the user reads a measurement the
 *     provider made rather than a verdict it never gave.
 *
 * Which window BINDS depends on what is being said, because the honest answer
 * to "when does this stop mattering?" differs:
 *
 *   - Exhausted: the LATEST reset. Requests pass again only when every window
 *     has headroom, so an earlier reset would promise a return that will not
 *     happen.
 *   - Approaching: the window CLOSEST to exhaustion. That is the one that will
 *     stop the user first, and it is the one worth naming.
 *
 * Exhaustion always outranks approaching, whatever the resets say.
 */
function readWindowLimitSignal(
  entry: unknown,
  nowMs: number,
): CodevalancheStudioProviderLimitSignal | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null
  const rawWindows = (entry as UsageFields<UsageRow>).rateLimitWindows
  if (!Array.isArray(rawWindows)) return null
  let exhausted: CodevalancheStudioProviderLimitSignal | null = null
  let approaching: CodevalancheStudioProviderLimitSignal | null = null
  for (const raw of rawWindows) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
    const window = raw as UsageFields<UsageWindow>
    const usedPercent = typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent)
      ? window.usedPercent
      : null
    if (usedPercent === null || usedPercent < CODEVALANCHE_STUDIO_USAGE_LIMIT_WINDOW_APPROACHING_PERCENT) continue
    const resetsAt = typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt)
      ? window.resetsAt
      : null
    const observedAt = typeof window.observedAt === "number" && Number.isFinite(window.observedAt)
      ? window.observedAt
      : null
    const freshness = classifyCodevalancheDesktopRateLimitFreshness({
      resetsAtUnixSeconds: resetsAt,
      observedAtMs: observedAt,
      nowMs,
    })
    if (freshness !== "current") continue
    const windowName = typeof window.windowName === "string" && window.windowName.trim()
      ? window.windowName.trim()
      : null
    const candidate: CodevalancheStudioProviderLimitSignal = {
      severity: usedPercent >= 100 ? "reached" : "approaching",
      rateLimitType: windowName,
      resetsAtUnixSeconds: resetsAt,
      usedPercent,
      // Lot E — E4 (F12).
      windowMinutes: typeof window.windowMinutes === "number" && Number.isFinite(window.windowMinutes)
        ? window.windowMinutes
        : null,
    }
    if (candidate.severity === "reached") {
      // Latest reset binds: that is when the user is actually unblocked.
      if (
        !exhausted
        || (candidate.resetsAtUnixSeconds ?? Number.NEGATIVE_INFINITY)
          > (exhausted.resetsAtUnixSeconds ?? Number.NEGATIVE_INFINITY)
      ) {
        exhausted = candidate
      }
      continue
    }
    // Closest to exhaustion binds: that is what will stop the user first.
    if (!approaching || (candidate.usedPercent ?? 0) > (approaching.usedPercent ?? 0)) {
      approaching = candidate
    }
  }
  return exhausted ?? approaching
}

/**
 * One provider's standing limit signal, strongest claim first: an explicit
 * rejection outranks an exhausted window (it carries the provider's own
 * window naming), and either "reached" outranks "approaching".
 */
function resolveProviderUsageLimitSignal(
  providerId: string,
  entry: unknown,
  nowMs: number,
): { signal: CodevalancheStudioProviderLimitSignal; providerLabel: string } | null {
  const parsed = parseCodevalancheDesktopRateLimitSignalEntry(providerId, entry)
  if (!parsed) return null
  const statusSignal = providerId === "codex" && isCodevalancheDesktopRejectionSupersededByWindows(entry)
    ? null : readStatusLimitSignal(parsed, nowMs)
  const windowSignal = readWindowLimitSignal(entry, nowMs)
  if (statusSignal?.severity === "reached") {
    // An UNNAMED rejection (the quota seams record classification codes as
    // "window unreported") plus a named window is one fact told twice —
    // prefer the telling that can name the window and its reset, but only
    // when that window agrees the provider is blocked. A 92% window would
    // downgrade a real rejection into a warning.
    if (statusSignal.rateLimitType === null && windowSignal?.severity === "reached") {
      return { signal: windowSignal, providerLabel: parsed.providerLabel }
    }
    return { signal: statusSignal, providerLabel: parsed.providerLabel }
  }
  // Below an explicit rejection, the stronger claim wins, and a window-derived
  // claim beats a status-derived one of equal severity because it can name the
  // window and carry the measurement.
  if (windowSignal) return { signal: windowSignal, providerLabel: parsed.providerLabel }
  return statusSignal ? { signal: statusSignal, providerLabel: parsed.providerLabel } : null
}

export type UsageLimitSelection = {
  selectedConnectionId?: string | null
  catalog?: readonly CodevalancheProviderConnectionEntry[] | null
  targets?: readonly AiConnectionsSubscriptionUsageTarget[]
}

export type UsageLimitSnapshot = UsagePart<UsageAnswer, {
  providers: Record<string, unknown> | null | undefined
  connections?: Record<string, Record<string, unknown> | undefined>
  defaultSourceBindings?: Record<string, unknown>
}>

// The provider row belongs to the machine login. A profile can only use
// its own reading. Configured ids are aliases supplied by the inventory.
function usageRows(input: UsageLimitSnapshot & UsageLimitSelection, driver: string) {
  const rows = new Map<string, unknown>()
  const { provider, connections } = projectCodevalancheProviderConnectionUsage<unknown>({
    providers: input.providers ?? undefined, connections: input.connections,
  }, driver)
  for (const [id, row] of Object.entries(connections)) {
    if (!row || typeof row !== "object") continue
    const data = row as UsageFields<UsageRow>
    if ((data.connectionId == null || data.connectionId === id) && (data.providerId == null || data.providerId === driver)) rows.set(id, row)
  }
  const raw = input.defaultSourceBindings?.[driver]
  const parsed = CodevalancheUsageDefaultSourceBindingSchema.safeParse(raw)
  const binding = parsed.success ? parsed.data : null
  const primary = provider && typeof provider === "object" ? provider as UsageFields<UsageRow> : null
  const catalogId = readCodevalancheProviderConnectionForDriver(input.catalog ?? [], driver)?.connectionId
  const primaryId = binding?.legacyConnectionId ?? (typeof primary?.connectionId === "string" ? primary.connectionId : catalogId)
  if (primary && (primary.providerId == null || primary.providerId === driver)
    && (raw == null || binding?.storedUsageBound && primary.connectionId == null)) {
    rows.set("", primary)
    if (primaryId && !rows.has(primaryId) && !Object.hasOwn(connections, primaryId)) rows.set(primaryId, primary)
  }
  for (const target of input.targets ?? []) {
    if (target.providerId !== driver) continue
    const id = target.legacyConnectionId
    if (target.managed) {
      if (Object.hasOwn(connections, id) && rows.has(id)) rows.set(target.configuredConnectionId, rows.get(id))
    } else if (binding?.storedUsageBound && binding.configuredConnectionId === target.configuredConnectionId
      && binding.legacyConnectionId === id && (target.authenticationGeneration === null || target.authenticationGeneration === binding.authenticationGeneration)
      && rows.has("")) rows.set(target.configuredConnectionId, primary)
  }
  return rows
}

function usageConnection(driver: string, id?: string | null): string {
  return driver === "codex" || driver === "anthropic-cli" ? id ?? "" : ""
}

export function usageDismissalScope(driver: string, connection?: string | null): string {
  const id = usageConnection(driver, connection)
  return id && (/^[a-f0-9]{32}$/u.test(id) || isCodevalancheConnectionInstanceId(id)) ? driver + "@" + id : driver
}

/**
 * Pure decision: given the selected model, the usage-route snapshot and the
 * still-current dismissals, is there a warning the composer must stand behind?
 *
 * Every gate fails closed: an unqualified selection, a non-subscription
 * provider, an unparseable store entry, a non-notice signal, a stale signal or
 * a dismissed window all produce null — never a partially-derived banner.
 */
export function deriveCodevalancheStudioUsageLimitWarning(input: UsageLimitSnapshot & UsageLimitSelection & {
  selectedModelId: string
  dismissedWindowKeys: readonly string[]
  nowMs: number
  /** Renderer presentation only; freshness and window identity stay canonical. */
  formatReset?: (resetsAtUnixSeconds: number | null, nowMs: number) => string | null
  /** The reader's language; the app's current one when left out. */
  translator?: Pick<CodevalancheTranslator, "t">
}): CodevalancheStudioUsageLimitWarningView | null {
  const selection = classifyCodevalancheModelSelection(input.selectedModelId)
  if (selection.kind !== "qualified") return null
  if (resolveCodevalancheDesktopAiProviderBillingMode(selection.driverId) !== "subscription") return null
  const entry = usageRows(input, selection.driverId).get(usageConnection(selection.driverId, input.selectedConnectionId))
  const resolved = resolveProviderUsageLimitSignal(selection.driverId, entry, input.nowMs)
  if (!resolved) return null
  const { signal, providerLabel } = resolved
  const { t } = input.translator ?? readCodevalancheLimitErrorTranslator()
  const windowKey = buildCodevalancheStudioUsageLimitWindowKey({
    providerId: usageDismissalScope(selection.driverId, input.selectedConnectionId),
    rateLimitType: signal.rateLimitType,
    resetsAtUnixSeconds: signal.resetsAtUnixSeconds,
  })
  if (input.dismissedWindowKeys.includes(windowKey)) return null
  const reset = describeCodevalancheDesktopRateLimitReset({
    resetsAtUnixSeconds: signal.resetsAtUnixSeconds,
    nowMs: input.nowMs,
  })
  return Object.freeze({
    providerId: selection.driverId,
    providerLabel,
    severity: signal.severity,
    title: buildUsageLimitWarningTitle(signal.severity, providerLabel, signal.rateLimitType, signal.windowMinutes ?? null, t),
    // A "current" signal can only carry an upcoming or unknown reset; "passed"
    // is unreachable here, but the guard stays so a freshness regression
    // upstream cannot push a past moment into user copy.
    //
    // The SHORT form: this card sits on one line beside a dismiss control, and
    // the phone companion mirrors it on a 375px screen. Surfaces that may be
    // read in isolation (the toast, the transcript entry) keep the full text.
    resetText: reset.kind === "unknown" || reset.kind === "passed" ? null
      : input.formatReset ? input.formatReset(signal.resetsAtUnixSeconds, input.nowMs) : reset.shortText,
    detail: buildUsageLimitWarningDetail(signal, selection.driverId, t),
    usagePageUrl: CODEVALANCHE_STUDIO_PROVIDER_USAGE_PAGES[selection.driverId] ?? null,
    windowKey,
  })
}

export type CodevalancheStudioProviderUsageLimitFlag = Readonly<{
  severity: "reached"
  /** Honest reset phrase for the binding window, or null when unreported. */
  resetText: string | null
}>

/**
 * The standing per-provider "cannot use this right now" map for chrome that
 * outlives the banner — the model picker's trigger dot and option tags.
 *
 * Deliberately DISMISSAL-INDEPENDENT: dismissing the banner silences the
 * card, not the fact. And deliberately reached-only: "approaching" is a
 * moment to inform (the banner's job), not a state to decorate every mention
 * of the provider with.
 */
export function deriveCodevalancheStudioProviderUsageLimitFlags(input: UsageLimitSnapshot & UsageLimitSelection & {
  selectedModelId?: string
  nowMs: number
  formatReset?: (resetsAtUnixSeconds: number | null, nowMs: number) => string | null
}): Readonly<Record<string, CodevalancheStudioProviderUsageLimitFlag>> {
  const flags: Record<string, CodevalancheStudioProviderUsageLimitFlag> = {}
  const add = (providerId: string, key: string, entry: unknown) => {
    const resolved = resolveProviderUsageLimitSignal(providerId, entry, input.nowMs)
    if (!resolved || resolved.signal.severity !== "reached") return
    const reset = describeCodevalancheDesktopRateLimitReset({
      resetsAtUnixSeconds: resolved.signal.resetsAtUnixSeconds,
      nowMs: input.nowMs,
    })
    flags[key] = Object.freeze({
      // Short form, like the card: this lands in a picker-row tooltip, and the
      // phone companion mirrors that row too. One vocabulary across both.
      resetText: reset.kind === "unknown" || reset.kind === "passed" ? null
        : input.formatReset ? input.formatReset(resolved.signal.resetsAtUnixSeconds, input.nowMs) : reset.shortText,
      severity: "reached" as const,
    })
  }
  const selected = classifyCodevalancheModelSelection(input.selectedModelId ?? "")
  for (const driver of listCodevalancheStudioUsageLimitSubscriptionProviderIds()) {
    const rows = usageRows(input, driver)
    const active = selected.kind === "qualified" && selected.driverId === driver ? input.selectedConnectionId : null
    // The closed trigger reads the driver key. Every explicit picker row reads its own id.
    add(driver, driver, rows.get(usageConnection(driver, active)))
    for (const [id, row] of rows) if (id) add(driver, driver + "@" + id, row)
  }
  return Object.freeze(flags)
}

// ---------------------------------------------------------------------------
// Dismissal persistence. localStorage, best-effort, guarded for non-browser
// runtimes — same posture as studioComposerDraftStorage.ts. The derived state
// stays authoritative; a storage failure only means the banner reappears.
// ---------------------------------------------------------------------------

export const CODEVALANCHE_STUDIO_USAGE_LIMIT_WARNING_DISMISSAL_STORAGE_KEY =
  "codevalanche-studio:usage-limit-warning-dismissed:v1"

export type CodevalancheStudioUsageLimitWarningDismissal = {
  providerId: string
  rateLimitType: string | null
  resetsAtUnixSeconds: number | null
  dismissedAtMs: number
}

/**
 * A dismissal is honoured only while the window it silenced still describes
 * the present — the same freshness rule as the warning itself, with the
 * dismissal moment standing in for the observation moment when the provider
 * reported no reset. An expired dismissal is pruned, so a new limit window
 * always gets to warn once.
 */
function isDismissalCurrent(dismissal: CodevalancheStudioUsageLimitWarningDismissal, nowMs: number): boolean {
  return classifyCodevalancheDesktopRateLimitFreshness({
    resetsAtUnixSeconds: dismissal.resetsAtUnixSeconds,
    observedAtMs: dismissal.dismissedAtMs,
    nowMs,
  }) === "current"
}

function parseStoredDismissal(value: unknown): CodevalancheStudioUsageLimitWarningDismissal | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.providerId !== "string" || !record.providerId) return null
  if (record.rateLimitType !== null && typeof record.rateLimitType !== "string") return null
  if (record.resetsAtUnixSeconds !== null && typeof record.resetsAtUnixSeconds !== "number") return null
  if (typeof record.dismissedAtMs !== "number" || !Number.isFinite(record.dismissedAtMs)) return null
  return {
    providerId: record.providerId,
    rateLimitType: record.rateLimitType,
    resetsAtUnixSeconds: record.resetsAtUnixSeconds,
    dismissedAtMs: record.dismissedAtMs,
  }
}

function readStorage(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null
    return window.localStorage
  } catch {
    return null
  }
}

export function readCodevalancheStudioUsageLimitWarningDismissals(
  nowMs: number,
  storage: Storage | null = readStorage(),
): CodevalancheStudioUsageLimitWarningDismissal[] {
  if (!storage) return []
  // `ea39fa1a9` renamed this key. Without the fallback an upgraded profile
  // re-shows every usage-limit banner the user already dismissed for a window
  // that is still open.
  const dismissals = readRenamedWebStorageValue({
    storage,
    key: CODEVALANCHE_STUDIO_USAGE_LIMIT_WARNING_DISMISSAL_STORAGE_KEY,
    validate: parseStoredDismissalList,
  })
  if (!dismissals) return []
  return dismissals.filter((entry) => isDismissalCurrent(entry, nowMs))
}

/**
 * This store's own validator, over the original stored bytes. Answers null for
 * anything that is not a dismissal array so the rename fallback promotes only
 * bytes this store can read.
 */
function parseStoredDismissalList(
  raw: string,
): CodevalancheStudioUsageLimitWarningDismissal[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  return parsed
    .map(parseStoredDismissal)
    .filter((entry): entry is CodevalancheStudioUsageLimitWarningDismissal => entry !== null)
}

export function readCodevalancheStudioUsageLimitWarningDismissedWindowKeys(
  nowMs: number,
  storage: Storage | null = readStorage(),
): string[] {
  return readCodevalancheStudioUsageLimitWarningDismissals(nowMs, storage).map((entry) =>
    buildCodevalancheStudioUsageLimitWindowKey(entry),
  )
}

export function writeCodevalancheStudioUsageLimitWarningDismissal(
  dismissal: Omit<CodevalancheStudioUsageLimitWarningDismissal, "dismissedAtMs">,
  nowMs: number,
  storage: Storage | null = readStorage(),
): void {
  if (!storage) return
  try {
    const next = readCodevalancheStudioUsageLimitWarningDismissals(nowMs, storage)
      .filter((entry) => buildCodevalancheStudioUsageLimitWindowKey(entry) !== buildCodevalancheStudioUsageLimitWindowKey(dismissal))
    next.push({ ...dismissal, dismissedAtMs: nowMs })
    storage.setItem(CODEVALANCHE_STUDIO_USAGE_LIMIT_WARNING_DISMISSAL_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Best-effort: a failed write only means the warning reappears.
  }
}
