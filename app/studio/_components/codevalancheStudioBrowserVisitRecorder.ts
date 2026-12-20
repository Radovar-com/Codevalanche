/**
 * The visits the Browser panel records: who opened each page, and the title
 * the page reported (owner, 12 Oct 2026).
 *
 * WHO. The agent owns a page tab from the moment its `browser_open` puts a
 * page there until the person sends that tab somewhere else (an address
 * typed, a page chosen from home or from history, a link from the
 * conversation). Every page the tab then commits, links and redirects
 * included, is recorded under that owner; a page the tab opened as a popup
 * inherits the tab it came from. A tab nobody claimed, and the preview frame,
 * are the person's.
 *
 * TITLE. A native page reports its title with its address, usually after its
 * load was committed. A title that arrives first is kept for that tab and
 * address and goes with the visit; one that arrives after renames the entry
 * already recorded, and a rename is never counted as a visit.
 *
 * Moved out of CodevalancheStudioBrowserPanel.tsx (its size ceiling): the
 * visit's publish guard is the one the panel had (audit N2).
 */

import {
  recordCodevalancheDesktopBrowserHistoryVisitViaApi,
  updateCodevalancheDesktopBrowserHistoryTitleViaApi,
} from "../../../lib/desktop/codevalancheDesktopBrowserDataClient.ts"
import type { CodevalancheDesktopBrowserHistoryEntry } from "../../../lib/desktop/codevalancheDesktopBrowserDataStore.ts"
import {
  mergeCodevalancheDesktopBrowserHistoryOpenedBy,
  type CodevalancheDesktopBrowserHistoryOrigin,
} from "../../../lib/desktop/codevalancheDesktopBrowserHistoryOrigin.ts"
import { recordCodevalancheUserBrowserHistoryEntry } from "./codevalancheStudioUserBrowserHistory.ts"

/** The panel's history scope: a forget (one address or all) moves its generations. */
export type CodevalancheStudioBrowserHistoryScope = {
  workspaceId: string
  generation: number
  forgottenUrlGenerations: Map<string, number>
}

type HistoryScopeRef = { readonly current: CodevalancheStudioBrowserHistoryScope }
type ServerHistoryUpdate = (
  update: (current: readonly CodevalancheDesktopBrowserHistoryEntry[]) => readonly CodevalancheDesktopBrowserHistoryEntry[],
) => void

export type CodevalancheStudioBrowserTabVisits = {
  /** The tab now shows a page `origin` asked for: it owns the pages the tab commits next. */
  readonly claim: (tabId: string, origin: CodevalancheDesktopBrowserHistoryOrigin) => void
  /** A tab opened from `sourceTabId` (a popup routed to a tab) has the same owner. */
  readonly inherit: (sourceTabId: string, tabId: string) => void
  readonly originOf: (tabId: string | null | undefined) => CodevalancheDesktopBrowserHistoryOrigin
  readonly noteTitle: (tabId: string, url: string, title: string) => void
  /** The title this tab reported for this address, or "" when it reported none. */
  readonly titleFor: (tabId: string | null | undefined, url: string) => string
  readonly forget: (tabId: string) => void
}

export function createCodevalancheStudioBrowserTabVisits(): CodevalancheStudioBrowserTabVisits {
  const agentTabs = new Set<string>()
  const titles = new Map<string, { readonly url: string; readonly title: string }>()
  return {
    claim: (tabId, origin) => {
      if (origin === "agent") agentTabs.add(tabId)
      else agentTabs.delete(tabId)
    },
    inherit: (sourceTabId, tabId) => {
      if (agentTabs.has(sourceTabId)) agentTabs.add(tabId)
    },
    originOf: (tabId) => (tabId && agentTabs.has(tabId) ? "agent" : "person"),
    noteTitle: (tabId, url, title) => {
      titles.set(tabId, { url, title })
    },
    titleFor: (tabId, url) => {
      const reported = tabId ? titles.get(tabId) : undefined
      return reported?.url === url ? reported.title : ""
    },
    forget: (tabId) => {
      agentTabs.delete(tabId)
      titles.delete(tabId)
    },
  }
}

/** True while nothing forgot this address (or the whole history) and the project is the same. */
function guardHistoryPublish(scopeRef: HistoryScopeRef, workspaceId: string, url: string): () => boolean {
  const scope = scopeRef.current
  const generation = scope.generation
  const urlGeneration = scope.forgottenUrlGenerations.get(url)
  return () => scopeRef.current === scope
    && scope.workspaceId === workspaceId
    && scope.generation === generation
    && scope.forgottenUrlGenerations.get(url) === urlGeneration
}

/** One visit: the local suggestions, the server history, and the panel's copy once it is saved. */
export function recordCodevalancheStudioBrowserVisit(input: {
  readonly scopeRef: HistoryScopeRef
  readonly workspaceId: string
  readonly url: string
  readonly title: string
  readonly origin: CodevalancheDesktopBrowserHistoryOrigin
  readonly setServerHistory: ServerHistoryUpdate
}): void {
  const { workspaceId, url, title, origin } = input
  const mayPublish = guardHistoryPublish(input.scopeRef, workspaceId, url)
  recordCodevalancheUserBrowserHistoryEntry(workspaceId, { url, title })
  void recordCodevalancheDesktopBrowserHistoryVisitViaApi({ workspaceId, url, title, origin }).then((persisted) => {
    if (!persisted || !mayPublish()) return
    input.setServerHistory((current) => {
      if (!mayPublish()) return current
      const previous = current.find((entry) => entry.url === url)
      const next: CodevalancheDesktopBrowserHistoryEntry = {
        workspaceId,
        url,
        title: title || previous?.title || "",
        visitedAt: new Date().toISOString(),
        visitCount: (previous?.visitCount ?? 0) + 1,
        openedBy: mergeCodevalancheDesktopBrowserHistoryOpenedBy(previous, origin),
      }
      return [next, ...current.filter((entry) => entry.url !== url)]
    })
  })
}

/** A title a tab reported: kept for its next visit, and given to the entry already recorded. */
export function recordCodevalancheStudioBrowserTitle(input: {
  readonly visits: CodevalancheStudioBrowserTabVisits
  readonly scopeRef: HistoryScopeRef
  readonly workspaceId: string
  readonly tabId: string
  readonly url: string
  readonly title: string
  readonly setServerHistory: ServerHistoryUpdate
}): void {
  const { workspaceId, url, title } = input
  input.visits.noteTitle(input.tabId, url, title)
  const mayPublish = guardHistoryPublish(input.scopeRef, workspaceId, url)
  void updateCodevalancheDesktopBrowserHistoryTitleViaApi({ workspaceId, url, title }).then((persisted) => {
    if (!persisted || !mayPublish()) return
    input.setServerHistory((current) => {
      if (!mayPublish()) return current
      const index = current.findIndex((entry) => entry.url === url)
      const entry = index === -1 ? undefined : current[index]
      if (!entry || entry.title === title) return current
      const next = current.slice()
      next[index] = { ...entry, title }
      return next
    })
  })
}
