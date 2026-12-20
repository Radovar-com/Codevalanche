/**
 * Settings ▸ Browser ▸ Browsing history, decided without React: which rows a
 * search keeps, which day each visit belongs to, how much of a day is shown,
 * and what a selection holds.
 *
 * WHAT THE STORE KNOWS, AND NOTHING MORE. `browser-history.json` keeps ONE
 * entry per (project, address): its page title (often empty, see below), the
 * time of its LATEST visit, a visit count and who ever opened it (`openedBy`:
 * the person, the agent, or both). So a page appears once, under the day it was
 * last opened, and answers the filter of everyone who opened it; an entry
 * written before `openedBy` existed is the person's. There is no favicon, so
 * every row draws a plain globe rather than guessing one.
 *
 * Days are this computer's calendar days, the same zone the times are written
 * in (the Settings presentation never pins another zone).
 */

// Relative, with explicit extensions: this module is imported directly by
// `node --test`, which has no `@/` alias to resolve.
import { normalizeConversationSearchNeedle } from "../../../../lib/codevalanche/workspace/workspaceConversationSearchText.ts"
import type { CodevalancheDesktopBrowserHistoryEntry } from "../../../../lib/desktop/codevalancheDesktopBrowserDataStore.ts"
import { readCodevalancheDesktopBrowserHistoryOpenedBy } from "../../../../lib/desktop/codevalancheDesktopBrowserHistoryOrigin.ts"

/** Rows a day shows before "Show more", and how many each press adds. */
export const CODEVALANCHE_BROWSER_HISTORY_DAY_PAGE_SIZE = 25

/** Who opened the pages the list shows (owner, 12 Oct 2026): everyone, the agent, or the person. */
export type CodevalancheBrowserHistoryOriginFilter = "all" | "agent" | "person"

export const CODEVALANCHE_BROWSER_HISTORY_ORIGIN_FILTERS: readonly CodevalancheBrowserHistoryOriginFilter[] = Object.freeze(["all", "agent", "person"])

export type CodevalancheBrowserHistoryRow = {
  readonly key: string
  readonly entry: CodevalancheDesktopBrowserHistoryEntry
  /** The page title, or the address without its scheme when none was recorded. */
  readonly title: string
  /** Host and port, without a leading `www.`. */
  readonly host: string
  /** The agent opened this page at least once: the row wears an "Agent" mark. */
  readonly openedByAgent: boolean
}

export type CodevalancheBrowserHistoryDay = {
  /** `YYYY-MM-DD` in this computer's zone. */
  readonly dayKey: string
  /** The day's newest visit: what its label is written from. */
  readonly latestVisitedAt: string
  /** Newest first. */
  readonly rows: readonly CodevalancheBrowserHistoryRow[]
}

/** One entry per (project, address) in the store, so this is its identity. */
export function codevalancheBrowserHistoryEntryKey(entry: Pick<CodevalancheDesktopBrowserHistoryEntry, "workspaceId" | "url">): string {
  return `${entry.workspaceId}\n${entry.url}`
}

export function readCodevalancheBrowserHistoryHost(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./iu, "")
  } catch {
    return ""
  }
}

function readAddressWithoutScheme(url: string): string {
  const bare = url.replace(/^https?:\/\//iu, "")
  // "localhost:5173/" reads as "localhost:5173"; a deeper path keeps its slash.
  return bare.endsWith("/") && bare.indexOf("/") === bare.length - 1 ? bare.slice(0, -1) : bare
}

export function describeCodevalancheBrowserHistoryEntry(entry: CodevalancheDesktopBrowserHistoryEntry): CodevalancheBrowserHistoryRow {
  return {
    key: codevalancheBrowserHistoryEntryKey(entry),
    entry,
    title: entry.title.trim() || readAddressWithoutScheme(entry.url),
    host: readCodevalancheBrowserHistoryHost(entry.url),
    openedByAgent: readCodevalancheDesktopBrowserHistoryOpenedBy(entry).includes("agent"),
  }
}

/** Whether a row answers a filter. A page both opened answers both; an older entry is the person's. */
export function matchesCodevalancheBrowserHistoryOrigin(
  row: CodevalancheBrowserHistoryRow,
  origin: CodevalancheBrowserHistoryOriginFilter,
): boolean {
  return origin === "all" || readCodevalancheDesktopBrowserHistoryOpenedBy(row.entry).includes(origin)
}

/** This computer's calendar day of a visit, or null for a time that does not parse. */
export function readCodevalancheBrowserHistoryLocalDayKey(visitedAt: string): string | null {
  const time = Date.parse(visitedAt)
  if (Number.isNaN(time)) return null
  const date = new Date(time)
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${date.getFullYear()}-${month}-${day}`
}

/**
 * Whether a row answers a search. Case and accents are ignored, the same rule
 * Settings search uses; the title, the whole address and the host all count.
 */
function matchesCodevalancheBrowserHistoryQuery(row: CodevalancheBrowserHistoryRow, query: string): boolean {
  const needle = normalizeConversationSearchNeedle(query)
  if (!needle) return true
  return normalizeConversationSearchNeedle(`${row.title} ${row.entry.url} ${row.host}`).includes(needle)
}

/**
 * The whole history, searched and filtered by who opened it, then grouped by
 * day: newest day first, and the newest visit first inside each day. Both run
 * over every entry the store returned, never over the rows a day happens to
 * be showing.
 */
export function buildCodevalancheBrowserHistoryDays(
  entries: readonly CodevalancheDesktopBrowserHistoryEntry[],
  options: {
    readonly query?: string
    readonly origin?: CodevalancheBrowserHistoryOriginFilter
    readonly dayKeyOf?: (visitedAt: string) => string | null
  } = {},
): CodevalancheBrowserHistoryDay[] {
  const dayKeyOf = options.dayKeyOf ?? readCodevalancheBrowserHistoryLocalDayKey
  const query = options.query ?? ""
  const origin = options.origin ?? "all"
  const byDay = new Map<string, { rows: CodevalancheBrowserHistoryRow[]; times: number[] }>()
  for (const entry of entries) {
    const time = Date.parse(entry.visitedAt)
    const dayKey = Number.isNaN(time) ? null : dayKeyOf(entry.visitedAt)
    if (!dayKey) continue
    const row = describeCodevalancheBrowserHistoryEntry(entry)
    if (!matchesCodevalancheBrowserHistoryQuery(row, query) || !matchesCodevalancheBrowserHistoryOrigin(row, origin)) continue
    const day = byDay.get(dayKey) ?? { rows: [], times: [] }
    day.rows.push(row)
    day.times.push(time)
    byDay.set(dayKey, day)
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .map(([dayKey, day]) => {
      const rows = day.rows
        .map((row, index) => ({ row, time: day.times[index]! }))
        .sort((a, b) => b.time - a.time)
        .map(({ row }) => row)
      return { dayKey, latestVisitedAt: rows[0]!.entry.visitedAt, rows }
    })
}

/** The rows a day shows when `shown` of them are allowed, and how many wait behind "Show more". */
export function sliceCodevalancheBrowserHistoryDay(
  day: CodevalancheBrowserHistoryDay,
  shown: number = CODEVALANCHE_BROWSER_HISTORY_DAY_PAGE_SIZE,
): { readonly rows: readonly CodevalancheBrowserHistoryRow[]; readonly hiddenCount: number } {
  const limit = Math.max(0, Math.floor(shown))
  return { rows: day.rows.slice(0, limit), hiddenCount: Math.max(0, day.rows.length - limit) }
}

/**
 * Open or closed. The newest day starts open and older days closed; while a
 * search is typed or a filter narrows the list (`searching`), every matching
 * day starts open, so a hit is never hidden behind a closed card. A press
 * flips that starting state for one day.
 */
export function isCodevalancheBrowserHistoryDayExpanded(input: {
  readonly index: number
  readonly dayKey: string
  readonly searching: boolean
  readonly toggledDayKeys: ReadonlySet<string>
}): boolean {
  const initiallyOpen = input.index === 0 || input.searching
  return input.toggledDayKeys.has(input.dayKey) ? !initiallyOpen : initiallyOpen
}

/** Adds a key that is absent, removes one that is present: a row's selection, or a day's open/closed flip. */
export function toggleCodevalancheBrowserHistoryKey(keys: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(keys)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}

/** Selects or clears every row of a day, including the rows "Show more" has not revealed yet. */
export function setCodevalancheBrowserHistoryDaySelection(
  selected: ReadonlySet<string>,
  day: CodevalancheBrowserHistoryDay,
  on: boolean,
): Set<string> {
  const next = new Set(selected)
  for (const row of day.rows) {
    if (on) next.add(row.key)
    else next.delete(row.key)
  }
  return next
}

export function isCodevalancheBrowserHistoryDaySelected(selected: ReadonlySet<string>, day: CodevalancheBrowserHistoryDay): boolean {
  return day.rows.length > 0 && day.rows.every((row) => selected.has(row.key))
}

/** The entries a selection names that are still in the history, in history order. */
export function readCodevalancheBrowserHistorySelection(
  entries: readonly CodevalancheDesktopBrowserHistoryEntry[],
  selected: ReadonlySet<string>,
): CodevalancheDesktopBrowserHistoryEntry[] {
  return entries.filter((entry) => selected.has(codevalancheBrowserHistoryEntryKey(entry)))
}
