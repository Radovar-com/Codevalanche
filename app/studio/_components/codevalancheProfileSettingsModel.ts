import { translateCodevalancheSettings as settingsT } from "../../../lib/localization/codevalancheSettingsLocalization.ts"
import { readCodevalancheStudioFormattingLocale, translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { formatCodevalancheGroupedInteger, formatCodevalancheCalendarDate, formatCodevalancheCalendarMonth } from "../../../lib/localization/codevalancheDisplayFormat.ts"
import { CODEVALANCHE_PROFILE_AVATAR_TOKENS } from "./codevalancheProfileAvatarTokens.ts"
/**
 * codevalancheProfileSettingsModel — every non-JSX decision behind Settings -> Profile.
 *
 * This surface reports NUMBERS ABOUT THE USER back to the user, which makes it
 * the one place in Settings where a rendering shortcut becomes a false claim.
 * Three defects are designed out here rather than in the panel, because the
 * panel is JSX and JSX is not testable from `node --test`:
 *
 *   1. ABSENT RENDERED AS ZERO. `0 tokens` and `unknown tokens` are different
 *      claims. A profile that prints `0` for a figure the ledger never recorded
 *      tells the user they did nothing, when the truth is that Codevalanche did not
 *      measure. Every tile value is a tagged union: `value` | `absent` |
 *      `pending`, and there is no path that turns `null` into `0`.
 *   2. A PARTIAL NUMBER SHOWN AS FINAL. The ledger scan is two-stage — the
 *      cheap per-run counts land first, the token sums and the per-day window
 *      land second. A tile whose figure is only final at stage `full` renders
 *      `pending` while the stage is `core`, EVEN IF a number happens to be in
 *      the struct already. Half a sum displayed without a skeleton is a wrong
 *      number that looks right.
 *   3. AN EMPTY LEDGER RENDERED AS A GRID OF ZEROS. "No runs recorded yet" and
 *      "you were idle every day this year" look identical once both are drawn
 *      as grey squares. The empty ledger gets its own state and its own
 *      sentence, and `showTiles` goes false so no zero grid is drawn.
 *
 * Pure and dependency-free apart from Codevalanche's own provider identity tables,
 * which are themselves pure. No React, no I/O, no `Date.now()`: every function
 * here is a total function of its arguments so the fossils can pin it.
 *
 * STATS ENGINE SEAM: the shapes and the shared decisions come from
 * `lib/ai-usage/codevalancheProfileStats.ts` — the types are imported rather than
 * re-declared, the compact formatter and the day formatter are imported rather
 * than reimplemented, and the intensity ramp is DELEGATED. Every one of those
 * would otherwise be a second implementation of a decision the engine already
 * makes, and the two copies would disagree the first time either changed:
 * a profile whose legend disagrees with its own cells is worse than no legend.
 */

import {
  resolveCodevalancheProviderDriverAlias,
  type CodevalancheProviderDriverId,
} from "../../../lib/ai/providerIdentity.ts"
import {
  CODEVALANCHE_PROFILE_HEATMAP_LEVELS,
  codevalancheProfileHeatmapDistribution,
  codevalancheProfileHeatmapIntensity,
  formatCompactCount,
  formatCodevalancheProfileDays,
  type CodevalancheProfileHeatmapCell,
  type CodevalancheProfileProviderUsage,
} from "../../../lib/ai-usage/codevalancheProfileStats.ts"
import { resolveProviderBrand } from "../../../lib/ui/provider-brand-identity.ts"
import { normalizeCodevalancheAvatarInitials } from "../../../lib/ui/codevalancheAvatarInitials.ts"
import { getCodevalancheDesktopAiProviderDefinition } from "../../../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import { codevalancheProviderDisplayLabel } from "../../../lib/ui/codevalancheProviderDisplayLabel.ts"
import { localizeCodevalancheProfileTileSpec } from "./codevalancheProfileTileCopy.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

export type { CodevalancheProfileStats } from "../../../lib/ai-usage/codevalancheProfileStats.ts"
export { formatCompactCount, formatCodevalancheProfileDays }

/**
 * The same stats, but every figure may be absent.
 *
 * Lane E types the counts as plain `number` because its ledger scan always
 * produces one. A caller that reached the ledger but could NOT compute a figure
 * still has to say so, and the only honest way to say it is `null`. Widening
 * here rather than narrowing at the call site is what keeps `0` meaning zero:
 * `CodevalancheProfileStats` is assignable to this type, so nothing is lost.
 */
export type CodevalancheProfileStatsInput = {
  readonly totalRuns: number | null
  readonly totalTokens: number | null
  readonly activeDays: number | null
  readonly currentStreakDays: number | null
  readonly longestStreakDays: number | null
  readonly firstActivityDate: string | null
  readonly lastActivityDate: string | null
}

/* ------------------------------------------------------------------ *
 * Two-stage rendering.
 * ------------------------------------------------------------------ */

/**
 * Which pass of the ledger scan has finished.
 *
 * `core`  — the cheap aggregate: run counts, day counts, streaks, first/last.
 * `full`  — plus the token sums, the per-day window and the provider split.
 *
 * The panel renders at `core` immediately. Nothing about that render may claim
 * a `full` figure.
 */
type CodevalancheProfileStage = "core" | "full"

export type CodevalancheProfileSnapshot =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable"; readonly reason: string }
  | {
      readonly kind: "ready"
      readonly stage: CodevalancheProfileStage
      readonly stats: CodevalancheProfileStatsInput
      /**
       * Only meaningful at stage `full`. At stage `core` the window has NOT been
       * scanned, and an empty array here would be indistinguishable from a
       * scanned-and-idle window — so the model ignores it and reports `pending`.
       */
      readonly heatmap?: readonly CodevalancheProfileHeatmapCell[] | null
      readonly providers?: readonly CodevalancheProfileProviderUsage[] | null
    }

type CodevalancheProfileViewState = "loading" | "unavailable" | "empty" | "ready"

/* ------------------------------------------------------------------ *
 * Formatting.
 *
 * Deliberately NOT `Intl.*`. `Intl.NumberFormat` and `Intl.DateTimeFormat`
 * follow the host locale, so the same ledger renders "1,234" on one machine and
 * "1.234" on another, and a fossil that pins the string is green on the author's
 * box and red in CI. Every formatter below is a pure function of its argument.
 * ------------------------------------------------------------------ */

/** What a tile prints when Codevalanche has no figure at all. */
export const CODEVALANCHE_PROFILE_ABSENT_DISPLAY = "—"

/** What a tile prints while the scan that produces it is still running. */
export const CODEVALANCHE_PROFILE_PENDING_DISPLAY = "…"

/**
 * Grouped exact count, e.g. `1,234,567`. Shown in the tile's `title`.
 *
 * The stats engine renders compactly for a card; this exact value follows the
 * UI locale without changing the integer rounding policy or the measured fact.
 */
export function formatCodevalancheProfileExactCount(value: number): string {
  if (!Number.isFinite(value)) return CODEVALANCHE_PROFILE_ABSENT_DISPLAY
  const rounded = Math.round(value)
  return formatCodevalancheGroupedInteger(rounded === 0 ? 0 : rounded, { locale: readCodevalancheStudioFormattingLocale() })
}

type IsoDateParts = { readonly year: number; readonly month: number; readonly day: number }

/**
 * Parse `YYYY-MM-DD` without constructing a local-timezone `Date`.
 *
 * `new Date("2026-04-03")` is UTC midnight, which is the PREVIOUS day west of
 * Greenwich. A heatmap whose columns shift by one for half the planet is the
 * classic version of this bug, so no local-time `Date` is built anywhere here.
 */
function parseIsoDate(value: string): IsoDateParts | null {
  if (typeof value !== "string") return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (match === null) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  return { year, month, day }
}

/** An ISO calendar day in the UI locale, without a local-zone day shift. */
export function formatCodevalancheProfileDate(value: string): string {
  return formatCodevalancheCalendarDate(value, { locale: readCodevalancheStudioFormattingLocale() })
}

/** UTC weekday index (0 = Sunday) for an ISO date, or `null` when unparseable. */
function codevalancheProfileWeekdayIndex(value: string): number | null {
  const parts = parseIsoDate(value)
  if (parts === null) return null
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay()
}

/* ------------------------------------------------------------------ *
 * Tiles.
 * ------------------------------------------------------------------ */

type CodevalancheProfileTileId =
  | "totalRuns"
  | "totalTokens"
  | "activeDays"
  | "currentStreak"
  | "longestStreak"
  | "firstActivity"
  | "lastActivity"

export type CodevalancheProfileTileFormat = "count" | "days" | "date"

export type CodevalancheProfileTileSpec = {
  readonly id: CodevalancheProfileTileId
  readonly label: string
  /** Says WHAT was counted, so a surprising figure can be checked rather than doubted. */
  readonly help: string
  readonly format: CodevalancheProfileTileFormat
  /** The stage at which this figure becomes final. Earlier stages render `pending`. */
  readonly finalAtStage: CodevalancheProfileStage
}

/**
 * The complete tile vocabulary. Everything downstream — layout, tests, the
 * summary sentence — enumerates THIS array, so a new tile cannot ship without a
 * label, a help string and a stage.
 */
export const CODEVALANCHE_PROFILE_TILES: readonly CodevalancheProfileTileSpec[] = [
  {
    id: "totalRuns",
    label: "Runs",
    help: "Agent runs recorded in Codevalanche's local usage ledger.",
    format: "count",
    finalAtStage: "core",
  },
  {
    id: "totalTokens",
    label: "Tokens used",
    /**
     * The label and this help text carry an OWNER RULING (2026-08-08) in the
     * UI, not merely in a comment.
     *
     * A recorded decision from 2026-08-06 forbids a cross-provider token total
     * in the ACCOUNTING surfaces, because providers count differently —
     * Anthropic excludes cache from its counts, Codex includes it — so a sum
     * across them is meaningless as a bill. The profile keeps the total as an
     * ACTIVITY magnitude: how much work went through Codevalanche. Both rulings hold
     * only while this figure is provably not an accounting one, which is why
     * the wording avoids cost, spend, quota and limit, and why
     * `codevalancheProfileTokenTotalIsShowable` refuses to print it without the
     * per-provider split beside it.
     */
    help: "Total tokens across every recorded run — an activity figure, not a bill. Providers count tokens differently, so the per-provider split below is the comparable breakdown.",
    format: "count",
    // The heavy figure: summing token fields means touching every ledger row.
    finalAtStage: "full",
  },
  {
    id: "activeDays",
    label: "Active days",
    help: "Distinct days with at least one recorded run.",
    format: "count",
    finalAtStage: "core",
  },
  {
    id: "currentStreak",
    label: "Current streak",
    help: "Consecutive active days ending today.",
    format: "days",
    finalAtStage: "core",
  },
  {
    id: "longestStreak",
    label: "Longest streak",
    help: "The longest run of consecutive active days on record.",
    format: "days",
    finalAtStage: "core",
  },
  {
    id: "firstActivity",
    label: "First activity",
    help: "The earliest day the ledger has a run for.",
    format: "date",
    finalAtStage: "core",
  },
  {
    id: "lastActivity",
    label: "Last activity",
    help: "The most recent day the ledger has a run for.",
    format: "date",
    finalAtStage: "core",
  },
]

export type CodevalancheProfileTileValue =
  | {
      readonly kind: "value"
      readonly display: string
      /** Unabbreviated form for the `title` attribute; equals `display` for dates. */
      readonly exact: string
      readonly srLabel: string
    }
  | { readonly kind: "pending"; readonly display: string; readonly srLabel: string }
  | {
      readonly kind: "absent"
      readonly display: string
      readonly srLabel: string
      readonly reason: string
    }

export type CodevalancheProfileTile = CodevalancheProfileTileSpec & {
  readonly value: CodevalancheProfileTileValue
}

const readCodevalancheProfilePendingValue = (): CodevalancheProfileTileValue => ({
  kind: "pending", display: CODEVALANCHE_PROFILE_PENDING_DISPLAY, srLabel: studioT("studio.profile.stillCounting"),
})

function absentValue(reason: string): CodevalancheProfileTileValue {
  return {
    kind: "absent",
    display: CODEVALANCHE_PROFILE_ABSENT_DISPLAY,
    srLabel: studioT("studio.profile.notRecorded"),
    reason,
  }
}

function readTileFact(
  stats: CodevalancheProfileStatsInput,
  id: CodevalancheProfileTileId,
): number | string | null {
  switch (id) {
    case "totalRuns":
      return stats.totalRuns
    case "totalTokens":
      return stats.totalTokens
    case "activeDays":
      return stats.activeDays
    case "currentStreak":
      return stats.currentStreakDays
    case "longestStreak":
      return stats.longestStreakDays
    case "firstActivity":
      return stats.firstActivityDate
    case "lastActivity":
      return stats.lastActivityDate
  }
}

/**
 * Turn one raw fact into a tile value.
 *
 * The whole honesty rule lives in the first two lines: `null` and `undefined`
 * become `absent`, and NOTHING else does. `0` falls through to the formatter and
 * prints `0`, because a measured zero is a real answer.
 */
export function resolveCodevalancheProfileTileValue(
  fact: number | string | null | undefined,
  format: CodevalancheProfileTileFormat,
): CodevalancheProfileTileValue {
  if (fact === null || fact === undefined) return absentValue(studioT("studio.profile.noFigureYet"))
  if (format === "date") {
    const text = typeof fact === "string" ? fact.trim() : ""
    if (text === "") return absentValue(studioT("studio.profile.noFigureYet"))
    const display = formatCodevalancheProfileDate(text)
    return { kind: "value", display, exact: text, srLabel: display }
  }
  if (typeof fact !== "number" || !Number.isFinite(fact)) {
    return absentValue(studioT("studio.profile.notUsableNumber"))
  }
  if (format === "days") {
    const display = settingsT("settings.profileShare.dayCount", { count: Math.round(fact) })
    return { kind: "value", display, exact: display, srLabel: display }
  }
  const exact = formatCodevalancheProfileExactCount(fact)
  return { kind: "value", display: formatCompactCount(fact), exact, srLabel: exact }
}

/**
 * Whether the cross-provider token total may be printed at all.
 *
 * OWNER RULING (2026-08-08): the profile keeps the total as an ACTIVITY figure,
 * on the condition that the honest per-provider breakdown is reachable from the
 * same screen. That condition is ENFORCED here rather than left to whoever next
 * edits the layout: a total whose split has not been computed is withheld as
 * absent, with the reason said out loud.
 *
 * The defect this prevents is specific. Providers do not agree on what counts
 * as a token — Anthropic excludes cache from its counts, Codex includes it — so
 * a lone cross-provider number invites exactly the comparison it cannot support
 * ("Claude used more than Codex"). With the split beside it, the reader can
 * always take it apart; without the split, they cannot, and the number becomes
 * the accounting figure the 2026-08-06 decision forbids.
 */
function codevalancheProfileTokenTotalIsShowable(snapshot: CodevalancheProfileSnapshot): boolean {
  if (snapshot.kind !== "ready") return false
  if (snapshot.stage !== "full") return false
  return snapshot.providers !== null && snapshot.providers !== undefined
}

/**
 * Every declared tile, in declaration order, for any snapshot.
 *
 * Totality is the point: the returned array always has one entry per entry of
 * `CODEVALANCHE_PROFILE_TILES`, in every state, each carrying a label and a resolved
 * value. A layout that iterates this can never render an `undefined` cell.
 */
export function buildCodevalancheProfileTiles(
  snapshot: CodevalancheProfileSnapshot,
): readonly CodevalancheProfileTile[] {
  return CODEVALANCHE_PROFILE_TILES.map((declared) => {
    const spec = localizeCodevalancheProfileTileSpec(declared)
    if (snapshot.kind === "loading") return { ...spec, value: readCodevalancheProfilePendingValue() }
    if (snapshot.kind === "unavailable") {
      return { ...spec, value: absentValue(snapshot.reason) }
    }
    // Defect 2: a `full`-stage figure must not be printed during the `core`
    // render even when the struct already carries a number for it, because that
    // number is a partial sum until the second pass says otherwise.
    if (spec.finalAtStage === "full" && snapshot.stage === "core") {
      return { ...spec, value: readCodevalancheProfilePendingValue() }
    }
    // The cross-provider total never ships without its breakdown (owner ruling).
    if (spec.id === "totalTokens" && !codevalancheProfileTokenTotalIsShowable(snapshot)) {
      return { ...spec, value: absentValue(studioT("studio.profile.tokenTotalWithheld")) }
    }
    return { ...spec, value: resolveCodevalancheProfileTileValue(readTileFact(snapshot.stats, spec.id), spec.format) }
  })
}

/* ------------------------------------------------------------------ *
 * Heatmap.
 * ------------------------------------------------------------------ */

/**
 * The rendered level vocabulary: level 0 (no activity) plus the engine's
 * non-empty levels.
 *
 * Derived from `CODEVALANCHE_PROFILE_HEATMAP_LEVELS`, which the stats engine owns, so
 * widening the ramp there cannot leave this surface drawing four shades for five
 * levels — the last level would fall through the class table and render
 * transparent, which reads as a missing day rather than a busy one.
 */
export const CODEVALANCHE_PROFILE_HEATMAP_LEVEL_VALUES: readonly number[] = Array.from(
  { length: CODEVALANCHE_PROFILE_HEATMAP_LEVELS + 1 },
  (_unused, level) => level,
)

export type CodevalancheProfileHeatmapLevel = 0 | 1 | 2 | 3 | 4

export type CodevalancheProfileHeatmapScale = {
  /** The busiest day in the window. `0` when nothing was recorded. */
  readonly peak: number
  /**
   * Ascending token counts of the ACTIVE days, as the engine's ranked intensity
   * expects. Ranked rather than linear-of-peak because one 400x outlier would
   * otherwise flatten every other day in the window to the palest shade, and a
   * heatmap that is one bright square on a uniform field shows nothing.
   */
  readonly distribution: readonly number[]
}

export function buildCodevalancheProfileHeatmapScale(
  cells: readonly CodevalancheProfileHeatmapCell[],
): CodevalancheProfileHeatmapScale {
  const distribution = codevalancheProfileHeatmapDistribution(cells)
  return { peak: distribution[distribution.length - 1] ?? 0, distribution }
}

/**
 * Level for one day's tokens. TOTAL over every input, which is the property the
 * fossil pins: an all-zero window and a window with one huge outlier both have
 * to resolve, or the grid renders `undefined` classes and every cell goes
 * transparent at once.
 *
 * The ranking is the stats engine's; this only narrows the result to the union
 * the class table is exhaustive over. `tokens <= 0` is always level 0 and never
 * level 1, so an idle day cannot be shaded like a quiet-but-active one.
 */
export function resolveCodevalancheProfileHeatmapLevel(
  tokens: number,
  scale: CodevalancheProfileHeatmapScale,
): CodevalancheProfileHeatmapLevel {
  const level = codevalancheProfileHeatmapIntensity(tokens, scale.distribution)
  if (!Number.isFinite(level) || level <= 0) return 0
  if (level >= CODEVALANCHE_PROFILE_HEATMAP_LEVELS) return 4
  return Math.round(level) as CodevalancheProfileHeatmapLevel
}

export type CodevalancheProfileHeatmapLegendBucket = {
  readonly level: CodevalancheProfileHeatmapLevel
  readonly label: string
  readonly minTokens: number
  /** `null` on the top bucket, which is unbounded. */
  readonly maxTokens: number | null
}

/**
 * The legend, derived by REPLAYING the resolver over the observed distribution
 * rather than by recomputing thresholds.
 *
 * Deriving it any other way is how a legend ends up describing bands the cells
 * do not actually use — the user reads "5K-20K" off the key, hovers a cell in
 * that shade, and sees 43K. Here every bound is a token count that really
 * resolved to that level, so the key and the grid cannot disagree.
 *
 * When nothing was recorded the legend is a single "None" bucket rather than
 * four empty ranges labelled `0-0`: advertising intensities no cell can reach
 * is a lie about the data.
 */
export function buildCodevalancheProfileHeatmapLegend(
  scale: CodevalancheProfileHeatmapScale,
): readonly CodevalancheProfileHeatmapLegendBucket[] {
  const none: CodevalancheProfileHeatmapLegendBucket = {
    level: 0,
    label: studioT("studio.profile.heatmap.none"),
    minTokens: 0,
    maxTokens: 0,
  }
  if (scale.distribution.length === 0) return [none]

  const bounds = new Map<number, { min: number; max: number }>()
  for (const tokens of scale.distribution) {
    const level = resolveCodevalancheProfileHeatmapLevel(tokens, scale)
    if (level === 0) continue
    const current = bounds.get(level)
    if (current === undefined) {
      bounds.set(level, { min: tokens, max: tokens })
      continue
    }
    if (tokens < current.min) current.min = tokens
    if (tokens > current.max) current.max = tokens
  }

  const buckets: CodevalancheProfileHeatmapLegendBucket[] = [none]
  for (const level of [...bounds.keys()].sort((left, right) => left - right)) {
    const bound = bounds.get(level)!
    const isTop = level === CODEVALANCHE_PROFILE_HEATMAP_LEVELS
    buckets.push({
      level: level as CodevalancheProfileHeatmapLevel,
      label:
        bound.min === bound.max
          ? formatCompactCount(bound.min)
          : `${formatCompactCount(bound.min)}-${formatCompactCount(bound.max)}`,
      minTokens: bound.min,
      maxTokens: isTop ? null : bound.max,
    })
  }
  return buckets
}

type CodevalancheProfileHeatmapCellView = {
  readonly date: string
  readonly tokens: number
  readonly runs: number
  readonly level: CodevalancheProfileHeatmapLevel
  /** Ready-to-render hover text. The component must not build its own. */
  readonly title: string
}

type CodevalancheProfileHeatmapSlot =
  | { readonly kind: "cell"; readonly key: string; readonly cell: CodevalancheProfileHeatmapCellView }
  | { readonly kind: "pad"; readonly key: string }

export type CodevalancheProfileHeatmapColumn = {
  readonly key: string
  /** Always exactly seven slots, so the grid can never render a ragged column. */
  readonly slots: readonly CodevalancheProfileHeatmapSlot[]
  /** Month name when this column starts a new month, `null` otherwise. */
  readonly monthLabel: string | null
}

export type CodevalancheProfileHeatmapModel =
  | { readonly state: "pending"; readonly message: string }
  | { readonly state: "empty"; readonly message: string }
  | {
      readonly state: "ready"
      readonly columns: readonly CodevalancheProfileHeatmapColumn[]
      readonly legend: readonly CodevalancheProfileHeatmapLegendBucket[]
      readonly scale: CodevalancheProfileHeatmapScale
      readonly windowLabel: string
      readonly peakDate: string | null
    }

function describeHeatmapCell(cell: CodevalancheProfileHeatmapCell): string {
  const date = formatCodevalancheProfileDate(cell.date)
  const tokens = Number.isFinite(cell.tokens) ? cell.tokens : 0
  if (tokens <= 0) return studioT("studio.profile.noTokensOnDate", { date })
  const runs = Number.isFinite(cell.runs) ? Math.round(cell.runs) : 0
  return `${studioT("studio.count.tokens", { count: tokens })} · ${studioT("studio.remaining.ledger.agentRunCount", { count: runs })} · ${date}`
}

/**
 * Lay the density-guaranteed cell list out as week columns.
 *
 * Lane E zero-fills the window, so the list is already one entry per day with no
 * holes — the ONLY thing this needs from a date is the first cell's weekday, to
 * decide how many leading pads the first column gets. Doing that here rather
 * than in the component is deliberate: the component then contains no date
 * arithmetic at all, and cannot silently start re-deriving a calendar that Lane
 * E already computed.
 */
function buildCodevalancheProfileHeatmapColumns(
  cells: readonly CodevalancheProfileHeatmapCell[],
  scale: CodevalancheProfileHeatmapScale,
): readonly CodevalancheProfileHeatmapColumn[] {
  if (cells.length === 0) return []
  const slots: CodevalancheProfileHeatmapSlot[] = []
  const leadingPads = codevalancheProfileWeekdayIndex(cells[0]!.date) ?? 0
  for (let index = 0; index < leadingPads; index += 1) {
    slots.push({ kind: "pad", key: `pad-lead-${index}` })
  }
  for (const cell of cells) {
    const tokens = Number.isFinite(cell.tokens) ? cell.tokens : 0
    slots.push({
      kind: "cell",
      key: cell.date,
      cell: {
        date: cell.date,
        tokens,
        runs: Number.isFinite(cell.runs) ? cell.runs : 0,
        level: resolveCodevalancheProfileHeatmapLevel(tokens, scale),
        title: describeHeatmapCell(cell),
      },
    })
  }
  while (slots.length % 7 !== 0) slots.push({ kind: "pad", key: `pad-tail-${slots.length}` })

  const columns: CodevalancheProfileHeatmapColumn[] = []
  let previousMonth = -1
  for (let index = 0; index < slots.length; index += 7) {
    const week = slots.slice(index, index + 7)
    const firstCell = week.find(
      (slot): slot is Extract<CodevalancheProfileHeatmapSlot, { kind: "cell" }> => slot.kind === "cell",
    )
    let monthLabel: string | null = null
    if (firstCell !== undefined) {
      const parts = parseIsoDate(firstCell.cell.date)
      if (parts !== null && parts.month - 1 !== previousMonth) {
        previousMonth = parts.month - 1
        monthLabel = formatCodevalancheCalendarMonth(previousMonth, { locale: readCodevalancheStudioFormattingLocale() })
      }
    }
    columns.push({ key: firstCell?.key ?? `column-${index}`, slots: week, monthLabel })
  }
  return columns
}

export function buildCodevalancheProfileHeatmapModel(
  snapshot: CodevalancheProfileSnapshot,
): CodevalancheProfileHeatmapModel {
  if (snapshot.kind === "loading") {
    return { state: "pending", message: studioT("studio.profile.readingLedger") }
  }
  if (snapshot.kind === "unavailable") {
    return { state: "empty", message: snapshot.reason }
  }
  if (snapshot.stage === "core" || snapshot.heatmap === null || snapshot.heatmap === undefined) {
    // Not "empty": the window has not been read, so claiming idleness would be
    // an assertion Codevalanche has not earned.
    return { state: "pending", message: studioT("studio.profile.countingTokens") }
  }
  const cells = snapshot.heatmap
  const hasActivity = cells.some(
    (cell) =>
      (Number.isFinite(cell.tokens) && cell.tokens > 0) ||
      (Number.isFinite(cell.runs) && cell.runs > 0),
  )
  if (cells.length === 0 || !hasActivity) {
    return { state: "empty", message: studioT("studio.profile.noActivityWindow") }
  }
  const scale = buildCodevalancheProfileHeatmapScale(cells)
  let peakDate: string | null = null
  for (const cell of cells) {
    if (Number.isFinite(cell.tokens) && cell.tokens === scale.peak && scale.peak > 0) {
      peakDate = cell.date
      break
    }
  }
  const first = cells[0]!.date
  const last = cells[cells.length - 1]!.date
  return {
    state: "ready",
    columns: buildCodevalancheProfileHeatmapColumns(cells, scale),
    legend: buildCodevalancheProfileHeatmapLegend(scale),
    scale,
    windowLabel: `${formatCodevalancheProfileDate(first)} - ${formatCodevalancheProfileDate(last)}`,
    peakDate,
  }
}

/* ------------------------------------------------------------------ *
 * Providers.
 * ------------------------------------------------------------------ */

type CodevalancheProfileShareBasis = "tokens" | "runs"

export type CodevalancheProfileProviderRow = {
  /** Resolved driver, or `null` when the ledger recorded a spelling Codevalanche does not know. */
  readonly driverId: CodevalancheProviderDriverId | null
  readonly rawDriverId: string
  readonly label: string
  /** Disambiguates two drivers that share one brand name (`anthropic` vs `anthropic-cli`). */
  readonly detail: string | null
  readonly tokens: number
  readonly runs: number
  readonly tokensValue: CodevalancheProfileTileValue
  readonly runsValue: CodevalancheProfileTileValue
  /** `null` when no denominator exists — an unknown share, not a zero share. */
  readonly sharePercent: number | null
  readonly shareDisplay: string
  readonly shareBasis: CodevalancheProfileShareBasis | null
}

export type CodevalancheProfileProviderModel =
  | { readonly state: "pending"; readonly message: string }
  | { readonly state: "empty"; readonly message: string }
  | {
      readonly state: "ready"
      readonly top: CodevalancheProfileProviderRow
      readonly rows: readonly CodevalancheProfileProviderRow[]
      readonly basis: CodevalancheProfileShareBasis
      readonly basisLabel: string
    }

/**
 * Label a driver WITHOUT a local vendor table.
 *
 * A per-driver label map here would be the fourth place in Codevalanche that decides
 * what a provider is called, and the one most likely to drift. The brand table
 * already answers it; two drivers that share a brand are separated by `detail`,
 * which carries the driver id itself, so `anthropic` and `anthropic-cli` never
 * render as one indistinguishable pair of rows.
 */
export function describeCodevalancheProfileProvider(rawDriverId: string): {
  readonly driverId: CodevalancheProviderDriverId | null
  readonly label: string
  readonly detail: string | null
} {
  const raw = typeof rawDriverId === "string" ? rawDriverId.trim() : ""
  const driverId = raw === "" ? null : resolveCodevalancheProviderDriverAlias(raw)
  if (driverId === null) {
    return { driverId: null, label: raw === "" ? studioT("studio.profile.unknownProvider") : raw, detail: null }
  }
  const brand = resolveProviderBrand(driverId)
  const label = codevalancheProviderDisplayLabel(driverId, getCodevalancheDesktopAiProviderDefinition(driverId)?.label ?? brand?.label ?? driverId)
  return { driverId, label, detail: label === driverId ? null : driverId }
}

function buildCodevalancheProfileProviderModel(
  snapshot: CodevalancheProfileSnapshot,
): CodevalancheProfileProviderModel {
  if (snapshot.kind === "loading") {
    return { state: "pending", message: studioT("studio.profile.readingLedger") }
  }
  if (snapshot.kind === "unavailable") {
    return { state: "empty", message: snapshot.reason }
  }
  if (snapshot.stage === "core" || snapshot.providers === null || snapshot.providers === undefined) {
    return { state: "pending", message: studioT("studio.profile.splittingUsage") }
  }
  const usage = snapshot.providers
  if (usage.length === 0) {
    return { state: "empty", message: studioT("studio.profile.noProviderUsage") }
  }

  const safe = usage.map((entry) => ({
    rawDriverId: entry.driverId,
    tokens: Number.isFinite(entry.tokens) ? entry.tokens : 0,
    runs: Number.isFinite(entry.runs) ? entry.runs : 0,
  }))
  const tokenTotal = safe.reduce((total, entry) => total + entry.tokens, 0)
  const runTotal = safe.reduce((total, entry) => total + entry.runs, 0)
  // Tokens are the honest denominator when providers reported any. When none
  // did, sharing by run count is a DIFFERENT claim, so the basis is published
  // rather than silently swapped.
  const basis: CodevalancheProfileShareBasis | null =
    tokenTotal > 0 ? "tokens" : runTotal > 0 ? "runs" : null
  if (basis === null) {
    return { state: "empty", message: studioT("studio.profile.noProviderUsage") }
  }
  const denominator = basis === "tokens" ? tokenTotal : runTotal

  const rows: CodevalancheProfileProviderRow[] = safe
    .map((entry) => {
      const identity = describeCodevalancheProfileProvider(entry.rawDriverId)
      const numerator = basis === "tokens" ? entry.tokens : entry.runs
      const sharePercent = denominator > 0 ? Math.round((numerator / denominator) * 100) : null
      return {
        driverId: identity.driverId,
        rawDriverId: entry.rawDriverId,
        label: identity.label,
        detail: identity.detail,
        tokens: entry.tokens,
        runs: entry.runs,
        // A provider that ran but whose tokens were never reported shows an
        // absent token figure, not `0` — the run happened, the measurement did not.
        tokensValue: resolveCodevalancheProfileTileValue(
          tokenTotal > 0 ? entry.tokens : null,
          "count",
        ),
        runsValue: resolveCodevalancheProfileTileValue(entry.runs, "count"),
        sharePercent,
        shareDisplay:
          sharePercent === null ? CODEVALANCHE_PROFILE_ABSENT_DISPLAY : `${sharePercent}%`,
        shareBasis: sharePercent === null ? null : basis,
      }
    })
    .sort((left, right) => {
      const leftValue = basis === "tokens" ? left.tokens : left.runs
      const rightValue = basis === "tokens" ? right.tokens : right.runs
      if (rightValue !== leftValue) return rightValue - leftValue
      return left.label.localeCompare(right.label)
    })

  return {
    state: "ready",
    top: rows[0]!,
    rows,
    basis,
    basisLabel: basis === "tokens" ? "by tokens" : "by runs",
  }
}

/* ------------------------------------------------------------------ *
 * Local identity + explicit edit mode.
 * ------------------------------------------------------------------ */

export type CodevalancheProfileIdentity = {
  /** Opaque authenticated subject binding; never rendered or shared. */
  readonly scopeKey?: string
  readonly displayName: string
  readonly handle: string
  readonly avatarInitials?: string
  readonly avatarImageDataUrl?: string
  readonly avatarColorToken?: string
  readonly avatarUsesInitials?: boolean
}

export const CODEVALANCHE_PROFILE_DISPLAY_NAME_MAX = 48
export const CODEVALANCHE_PROFILE_HANDLE_MAX = 30

const CODEVALANCHE_PROFILE_DEFAULT_IDENTITY: CodevalancheProfileIdentity = {
  displayName: "Codevalanche",
  handle: "@codevalanche",
}

export function buildCodevalancheProfileRequestPath(timeZone: string): string {
  const normalized = typeof timeZone === "string" && timeZone.trim() ? timeZone.trim() : "UTC"
  return `${codevalancheRoutePath("/api/codevalanche/profile")}?timeZone=${encodeURIComponent(normalized)}`
}

export function normalizeCodevalancheProfileDisplayName(value: string): string {
  const cleaned = (typeof value === "string" ? value : "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, CODEVALANCHE_PROFILE_DISPLAY_NAME_MAX)
    .replace(/[\uD800-\uDBFF]$/u, "")
  return cleaned === "" ? CODEVALANCHE_PROFILE_DEFAULT_IDENTITY.displayName : cleaned
}

export function normalizeCodevalancheProfileHandle(value: string): string {
  const slug = (typeof value === "string" ? value : "")
    .trim()
    .replace(/^@+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "")
    .slice(0, CODEVALANCHE_PROFILE_HANDLE_MAX)
  return `@${slug === "" ? "codevalanche" : slug}`
}

export function normalizeCodevalancheProfileIdentity(
  identity: Partial<CodevalancheProfileIdentity> | null | undefined,
): CodevalancheProfileIdentity {
  const avatarColorToken = typeof identity?.avatarColorToken === "string"
    && CODEVALANCHE_PROFILE_AVATAR_TOKENS.includes(identity.avatarColorToken)
    ? identity.avatarColorToken
    : ""
  const avatarImageDataUrl = typeof identity?.avatarImageDataUrl === "string"
    ? identity.avatarImageDataUrl.trim().slice(0, 1_500_000)
    : ""
  const avatarInitials = normalizeCodevalancheAvatarInitials(identity?.avatarInitials)
  return {
    ...(typeof identity?.scopeKey === "string" && identity.scopeKey.trim()
      ? { scopeKey: identity.scopeKey.trim().slice(0, 300) }
      : {}),
    displayName: normalizeCodevalancheProfileDisplayName(identity?.displayName ?? ""),
    handle: normalizeCodevalancheProfileHandle(identity?.handle ?? ""),
    ...(avatarInitials ? { avatarInitials } : {}),
    ...(avatarImageDataUrl ? { avatarImageDataUrl } : {}),
    ...(avatarColorToken ? { avatarColorToken } : {}),
    ...(identity?.avatarUsesInitials === true ? { avatarUsesInitials: true } : {}),
  }
}

/**
 * Viewing and editing are two states, never one.
 *
 * The defect this prevents: a name field bound straight to storage, where every
 * keystroke is a commit. Backspacing through a name then navigating away leaves
 * the user called "C", and there is no cancel because there was never a draft.
 * `stored` only ever changes in `commitCodevalancheProfileEdit`.
 */
export type CodevalancheProfileEditState = {
  readonly editing: boolean
  readonly stored: CodevalancheProfileIdentity
  /** Raw in-progress text. Normalized at commit, not per keystroke. */
  readonly draft: CodevalancheProfileIdentity
  readonly dirty: boolean
  readonly canCommit: boolean
}

function withDraftFlags(
  editing: boolean,
  stored: CodevalancheProfileIdentity,
  draft: CodevalancheProfileIdentity,
): CodevalancheProfileEditState {
  const normalized = normalizeCodevalancheProfileIdentity(draft)
  const dirty =
    normalized.displayName !== stored.displayName
    || normalized.handle !== stored.handle
    || normalized.avatarInitials !== stored.avatarInitials
    || normalized.avatarImageDataUrl !== stored.avatarImageDataUrl
    || normalized.avatarColorToken !== stored.avatarColorToken
    || normalized.avatarUsesInitials !== stored.avatarUsesInitials
  return { editing, stored, draft, dirty, canCommit: editing && dirty }
}

export function createCodevalancheProfileEditState(
  stored?: Partial<CodevalancheProfileIdentity> | null,
): CodevalancheProfileEditState {
  const identity = normalizeCodevalancheProfileIdentity(stored ?? CODEVALANCHE_PROFILE_DEFAULT_IDENTITY)
  return withDraftFlags(false, identity, identity)
}

export function beginCodevalancheProfileEdit(state: CodevalancheProfileEditState): CodevalancheProfileEditState {
  return withDraftFlags(true, state.stored, state.stored)
}

export function editCodevalancheProfileDraft(
  state: CodevalancheProfileEditState,
  patch: Partial<CodevalancheProfileIdentity>,
): CodevalancheProfileEditState {
  return withDraftFlags(state.editing, state.stored, { ...state.draft, ...patch })
}

export function cancelCodevalancheProfileEdit(state: CodevalancheProfileEditState): CodevalancheProfileEditState {
  return withDraftFlags(false, state.stored, state.stored)
}

export function commitCodevalancheProfileEdit(state: CodevalancheProfileEditState): CodevalancheProfileEditState {
  const next = normalizeCodevalancheProfileIdentity(state.draft)
  return withDraftFlags(false, next, next)
}

const CODEVALANCHE_PROFILE_AVATAR_FILE_MAX_BYTES = 750_000

const CODEVALANCHE_PROFILE_AVATAR_FILE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
])

export function validateCodevalancheProfileAvatarFile(
  file: { readonly type: string; readonly size: number },
): string | null {
  if (!CODEVALANCHE_PROFILE_AVATAR_FILE_TYPES.has(file.type)) {
    return studioT("studio.profile.avatarTypeUnsupported")
  }
  if (!Number.isFinite(file.size) || file.size < 0 || file.size > CODEVALANCHE_PROFILE_AVATAR_FILE_MAX_BYTES) {
    return studioT("studio.profile.avatarTooLarge")
  }
  return null
}

export type CodevalancheProfileScopedEditState = {
  readonly scopeKey: string
  readonly editState: CodevalancheProfileEditState
  readonly avatarError: string | null
  /** Changing the key remounts the file input, clearing its browser-owned value. */
  readonly fileInputRevision: number
  /** The last Save was refused by the settings writer; the editor is open again. */
  readonly saveFailed?: boolean
}

export type CodevalancheProfileAvatarReadGuard = Pick<
  CodevalancheProfileScopedEditState,
  "scopeKey" | "fileInputRevision"
>

function codevalancheProfileAvatarReadIsCurrent(
  state: CodevalancheProfileScopedEditState,
  guard: CodevalancheProfileAvatarReadGuard | undefined,
): boolean {
  return guard === undefined
    || (guard.scopeKey === state.scopeKey && guard.fileInputRevision === state.fileInputRevision)
}

function codevalancheProfileScopeKey(identity: Partial<CodevalancheProfileIdentity> | null | undefined): string {
  return typeof identity?.scopeKey === "string" && identity.scopeKey.trim()
    ? identity.scopeKey.trim()
    : "signed-out"
}

export function createCodevalancheProfileScopedEditState(
  identity?: Partial<CodevalancheProfileIdentity> | null,
): CodevalancheProfileScopedEditState {
  return {
    scopeKey: codevalancheProfileScopeKey(identity),
    editState: createCodevalancheProfileEditState(identity),
    avatarError: null,
    fileInputRevision: 0,
  }
}

export function beginCodevalancheProfileScopedEdit(
  state: CodevalancheProfileScopedEditState,
): CodevalancheProfileScopedEditState {
  return {
    ...state,
    editState: beginCodevalancheProfileEdit(state.editState),
    avatarError: null,
    saveFailed: false,
  }
}

export function editCodevalancheProfileScopedDraft(
  state: CodevalancheProfileScopedEditState,
  patch: Partial<CodevalancheProfileIdentity>,
): CodevalancheProfileScopedEditState {
  return { ...state, editState: editCodevalancheProfileDraft(state.editState, patch) }
}

export function reportCodevalancheProfileAvatarError(
  state: CodevalancheProfileScopedEditState,
  message: string,
  guard?: CodevalancheProfileAvatarReadGuard,
): CodevalancheProfileScopedEditState {
  if (!codevalancheProfileAvatarReadIsCurrent(state, guard)) return state
  return {
    ...state,
    avatarError: message,
    fileInputRevision: state.fileInputRevision + 1,
  }
}

export function acceptCodevalancheProfileAvatarImage(
  state: CodevalancheProfileScopedEditState,
  imageDataUrl: string,
  guard?: CodevalancheProfileAvatarReadGuard,
): CodevalancheProfileScopedEditState {
  if (!codevalancheProfileAvatarReadIsCurrent(state, guard)) return state
  return {
    ...state,
    editState: editCodevalancheProfileDraft(state.editState, {
      avatarImageDataUrl: imageDataUrl,
      avatarUsesInitials: false,
    }),
    avatarError: null,
    fileInputRevision: state.fileInputRevision + 1,
  }
}

export function cancelCodevalancheProfileScopedEdit(
  state: CodevalancheProfileScopedEditState,
): CodevalancheProfileScopedEditState {
  return {
    ...state,
    editState: cancelCodevalancheProfileEdit(state.editState),
    avatarError: null,
    saveFailed: false,
    fileInputRevision: state.fileInputRevision + 1,
  }
}

export function commitCodevalancheProfileScopedEdit(
  state: CodevalancheProfileScopedEditState,
): CodevalancheProfileScopedEditState {
  return {
    ...state,
    editState: commitCodevalancheProfileEdit(state.editState),
    avatarError: null,
    saveFailed: false,
    fileInputRevision: state.fileInputRevision + 1,
  }
}

/**
 * The settings writer refused the Save (busy, or storage not writable). The
 * header must not keep showing a name that was never stored: go back to the
 * editor as it was before Save, with the typed draft, and say it was not
 * saved. A refusal that arrives after the profile switched accounts changes
 * nothing.
 */
export function restoreCodevalancheProfileScopedEditAfterFailedSave(
  beforeCommit: CodevalancheProfileScopedEditState,
  current: CodevalancheProfileScopedEditState,
): CodevalancheProfileScopedEditState {
  if (current.scopeKey !== beforeCommit.scopeKey) return current
  return { ...beforeCommit, saveFailed: true, fileInputRevision: current.fileInputRevision + 1 }
}

export function synchronizeCodevalancheProfileEditScope(
  state: CodevalancheProfileScopedEditState,
  identity: Partial<CodevalancheProfileIdentity> | null | undefined,
): CodevalancheProfileScopedEditState {
  const scopeKey = codevalancheProfileScopeKey(identity)
  if (scopeKey !== state.scopeKey) {
    return {
      ...createCodevalancheProfileScopedEditState(identity),
      fileInputRevision: state.fileInputRevision + 1,
    }
  }
  if (state.editState.editing) return state
  return { ...state, editState: createCodevalancheProfileEditState(identity) }
}

/* ------------------------------------------------------------------ *
 * Avatar.
 * ------------------------------------------------------------------ */

export type CodevalancheProfileAvatar = {
  readonly initials: string
  readonly colorToken: string
  /** Ready for a `style` value: `var(--codevalanche-blue)`. */
  readonly colorVar: string
  readonly seed: string
  readonly imageUrl: string
}

/** FNV-1a, 32-bit. Chosen because it is short, stable and has no host dependency. */
function hashSeed(seed: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

function codevalancheProfileInitials(identity: CodevalancheProfileIdentity): string {
  const words = identity.displayName.split(" ").filter((word) => word.length > 0)
  const letters = words.slice(0, 2).map((word) => word[0]!.toUpperCase())
  if (letters.length > 0) return letters.join("")
  const handle = identity.handle.replace(/^@/, "")
  return handle.length > 0 ? handle[0]!.toUpperCase() : "U"
}

/**
 * The avatar accent, derived from the identity and NOTHING else.
 *
 * Deterministic by construction: no `Math.random`, no render counter, no
 * timestamp. The defect that rules out is an avatar that reshuffles its colour
 * on every re-render, which reads as a flicker bug and destroys the one job an
 * avatar has — being recognisable at a glance.
 *
 * The seed joins the two fields with `\u0000` rather than a space, because a
 * space is a character both fields can contain: `"Ada B" + "@c"` and
 * `"Ada" + "@b c"` would hash to the same seed and hand two different people
 * the same avatar. The escape is written as `\u0000`, never as a literal NUL
 * byte — a literal one makes git classify this source file as binary and stops
 * every diff of it from being reviewable.
 */
export function resolveCodevalancheProfileAvatar(
  identity: Partial<CodevalancheProfileIdentity> | null | undefined,
): CodevalancheProfileAvatar {
  const normalized = normalizeCodevalancheProfileIdentity(identity)
  const seed = `${normalized.displayName}\u0000${normalized.handle}`
  const index = hashSeed(seed) % CODEVALANCHE_PROFILE_AVATAR_TOKENS.length
  const colorToken = normalized.avatarColorToken && CODEVALANCHE_PROFILE_AVATAR_TOKENS.includes(normalized.avatarColorToken)
    ? normalized.avatarColorToken
    : CODEVALANCHE_PROFILE_AVATAR_TOKENS[index]!
  return {
    initials: normalized.avatarInitials || codevalancheProfileInitials(normalized),
    colorToken,
    colorVar: `var(${colorToken})`,
    seed,
    imageUrl: normalized.avatarImageDataUrl || "",
  }
}

/* ------------------------------------------------------------------ *
 * The assembled model.
 * ------------------------------------------------------------------ */

export type CodevalancheProfileSettingsModel = {
  readonly state: CodevalancheProfileViewState
  readonly stage: CodevalancheProfileStage
  readonly summary: string
  /** The sentence shown INSTEAD of figures when there are none. */
  readonly notice: string | null
  readonly tiles: readonly CodevalancheProfileTile[]
  /** False for the empty and unavailable states, so no grid of zeros is drawn. */
  readonly showTiles: boolean
  readonly heatmap: CodevalancheProfileHeatmapModel
  readonly providers: CodevalancheProfileProviderModel
}

/**
 * An empty ledger is not "all zeros".
 *
 * Detected from the DATES rather than the counts: `firstActivityDate === null`
 * means the scan found no run at all, whereas `totalRuns === 0` alone could also
 * be a caller that has not filled the field in.
 */
function isCodevalancheProfileLedgerEmpty(stats: CodevalancheProfileStatsInput): boolean {
  const noDates = stats.firstActivityDate === null && stats.lastActivityDate === null
  const noRuns = stats.totalRuns === null || stats.totalRuns === 0
  return noDates && noRuns
}

/** One-line summary of what the ledger currently supports claiming. */
export function describeProfileSummary(snapshot: CodevalancheProfileSnapshot): string {
  if (snapshot.kind === "loading") return studioT("studio.profile.readingYourLedger")
  if (snapshot.kind === "unavailable") return snapshot.reason
  const stats = snapshot.stats
  if (isCodevalancheProfileLedgerEmpty(stats)) return studioT("studio.profile.emptyNotice")

  const parts: string[] = []
  if (stats.totalRuns !== null && Number.isFinite(stats.totalRuns)) {
    parts.push(studioT("studio.remaining.ledger.agentRunCount", { count: stats.totalRuns }))
  }
  if (stats.activeDays !== null && Number.isFinite(stats.activeDays)) {
    parts.push(studioT("studio.count.activeDays", { count: stats.activeDays }))
  }
  // Tokens are only claimed once the second pass has produced them AND the
  // per-provider split is available to take them apart. At stage `core` the
  // sentence simply omits them rather than announcing a partial sum.
  if (
    codevalancheProfileTokenTotalIsShowable(snapshot) &&
    stats.totalTokens !== null &&
    Number.isFinite(stats.totalTokens)
  ) {
    parts.push(studioT("studio.core.subagentTokens", { tokens: formatCompactCount(stats.totalTokens) }))
  }
  if (parts.length === 0) return studioT("studio.profile.noFiguresYet")
  const tail =
    snapshot.stage === "core" ? ` ${studioT("studio.profile.tokensStillCounting")}` : ""
  return `${parts.join(" · ")}.${tail}`
}

export function buildCodevalancheProfileSettingsModel(
  snapshot: CodevalancheProfileSnapshot,
): CodevalancheProfileSettingsModel {
  const tiles = buildCodevalancheProfileTiles(snapshot)
  const heatmap = buildCodevalancheProfileHeatmapModel(snapshot)
  const providers = buildCodevalancheProfileProviderModel(snapshot)
  const summary = describeProfileSummary(snapshot)

  if (snapshot.kind === "loading") {
    return {
      state: "loading",
      stage: "core",
      summary,
      notice: null,
      tiles,
      showTiles: true,
      heatmap,
      providers,
    }
  }
  if (snapshot.kind === "unavailable") {
    return {
      state: "unavailable",
      stage: "core",
      summary,
      notice: snapshot.reason,
      tiles,
      showTiles: false,
      heatmap,
      providers,
    }
  }
  if (isCodevalancheProfileLedgerEmpty(snapshot.stats)) {
    return {
      state: "empty",
      stage: snapshot.stage,
      summary,
      notice: studioT("studio.profile.emptyNotice"),
      tiles,
      showTiles: false,
      heatmap,
      providers,
    }
  }
  return {
    state: "ready",
    stage: snapshot.stage,
    summary,
    notice: null,
    tiles,
    showTiles: true,
    heatmap,
    providers,
  }
}
