/**
 * Address-bar input normalization and suggestions for Codevalanche's in-app user
 * browser.
 *
 * THE DEFECT THIS PREVENTS. An address bar that feeds raw text into a
 * webview breaks two ways. Typed non-URLs ("react docs") become failed
 * navigations instead of searches, so the bar feels broken compared to every
 * real browser. And typed pseudo-URLs are worse: `javascript:alert(1)` or a
 * bare `data:` payload would reach the guest as a navigation. The normalizer
 * below allow-lists exactly four schemes (http, https, about, file); every
 * other input either earns a scheme through browser-style heuristics or is
 * demoted to a web search, so scheme smuggling through the address bar dies
 * here in pure logic, not in the webview.
 *
 * Suggestion honesty: the list never invents targets. Entry one is always
 * what pressing Enter would do (labeled "search" when it is a search, so the
 * user is never surprised by where Enter goes), followed only by real open
 * tabs (never the active one - suggesting where you already are is noise)
 * and real history. Deduped by url, capped at 6.
 *
 */

import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type {
  CodevalancheUserBrowserHistoryEntry,
  CodevalancheUserBrowserSuggestion,
  CodevalancheUserBrowserTab,
} from "../../../lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import type { CodevalancheDesktopBrowserHistoryEntry } from "../../../lib/desktop/codevalancheDesktopBrowserDataStore.ts"

/** Durable server rows win; local-only visits remain available until persisted. */
export function mergeCodevalancheUserBrowserSuggestionHistory(
  local: readonly CodevalancheUserBrowserHistoryEntry[],
  server: readonly CodevalancheDesktopBrowserHistoryEntry[],
): CodevalancheUserBrowserHistoryEntry[] {
  const merged = server.map((entry) => ({ url: entry.url, title: entry.title }))
  const seen = new Set(merged.map((entry) => entry.url))
  for (const entry of local) {
    if (seen.has(entry.url)) continue
    seen.add(entry.url)
    merged.push(entry)
  }
  return merged
}

export const CODEVALANCHE_USER_BROWSER_SEARCH_URL_PREFIX = "https://www.google.com/search?q="

export const CODEVALANCHE_USER_BROWSER_SUGGESTION_LIMIT = 6

function toSearchUrl(text: string): string {
  return `${CODEVALANCHE_USER_BROWSER_SEARCH_URL_PREFIX}${encodeURIComponent(text)}`
}

function isProbablyAddress(value: string): boolean {
  const lowered = value.toLowerCase()
  if (lowered.includes(".")) return true
  return ["localhost", "127.0.0.1", "0.0.0.0", "[::1]"].some((host) => lowered.startsWith(host))
}

/**
 * Normalizes typed address-bar text into a navigable target.
 *
 * - Empty input maps to "" - Codevalanche's blank new-tab home (the one deliberate
 *   contract spells blank as the empty string).
 * - An explicit http/https/about/file URL is kept as parsed.
 * - Any other parseable scheme (javascript:, data:, mailto:, ...) is NOT
 *   trusted and falls through to the heuristics below.
 * - Text with a space becomes a web search.
 * - Bare host/path input earns https://, or http:// for local hosts
 *   (localhost, 127.0.0.1, 0.0.0.0, [::1]) where https would just fail.
 * - Everything else becomes a web search.
 */
export function normalizeCodevalancheUserBrowserAddressInput(raw: string): string {
  const text = raw.trim()
  if (!text) return ""
  try {
    const parsed = new URL(text)
    if (["http:", "https:", "about:", "file:"].includes(parsed.protocol)) return parsed.toString()
  } catch {
    // Not an absolute URL; fall through to the heuristics.
  }
  if (text.includes(" ")) return toSearchUrl(text)
  if (isProbablyAddress(text)) {
    const lowered = text.toLowerCase()
    const isLocal = ["localhost", "127.0.0.1", "0.0.0.0", "[::1]"].some((host) => lowered.startsWith(host))
    try {
      return new URL(`${isLocal ? "http" : "https"}://${text}`).toString()
    } catch {
      return toSearchUrl(text)
    }
  }
  return toSearchUrl(text)
}

export type CodevalancheUserBrowserSuggestionsInput = {
  readonly query: string
  readonly tabs: readonly CodevalancheUserBrowserTab[]
  readonly activeTabId: string | null
  readonly recentHistory: readonly CodevalancheUserBrowserHistoryEntry[]
}

function foldQuery(value: string): string {
  return value.trim().toLowerCase()
}

/** Blank targets ("" and the legacy about:blank spelling) are unsuggestable. */
function visibleSuggestionUrl(value: string): string {
  const trimmed = value.trim()
  return trimmed.toLowerCase() === "about:blank" ? "" : trimmed
}

function queryMatches(query: string, candidate: string): boolean {
  if (!query) return true
  return candidate.toLowerCase().includes(query)
}

function addSuggestion(
  suggestions: CodevalancheUserBrowserSuggestion[],
  usedUrls: Set<string>,
  suggestion: CodevalancheUserBrowserSuggestion,
): void {
  if (suggestions.length >= CODEVALANCHE_USER_BROWSER_SUGGESTION_LIMIT) return
  if (usedUrls.has(suggestion.url)) return
  usedUrls.add(suggestion.url)
  suggestions.push(suggestion)
}

/**
 * Builds the address-bar suggestion list: the Enter target first (kind "search"
 * for a search URL, "navigate" otherwise; omitted for an empty query), then
 * matching open tabs (the active tab excluded), then matching history.
 * Matching is case-insensitive over title + url; results dedupe by url and
 * cap at CODEVALANCHE_USER_BROWSER_SUGGESTION_LIMIT.
 */
export function buildCodevalancheUserBrowserAddressSuggestions(
  input: CodevalancheUserBrowserSuggestionsInput,
): CodevalancheUserBrowserSuggestion[] {
  const query = foldQuery(input.query)
  const suggestions: CodevalancheUserBrowserSuggestion[] = []
  const usedUrls = new Set<string>()

  if (query) {
    const target = normalizeCodevalancheUserBrowserAddressInput(input.query)
    const isSearch = target.startsWith(CODEVALANCHE_USER_BROWSER_SEARCH_URL_PREFIX)
    addSuggestion(suggestions, usedUrls, {
      id: `direct:${target}`,
      kind: isSearch ? "search" : "navigate",
      title: isSearch
        ? studioT("studio.browser.searchWebFor", { query: input.query.trim() })
        : studioT("studio.message.attachmentOpen", { name: target }),
      detail: target,
      url: target,
    })
  }

  for (const tab of input.tabs) {
    if (tab.id === input.activeTabId) continue
    const url = visibleSuggestionUrl(tab.url)
    if (!url || !queryMatches(query, `${tab.title} ${url}`)) continue
    addSuggestion(suggestions, usedUrls, {
      id: `tab:${tab.id}`,
      kind: "tab",
      title: tab.title || url,
      detail: url,
      url,
      tabId: tab.id,
    })
  }

  for (const entry of input.recentHistory) {
    const url = visibleSuggestionUrl(entry.url)
    if (!url || !queryMatches(query, `${entry.title} ${url}`)) continue
    addSuggestion(suggestions, usedUrls, {
      id: `history:${entry.url}`,
      kind: "history",
      title: entry.title || url,
      detail: url,
      url,
    })
  }

  return suggestions
}
