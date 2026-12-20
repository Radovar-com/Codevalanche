/**
 * Who opened a page of the built-in browser's history: the person, or the
 * agent (owner, 12 Oct 2026: the history is filtered All / Agent / Person).
 *
 * The store keeps ONE entry per (project, address), so one entry can have been
 * opened by both. It keeps the SET of who ever opened it, `openedBy`, and the
 * page then answers both filters. An entry written before this field existed
 * has none and counts as the person's: until then only the person's own
 * navigation was recorded by name, and guessing "agent" for it would be a
 * claim the file cannot back.
 *
 * Client-safe on purpose (no node imports): the store, the Browser panel's
 * optimistic rows and the Settings history page all read the same rule.
 */

export type CodevalancheDesktopBrowserHistoryOrigin = "person" | "agent"

/** Canonical order; a stored set is always written in this order. */
const CODEVALANCHE_DESKTOP_BROWSER_HISTORY_ORIGINS: readonly CodevalancheDesktopBrowserHistoryOrigin[] = Object.freeze(["person", "agent"])

/**
 * A stored `openedBy` read from unknown: the known origins it names, once
 * each, in canonical order. Null when it names none (absent, not a list, or
 * only unknown values): the entry then reads as the person's.
 */
function sanitizeCodevalancheDesktopBrowserHistoryOpenedBy(value: unknown): CodevalancheDesktopBrowserHistoryOrigin[] | null {
  if (!Array.isArray(value)) return null
  const named = CODEVALANCHE_DESKTOP_BROWSER_HISTORY_ORIGINS.filter((origin) => value.includes(origin))
  return named.length > 0 ? named : null
}

/** Who opened an entry, as the filters read it. No field (an older entry) is the person's. */
export function readCodevalancheDesktopBrowserHistoryOpenedBy(
  entry: { readonly openedBy?: readonly unknown[] | null } | null | undefined,
): CodevalancheDesktopBrowserHistoryOrigin[] {
  return sanitizeCodevalancheDesktopBrowserHistoryOpenedBy(entry?.openedBy) ?? ["person"]
}

/**
 * The set after one more visit: a new page is opened by whoever opened it; a
 * known page keeps everyone who opened it before (an older entry without the
 * field counts as the person) and gains this visit's origin.
 */
export function mergeCodevalancheDesktopBrowserHistoryOpenedBy(
  previous: { readonly openedBy?: readonly unknown[] | null } | null | undefined,
  origin: CodevalancheDesktopBrowserHistoryOrigin,
): CodevalancheDesktopBrowserHistoryOrigin[] {
  const known = previous ? readCodevalancheDesktopBrowserHistoryOpenedBy(previous) : []
  return CODEVALANCHE_DESKTOP_BROWSER_HISTORY_ORIGINS.filter((candidate) => candidate === origin || known.includes(candidate))
}
