/**
 * Profile stats over Codevalanche's append-only AI usage ledger.
 *
 * Pure and dependency-free on purpose: every function here is a total
 * transformation of already-read ledger rows into numbers a Profile panel can
 * render. Nothing in this file touches the filesystem, so the Profile surface
 * can never become a second reader of the ledger with its own idea of what a
 * row means — it reads through the one ledger reader
 * (`appendOnlyJsonlLedgerRuntime.ts`) and hands the rows here.
 *
 * ── PORTED INVARIANTS (MIT) ────────────────────────────────────────────────
 * The streak anchoring rule, the ranked heatmap intensity, the one-decimal
 * (MIT licence, `apps/server/src/profileStats.ts` and
 * `apps/web/src/components/profile/profileFormatting.ts`). The READING is not
 * projection tables, and Codevalanche has no SQL for usage at all.
 *
 * ── WHY THE ARCHIVE IS NOT PORTED ──────────────────────────────────────────
 * deleting a thread DELETES its projection rows, so lifetime stats had to be
 * snapshotted before the delete or they would shrink. Codevalanche's usage ledger is
 * append-only — `createAppendOnlyJsonlLedger` exposes `appendRecord` and
 * readers, and nothing else — so a deleted conversation leaves its usage rows
 * exactly where they were. "Stats survive deletion" is therefore a property of
 * the storage, not of an archive we have to maintain, and it is pinned by test
 * rather than implemented by code.
 */

/**
 * THE DAY DEFINITION, stated once, used by every function in this file.
 *
 * A row's day is the first ten characters of its `createdAt` — its UTC
 * calendar date — and nothing here ever converts an instant to local time.
 * Three defects this prevents:
 *
 * 1. HISTORY REWRITING ITSELF. With a local-offset day, the same stored row is
 *    assigned a different date once the user changes timezone, so a 30-day
 *    streak silently becomes 29 after a flight and a heatmap cell moves. A UTC
 *    day is a property of the row, so a past day can never move.
 * 2. DISAGREEING WITH THE PARTITIONER. The ledger picks a month partition with
 *    `createdAt.slice(0, 7)` (`appendOnlyJsonlLedgerRuntime.ts`). Deriving the
 *    day from the same textual prefix makes "which months must I read" and
 *    "which day is this row" the same function; an offset-shifted day would
 *    disagree at every month edge and drop or duplicate rows there.
 * 3. DST. There is no daylight saving in UTC, so day arithmetic here can never
 *    produce the 23-hour or 25-hour day that makes local-time `addDays` emit a
 *    duplicate date or skip one across a transition.
 *
 * The cost is honest and accepted: a user at UTC+13 working at 09:00 local sees
 * that run land on the previous UTC date. The "now" anchor is NOT baked in —
 * callers pass `today` and the heatmap window explicitly — so a future
 * offset-aware variant is a change at the call site, not a second definition of
 * a day hidden inside these functions.
 */
export const CODEVALANCHE_PROFILE_DAY_DEFINITION = "utc-calendar-date" as const

export const CODEVALANCHE_PROFILE_HEATMAP_WINDOW_DAYS = 274

/**
 * Widest heatmap window this engine will build. A caller that computes its
 * window from a bad date ("9999-12-31") would otherwise ask for millions of
 * cells and freeze the renderer while allocating them. Ten years is far past
 * any grid a person reads, so anything wider is a caller defect and is refused
 * with an empty window rather than served slowly.
 */
export const CODEVALANCHE_PROFILE_HEATMAP_MAX_DAYS = 3_660

/** Non-empty intensity levels; level 0 is reserved for days with no activity. */
export const CODEVALANCHE_PROFILE_HEATMAP_LEVELS = 4

/** Driver id stamped on rows whose provider is missing or blank. */
const CODEVALANCHE_PROFILE_UNKNOWN_DRIVER_ID = "unknown"

/** Model id stamped on rows whose model is missing or blank. */
const CODEVALANCHE_PROFILE_UNKNOWN_MODEL_ID = "unknown"

/**
 * One ledger line, as this engine is willing to read it.
 *
 * Deliberately structural and `unknown`-typed rather than `AiUsageEvent`: an
 * `AiUsageEvent` is assignable to it, so Lane F passes ledger reads straight
 * through, but a hand-written JSONL line that lost a field, or a row from an
 * older schema version, is also representable — and every function here stays
 * total over it instead of throwing on the caller's behalf.
 */
export type CodevalancheProfileLedgerRow = {
  readonly eventType?: unknown
  readonly createdAt?: unknown
  readonly provider?: unknown
  readonly modelId?: unknown
  readonly totalTokens?: unknown
}

export type CodevalancheProfileStats = {
  /**
   * Recorded model invocations, not user prompts. Codevalanche writes one usage row
   * per invocation, so a turn with a preflight call contributes two. Calling
   * this "messages" would be a number the ledger cannot back.
   */
  readonly totalRuns: number
  /**
   * Lifetime tokens across every provider.
   *
   * ⚠ TENSION WITH A RECORDED OWNER DECISION (2026-08-06), stated here rather
   * than hidden: `AiUsageDashboardSummary` deliberately has NO cross-provider
   * token total, because token-counting conventions differ per provider, and
   * `tests/ai-usage-cost-truth-policy.test.mts` asserts that absence. This
   * number is a personal activity magnitude for a profile card — "how much work
   * went through Codevalanche" — and it must never be used to compare providers or
   * fed into any accounting surface. The comparable
   * reading is `computeCodevalancheProfileProviderUsage`, which this total is proven
   * to equal when summed, so a reader can always split it back apart.
   */
  readonly totalTokens: number
  /** Distinct UTC dates carrying at least one admitted run. */
  readonly activeDays: number
  readonly currentStreakDays: number
  readonly longestStreakDays: number
  readonly firstActivityDate: string | null
  readonly lastActivityDate: string | null
}

export type CodevalancheProfileHeatmapCell = {
  readonly date: string
  readonly tokens: number
  readonly runs: number
  /** Runs of the day whose agent gave no token count. */
  readonly unreportedRuns?: number
}

export type CodevalancheProfileProviderTotals = Omit<CodevalancheProfileModelUsage, "modelId" | "percentOfTokens">

export type CodevalancheProfileModelUsage = {
  readonly driverId: string
  readonly modelId: string
  readonly tokens: number
  readonly runs: number
  readonly unreportedRuns?: number
  /** Share of lifetime tokens, one decimal. */
  readonly percentOfTokens: number
}

export type CodevalancheProfileTopProvider = {
  readonly driverId: string
  readonly tokens: number
  readonly runs: number
  /** Share of lifetime tokens, one decimal. */
  readonly percentOfTokens: number
}

export type CodevalancheProfilePeakDay = {
  readonly date: string
  readonly tokens: number
  readonly runs: number
}

/** A ledger row that passed admission, reduced to what the stats need. */
type AdmittedRow = {
  readonly day: string
  readonly driverId: string
  readonly modelId: string
  readonly tokens: number
}

type DayBucket = {
  tokens: number
  runs: number
}

/**
 * THE SINGLE ADMISSION DOOR. Every exported computation starts here, so no two
 * numbers on the Profile panel can ever disagree about which rows were counted.
 *
 * Three defects it prevents:
 *
 * 1. DOUBLE-COUNTED TURNS. A partition file also holds
 *    `usage_invocation_intent`, `run_usage_sealed` and `correction` records.
 *    An intent is written BEFORE the provider call for the very same
 *    invocation, so admitting it would count every turn twice and pad the run
 *    count with rows that carry no tokens.
 * 2. RUNS THAT LIVE ON NO DAY. A row whose `createdAt` cannot be read as a
 *    calendar date has no cell to sit in. Counting it in `totalRuns` while the
 *    heatmap and `activeDays` cannot place it produces a panel that says
 *    "5 runs" over an empty grid. Unplaceable rows are dropped everywhere,
 *    not just where they are inconvenient.
 * 3. A CORRUPT LINE SUBTRACTING FROM A LIFETIME TOTAL. A negative or NaN token
 *    count is floored to 0 instead of being added, so one bad line can never
 *    reduce a number the user has already seen.
 */
function admitCodevalancheProfileRows(
  rows: readonly CodevalancheProfileLedgerRow[] | null | undefined,
): AdmittedRow[] {
  if (!Array.isArray(rows)) {
    return []
  }
  const admitted: AdmittedRow[] = []
  for (const row of rows) {
    if (row === null || typeof row !== "object") {
      continue
    }
    if (row.eventType !== "usage") {
      continue
    }
    const day = readCodevalancheProfileDayKey(row.createdAt)
    if (day === null) {
      continue
    }
    admitted.push({
      day,
      driverId: readNonEmptyText(row.provider) ?? CODEVALANCHE_PROFILE_UNKNOWN_DRIVER_ID,
      modelId: readNonEmptyText(row.modelId) ?? CODEVALANCHE_PROFILE_UNKNOWN_MODEL_ID,
      tokens: readCount(row.totalTokens),
    })
  }
  return admitted
}

/**
 * Lifetime activity, streaks and boundaries.
 *
 * `today` is the caller's UTC day key. Passing it in rather than reading the
 * clock keeps this function pure and makes the streak boundary testable at an
 * exact date instead of only on the day the suite happens to run.
 */
export function computeCodevalancheProfileStats(
  rows: readonly CodevalancheProfileLedgerRow[],
  today: string,
): CodevalancheProfileStats {
  const admitted = admitCodevalancheProfileRows(rows)
  const byDay = bucketByDay(admitted)

  let totalTokens = 0
  for (const row of admitted) {
    totalTokens += row.tokens
  }

  // A day is active when a run happened on it, NOT when tokens were spent. A
  // cache hit and a failed call are both recorded runs with zero tokens, and a
  // streak that broke because the only run that day was served from cache would
  // be telling the user they did not work when they did.
  const activeDaysAsc = [...byDay.keys()].sort()
  const streaks = computeCodevalancheProfileStreaks(activeDaysAsc, today)

  return {
    totalRuns: admitted.length,
    totalTokens,
    activeDays: activeDaysAsc.length,
    currentStreakDays: streaks.current,
    longestStreakDays: streaks.longest,
    firstActivityDate: activeDaysAsc[0] ?? null,
    lastActivityDate: activeDaysAsc[activeDaysAsc.length - 1] ?? null,
  }
}

/**
 * A DENSE tokens-and-runs grid over `[fromDate, toDate]`, both inclusive.
 *
 * Dense is the whole point: a sparse series renders as a broken grid, because
 * the calendar layout derives a cell's row and column from its position in the
 * array. Every date in the window is emitted in ascending order, zero-filled
 * where nothing happened, so `toDate - fromDate + 1` cells always come back.
 *
 * Returns an empty window — never throws — for an unreadable date, an inverted
 * range, or a span past `CODEVALANCHE_PROFILE_HEATMAP_MAX_DAYS`.
 */
export function computeCodevalancheProfileHeatmap(
  rows: readonly CodevalancheProfileLedgerRow[],
  fromDate: string,
  toDate: string,
): readonly CodevalancheProfileHeatmapCell[] {
  const from = readCodevalancheProfileDayKey(fromDate)
  const to = readCodevalancheProfileDayKey(toDate)
  if (from === null || to === null || from > to) {
    return []
  }
  const span = countCodevalancheProfileDaysInclusive(from, to)
  if (span === null || span > CODEVALANCHE_PROFILE_HEATMAP_MAX_DAYS) {
    return []
  }

  // Bucketing before emitting is what makes the result order-independent: JSONL
  // append order is not sorted when writers interleave, and a reader that
  // assumed ascending rows would put a late-arriving row in the wrong cell.
  const byDay = new Map<string, DayBucket>()
  for (const row of admitCodevalancheProfileRows(rows)) {
    // A MEMORY BOUND, not the enforcement. What actually keeps out-of-window
    // rows out of the grid is the dense emit loop below, which only ever asks
    // for dates inside [from, to] — deleting this line changes nothing a caller
    // can observe (drill D12 proved it). It stays because a lifetime ledger fed
    // into a 274-day grid would otherwise build a bucket for every day in
    // history just to throw all but 274 of them away.
    if (row.day < from || row.day > to) {
      continue
    }
    addToDayBucket(byDay, row)
  }

  const cells: CodevalancheProfileHeatmapCell[] = []
  for (let offset = 0; offset < span; offset += 1) {
    const date = addCodevalancheProfileDays(from, offset)
    const bucket = byDay.get(date)
    cells.push({
      date,
      tokens: bucket?.tokens ?? 0,
      runs: bucket?.runs ?? 0,
    })
  }
  return cells
}

/**
 * Tokens and runs per provider driver, richest first.
 *
 * Sorted by tokens descending then driver id ascending. The tiebreak is not
 * cosmetic: emitting `Map` insertion order would let two providers with equal
 * tokens swap places between two reads of the same ledger, and the panel would
 * reshuffle for no reason the user can see.
 */
export function computeCodevalancheProfileProviderUsage(
  rows: readonly CodevalancheProfileLedgerRow[],
): readonly CodevalancheProfileProviderTotals[] {
  const byDriver = new Map<string, DayBucket>()
  for (const row of admitCodevalancheProfileRows(rows)) {
    const existing = byDriver.get(row.driverId)
    if (existing) {
      existing.tokens += row.tokens
      existing.runs += 1
    } else {
      byDriver.set(row.driverId, { tokens: row.tokens, runs: 1 })
    }
  }
  return [...byDriver.entries()]
    .map(([driverId, bucket]) => ({
      driverId,
      tokens: bucket.tokens,
      runs: bucket.runs,
    }))
    .sort((left, right) => right.tokens - left.tokens || left.driverId.localeCompare(right.driverId))
}

/**
 * Tokens and runs per driver+model pair, richest first, with each pair's share
 * of lifetime tokens. Percent is a share of ALL counted tokens, unknown driver
 * and unknown model included, so the list sums to ~100 and never quietly hides
 * a slice the user paid for.
 */
export function computeCodevalancheProfileModelUsage(
  rows: readonly CodevalancheProfileLedgerRow[],
): readonly CodevalancheProfileModelUsage[] {
  const admitted = admitCodevalancheProfileRows(rows)
  let lifetimeTokens = 0
  const byPair = new Map<string, { driverId: string; modelId: string } & DayBucket>()
  for (const row of admitted) {
    lifetimeTokens += row.tokens
    const key = `${row.driverId}\u0000${row.modelId}`
    const existing = byPair.get(key)
    if (existing) {
      existing.tokens += row.tokens
      existing.runs += 1
    } else {
      byPair.set(key, { driverId: row.driverId, modelId: row.modelId, tokens: row.tokens, runs: 1 })
    }
  }
  return [...byPair.values()]
    .map((entry) => ({
      driverId: entry.driverId,
      modelId: entry.modelId,
      tokens: entry.tokens,
      runs: entry.runs,
      percentOfTokens: percentOneDecimal(entry.tokens, lifetimeTokens),
    }))
    .sort((left, right) =>
      right.tokens - left.tokens ||
      left.driverId.localeCompare(right.driverId) ||
      left.modelId.localeCompare(right.modelId))
}

/**
 * The provider that processed the most tokens, with its share.
 *
 * Ranked by tokens rather than by run count on purpose: one heavy run is more
 * work than many tiny ones, and ranking by runs would crown whichever provider
 * happens to serve the cheapest calls. Returns `null` when no admitted row
 * carried a token — a ledger of pure cache hits has no top provider, and
 * naming one anyway would invent a fact.
 */
export function computeCodevalancheProfileTopProvider(
  rows: readonly CodevalancheProfileLedgerRow[],
): CodevalancheProfileTopProvider | null {
  const usage = computeCodevalancheProfileProviderUsage(rows)
  const top = usage[0]
  if (!top || top.tokens <= 0) {
    return null
  }
  let lifetimeTokens = 0
  for (const entry of usage) {
    lifetimeTokens += entry.tokens
  }
  return {
    driverId: top.driverId,
    tokens: top.tokens,
    runs: top.runs,
    percentOfTokens: percentOneDecimal(top.tokens, lifetimeTokens),
  }
}

/**
 * The single heaviest day by tokens. Ties resolve to the EARLIER date so the
 * answer does not depend on ledger append order, which is not sorted.
 */
export function computeCodevalancheProfilePeakDay(
  rows: readonly CodevalancheProfileLedgerRow[],
): CodevalancheProfilePeakDay | null {
  const byDay = bucketByDay(admitCodevalancheProfileRows(rows))
  let peak: CodevalancheProfilePeakDay | null = null
  for (const [date, bucket] of byDay) {
    if (bucket.tokens <= 0) {
      continue
    }
    if (peak === null || bucket.tokens > peak.tokens || (bucket.tokens === peak.tokens && date < peak.date)) {
      peak = { date, tokens: bucket.tokens, runs: bucket.runs }
    }
  }
  return peak
}

/**
 * Current and longest streak over an ascending list of distinct active days.
 *
 *
 * The boundary rule is the load-bearing part and it differs between the two
 * numbers: the CURRENT streak anchors on today when today is active, otherwise
 * on yesterday. A user who worked every day through yesterday and has not
 * started today still has a live streak — they have the rest of today to extend
 * it — and resetting them to 0 at midnight is the classic bug this rule exists
 * to prevent. Two empty days in a row is a real break.
 *
 * The LONGEST streak scans the entire history, so a long-finished run is still
 * found once the current one is short or zero.
 */
export function computeCodevalancheProfileStreaks(
  activeDaysAsc: readonly string[],
  today: string,
): { readonly current: number; readonly longest: number } {
  if (!Array.isArray(activeDaysAsc) || activeDaysAsc.length === 0) {
    return { current: 0, longest: 0 }
  }
  let longest = 0
  let run = 0
  let previous: string | null = null
  for (const day of activeDaysAsc) {
    run = previous !== null && addCodevalancheProfileDays(previous, 1) === day ? run + 1 : 1
    longest = Math.max(longest, run)
    previous = day
  }
  const todayKey = readCodevalancheProfileDayKey(today)
  if (todayKey === null) {
    return { current: 0, longest }
  }
  const active = new Set(activeDaysAsc)
  const yesterday = addCodevalancheProfileDays(todayKey, -1)
  let cursor = active.has(todayKey) ? todayKey : active.has(yesterday) ? yesterday : null
  let current = 0
  while (cursor !== null && active.has(cursor)) {
    current += 1
    cursor = addCodevalancheProfileDays(cursor, -1)
  }
  return { current, longest }
}

/**
 * Intensity level 0..4 for one day, ranked against the distribution of active
 * days rather than against the window maximum.
 *
 * collapses on skewed data — token counts routinely span orders of magnitude,
 * so a single spike day drops every other day below 25% of the max and flattens
 * the whole grid to level 1. Ranking spreads active days across all four levels
 * regardless of scale, and ties share a level.
 *
 * `sortedActiveTokens` must be the ascending counts of the window's ACTIVE days
 * only; an unsorted array yields a meaningless rank, never a throw.
 */
export function codevalancheProfileHeatmapIntensity(
  count: number,
  sortedActiveTokens: readonly number[],
): number {
  if (!Number.isFinite(count) || count <= 0) return 0
  if (!Array.isArray(sortedActiveTokens) || sortedActiveTokens.length === 0) return 0
  // Binary search for how many entries are <= count.
  let low = 0
  let high = sortedActiveTokens.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if ((sortedActiveTokens[mid] as number) <= count) low = mid + 1
    else high = mid
  }
  const levels = CODEVALANCHE_PROFILE_HEATMAP_LEVELS
  const level = Math.ceil((low * levels) / sortedActiveTokens.length)
  return Math.min(levels, Math.max(1, level))
}

/** Ascending token counts of the active cells, ready for the ranked intensity. */
export function codevalancheProfileHeatmapDistribution(
  cells: readonly CodevalancheProfileHeatmapCell[],
): readonly number[] {
  if (!Array.isArray(cells)) {
    return []
  }
  return cells
    .map((cell) => (Number.isFinite(cell?.tokens) ? cell.tokens : 0))
    .filter((tokens) => tokens > 0)
    .sort((left, right) => left - right)
}

/**
 * Compact count for a card: "17bn", "538m", "1.2k", "42".
 *
 * and 999.999 rounds to 1000. Here a scaled value that rounds up to 1000 is
 * promoted to the next unit, so 999_999 reads "1m".
 *
 * Non-finite input renders as an em dash rather than "NaN": a profile card is
 * read by a person, and "NaN tokens" looks like a broken product where "—"
 * correctly says the number is not available.
 */
export function formatCompactCount(value: number): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—"
  const magnitude = Math.abs(value)
  if (magnitude < 1000) return String(Math.round(value) || 0)
  let unitIndex = COMPACT_UNITS.findIndex((unit) => unit.threshold <= magnitude)
  if (unitIndex < 0) unitIndex = COMPACT_UNITS.length - 1
  if (unitIndex > 0 && Math.abs(roundOneDecimal(value / COMPACT_UNITS[unitIndex]!.threshold)) >= 1000) {
    unitIndex -= 1
  }
  const unit = COMPACT_UNITS[unitIndex]!
  return `${trimTrailingZero(value / unit.threshold)}${unit.suffix}`
}

export function formatCodevalancheProfileDays(value: number): string {
  if (!Number.isFinite(value)) return "—"
  const days = Math.round(value)
  return days === 1 ? "1 day" : `${days} days`
}

/**
 * Shift a `YYYY-MM-DD` key by whole days, in UTC.
 *
 * Arithmetic runs on the UTC epoch, never on a local `Date`, so the 23-hour and
 * 25-hour days a DST transition creates cannot make this emit a duplicate date
 * or skip one. Unreadable input or a non-finite delta returns the input
 * unchanged rather than throwing, because this runs inside the streak walk.
 */
export function addCodevalancheProfileDays(day: string, delta: number): string {
  const key = readCodevalancheProfileDayKey(day)
  if (key === null || !Number.isFinite(delta)) {
    return day
  }
  const shifted = new Date(utcMillisOfDayKey(key) + Math.trunc(delta) * MILLIS_PER_DAY)
  return shifted.toISOString().slice(0, 10)
}

/**
 * The UTC day key of a value, or `null` when it cannot be read as one.
 *
 * Accepts a full ISO instant (the ledger's `createdAt`) or a bare day key. The
 * calendar round-trip is what rejects "2026-02-30": the regex alone would let
 * it through and `Date.UTC` would silently roll it to March 2nd, putting a run
 * on a day the user never worked.
 */
export function readCodevalancheProfileDayKey(value: unknown): string | null {
  if (typeof value !== "string") {
    return null
  }
  const day = value.slice(0, 10)
  if (!DAY_KEY_PATTERN.test(day)) {
    return null
  }
  const millis = utcMillisOfDayKey(day)
  if (!Number.isFinite(millis)) {
    return null
  }
  return new Date(millis).toISOString().slice(0, 10) === day ? day : null
}

/** Inclusive day span between two day keys, or `null` if either is unreadable. */
export function countCodevalancheProfileDaysInclusive(fromDay: string, toDay: string): number | null {
  const from = readCodevalancheProfileDayKey(fromDay)
  const to = readCodevalancheProfileDayKey(toDay)
  if (from === null || to === null) {
    return null
  }
  return Math.round((utcMillisOfDayKey(to) - utcMillisOfDayKey(from)) / MILLIS_PER_DAY) + 1
}

const MILLIS_PER_DAY = 86_400_000

const DAY_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

const COMPACT_UNITS = [
  { threshold: 1_000_000_000, suffix: "bn" },
  { threshold: 1_000_000, suffix: "m" },
  { threshold: 1_000, suffix: "k" },
] as const

function bucketByDay(admitted: readonly AdmittedRow[]): Map<string, DayBucket> {
  const byDay = new Map<string, DayBucket>()
  for (const row of admitted) {
    addToDayBucket(byDay, row)
  }
  return byDay
}

function addToDayBucket(byDay: Map<string, DayBucket>, row: AdmittedRow): void {
  const existing = byDay.get(row.day)
  if (existing) {
    existing.tokens += row.tokens
    existing.runs += 1
    return
  }
  byDay.set(row.day, { tokens: row.tokens, runs: 1 })
}

function utcMillisOfDayKey(day: string): number {
  const year = Number(day.slice(0, 4))
  const month = Number(day.slice(5, 7))
  const date = Number(day.slice(8, 10))
  return Date.UTC(year, month - 1, date)
}

function readNonEmptyText(value: unknown): string | null {
  if (typeof value !== "string") {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * A count the stats may add. Anything that is not a finite number, and anything
 * negative, becomes 0 — a corrupt line must never be able to SUBTRACT from a
 * lifetime total the user has already read.
 */
function readCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0
  }
  return Math.floor(value)
}

function percentOneDecimal(part: number, total: number): number {
  return total > 0 ? roundOneDecimal((part / total) * 100) : 0
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10
}

function trimTrailingZero(value: number): string {
  const rounded = roundOneDecimal(value)
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}
