/**
 * Per-workspace recent history for Codevalanche's in-app user browser, persisted
 * in localStorage.
 *
 * THE DEFECT THIS PREVENTS. localStorage is attacker-adjacent state: any
 * past bug, devtools session, or schema change can leave a corrupt value
 * under our key. Code that trusts it crashes the address bar on the NEXT
 * launch - the worst kind of persistence bug, reproducible only on the
 * machine that has the bad value. So every read here re-validates from
 * unknown: malformed JSON, non-arrays, and entries without string url/title
 * are dropped, blank urls (including the legacy "about:blank" spelling) are
 * dropped, duplicates collapse, and nothing in this module ever throws -
 * absent storage (server render, sandboxed webview) and quota errors degrade
 * to an empty or unpersisted list, never to an exception.
 *
 * normalized url, capped at CODEVALANCHE_USER_BROWSER_HISTORY_LIMIT. Blank
 * navigations are never recorded - a "home" visit is not history. A record
 * call that changes nothing returns the previous list identity-equal and
 * skips the storage write.
 *
 */

import type { CodevalancheUserBrowserHistoryEntry } from "../../../lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import {
  readRenamedWebStorageValue,
  resolveCodevalancheLegacyWebStorageKey,
} from "../../../lib/ui/codevalancheRenamedWebStorage.ts"

export const CODEVALANCHE_USER_BROWSER_HISTORY_LIMIT = 12

export const CODEVALANCHE_USER_BROWSER_HISTORY_STORAGE_KEY_PREFIX = "codevalanche-user-browser-history:v1:"

/** Minimal storage seam so tests (and non-DOM hosts) can inject their own. */
export type CodevalancheUserBrowserHistoryStorage = {
  getItem: (name: string) => string | null
  setItem: (name: string, value: string) => void
  /** Audit N2: used only to forget history; absent seams forget by overwriting. */
  removeItem?: (name: string) => void
  key?: (index: number) => string | null
  readonly length?: number
}

/**
 * Reads globalThis.localStorage defensively: the global is absent in server
 * renders and plain Node, and ACCESSING it can throw in browsers that block
 * storage. Both cases resolve to null, meaning "history does not persist
 * here" - never an exception.
 */
function resolveDefaultCodevalancheUserBrowserHistoryStorage(): CodevalancheUserBrowserHistoryStorage | null {
  try {
    const candidate = (globalThis as { localStorage?: CodevalancheUserBrowserHistoryStorage })
      .localStorage
    return candidate ?? null
  } catch {
    return null
  }
}

function codevalancheUserBrowserHistoryStorageKey(workspaceId: string): string {
  return `${CODEVALANCHE_USER_BROWSER_HISTORY_STORAGE_KEY_PREFIX}${workspaceId}`
}

/** Blank spellings ("", whitespace, about:blank) normalize to "": unrecordable. */
function normalizeCodevalancheUserBrowserHistoryUrl(url: string): string {
  const trimmed = url.trim()
  return trimmed === "about:blank" ? "" : trimmed
}

function sanitizeCodevalancheUserBrowserHistoryEntry(
  rawEntry: unknown,
): CodevalancheUserBrowserHistoryEntry | null {
  if (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry)) return null
  const { url, title } = rawEntry as { url?: unknown; title?: unknown }
  if (typeof url !== "string" || typeof title !== "string") return null
  const cleanUrl = normalizeCodevalancheUserBrowserHistoryUrl(url)
  return cleanUrl ? { url: cleanUrl, title } : null
}

function sameCodevalancheUserBrowserHistoryEntries(
  previousEntries: readonly CodevalancheUserBrowserHistoryEntry[],
  nextEntries: readonly CodevalancheUserBrowserHistoryEntry[],
): boolean {
  return (
    previousEntries.length === nextEntries.length &&
    previousEntries.every((entry, index) => {
      const other = nextEntries[index]
      return other !== undefined && entry.url === other.url && entry.title === other.title
    })
  )
}

/**
 * Reads the workspace's recent history, sanitizing on the way in. Malformed
 * storage of any shape yields [] (or the salvageable valid entries), never a
 * throw.
 */
export function readCodevalancheUserBrowserHistory(
  workspaceId: string,
  storage: CodevalancheUserBrowserHistoryStorage | null = resolveDefaultCodevalancheUserBrowserHistoryStorage(),
): CodevalancheUserBrowserHistoryEntry[] {
  return readRenamedWebStorageValue({
    storage,
    key: codevalancheUserBrowserHistoryStorageKey(workspaceId),
    validate: parseCodevalancheUserBrowserHistory,
  }) ?? []
}

/** `null` means "not a history document"; the caller substitutes an empty list. */
function parseCodevalancheUserBrowserHistory(
  rawValue: string,
): CodevalancheUserBrowserHistoryEntry[] | null {
  let decoded: unknown
  try {
    decoded = JSON.parse(rawValue)
  } catch {
    return null
  }
  if (!Array.isArray(decoded)) return null
  const entries: CodevalancheUserBrowserHistoryEntry[] = []
  const seen = new Set<string>()
  for (const item of decoded) {
    if (entries.length >= CODEVALANCHE_USER_BROWSER_HISTORY_LIMIT) break
    const entry = sanitizeCodevalancheUserBrowserHistoryEntry(item)
    if (!entry || seen.has(entry.url)) continue
    seen.add(entry.url)
    entries.push(entry)
  }
  return entries
}

/**
 * Upserts one visit: the entry moves to the front (deduped by normalized
 * url), the list caps at CODEVALANCHE_USER_BROWSER_HISTORY_LIMIT, and the result
 * is persisted. Blank urls are never recorded. Returns the new list; when
 * nothing changed the previous list comes back identity-equal and no write
 * happens. A failing storage write (quota, private mode) is swallowed - the
 * returned list is still correct for this session.
 */
export function recordCodevalancheUserBrowserHistoryEntry(
  workspaceId: string,
  entry: CodevalancheUserBrowserHistoryEntry,
  storage: CodevalancheUserBrowserHistoryStorage | null = resolveDefaultCodevalancheUserBrowserHistoryStorage(),
): CodevalancheUserBrowserHistoryEntry[] {
  const current = readCodevalancheUserBrowserHistory(workspaceId, storage)
  const url = normalizeCodevalancheUserBrowserHistoryUrl(entry.url)
  if (!url) return current
  const next = [
    { url, title: entry.title },
    ...current.filter((existing) => existing.url !== url),
  ].slice(0, CODEVALANCHE_USER_BROWSER_HISTORY_LIMIT)
  if (sameCodevalancheUserBrowserHistoryEntries(current, next)) return current
  try {
    storage?.setItem(codevalancheUserBrowserHistoryStorageKey(workspaceId), JSON.stringify(next))
  } catch {
    // Quota or blocked storage: the in-memory list is still right for this session.
  }
  return next
}

/**
 * Audit N2 (Astra, 25 Sep 2026): the one place history is forgotten.
 *
 * Visits live in three copies: the server's history, this per-project list,
 * and the open browser panel's copy of the server rows. Clear and Remove used
 * to empty only the server's, and the address bar merged the other two back
 * into its suggestions. After the server confirms, callers forget here: the
 * local lists go (one project, or every project for Clear browsing data), and
 * the mounted panel hears the event and drops its rows.
 */
export const CODEVALANCHE_USER_BROWSER_HISTORY_FORGOTTEN_EVENT = "codevalanche:user-browser-history-forgotten"

export type CodevalancheUserBrowserHistoryForgotten = {
  /** null: every project. */
  workspaceId: string | null
  /** null: every address. */
  url: string | null
}

export function forgetCodevalancheUserBrowserHistory(
  scope: { workspaceId?: string | null; url?: string | null },
  storage: CodevalancheUserBrowserHistoryStorage | null = resolveDefaultCodevalancheUserBrowserHistoryStorage(),
  target: EventTarget | null = typeof window === "undefined" ? null : window,
): void {
  const detail: CodevalancheUserBrowserHistoryForgotten = {
    workspaceId: scope.workspaceId?.trim() || null,
    url: scope.url ? normalizeCodevalancheUserBrowserHistoryUrl(scope.url) || null : null,
  }
  if (storage) {
    try {
      const keys = detail.workspaceId
        ? [codevalancheUserBrowserHistoryStorageKey(detail.workspaceId)]
        : listCodevalancheUserBrowserHistoryStorageKeys(storage)
      for (const key of keys) {
        const legacyKey = resolveCodevalancheLegacyWebStorageKey(key)
        if (detail.url) {
          const workspaceId = key.slice(CODEVALANCHE_USER_BROWSER_HISTORY_STORAGE_KEY_PREFIX.length)
          const entries = readCodevalancheUserBrowserHistory(workspaceId, storage)
          const kept = entries.filter((entry) => entry.url !== detail.url)
          if (kept.length !== entries.length) storage.setItem(key, JSON.stringify(kept))
        } else {
          forgetCodevalancheUserBrowserHistoryStorageKey(storage, key)
        }
        if (legacyKey) forgetCodevalancheUserBrowserHistoryStorageKey(storage, legacyKey)
      }
    } catch {
      // Blocked storage: nothing persisted here to forget.
    }
  }
  try {
    target?.dispatchEvent(new CustomEvent(CODEVALANCHE_USER_BROWSER_HISTORY_FORGOTTEN_EVENT, { detail }))
  } catch {
    // No event support in this host; the next read of the panel is the fallback.
  }
}

function listCodevalancheUserBrowserHistoryStorageKeys(storage: CodevalancheUserBrowserHistoryStorage): string[] {
  if (!storage.key || typeof storage.length !== "number") return []
  const keys = new Set<string>()
  const legacyPrefix = resolveCodevalancheLegacyWebStorageKey(CODEVALANCHE_USER_BROWSER_HISTORY_STORAGE_KEY_PREFIX)
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (key?.startsWith(CODEVALANCHE_USER_BROWSER_HISTORY_STORAGE_KEY_PREFIX)) keys.add(key)
    else if (key && legacyPrefix && key.startsWith(legacyPrefix)) {
      keys.add(`${CODEVALANCHE_USER_BROWSER_HISTORY_STORAGE_KEY_PREFIX}${key.slice(legacyPrefix.length)}`)
    }
  }
  return [...keys]
}

function forgetCodevalancheUserBrowserHistoryStorageKey(
  storage: CodevalancheUserBrowserHistoryStorage,
  key: string,
): void {
  if (storage.removeItem) storage.removeItem(key)
  else storage.setItem(key, "[]")
}
