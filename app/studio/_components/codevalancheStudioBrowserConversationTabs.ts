/**
 * Each conversation's own live Browser tabs (owner, 12 Oct 2026).
 *
 * A conversation keeps its tabs live while another one is on screen: leaving
 * it HIDES its native tabs (they are kept here) instead of closing them, and
 * coming back takes them over as they are. Its run keeps browsing in them
 * meanwhile: it opens pages in new hidden tabs of its own conversation, and
 * reads, clicks, types and takes pictures there. Every native tab of a
 * conversation carries that conversation's `owner`, an opaque id that never
 * leaves the Studio; the desktop browser shows a request naming an owner that
 * owner's tabs only, hidden ones included, and never another's
 * (desktop/src-tauri/src/window/user_browser_windows/owner.rs).
 *
 * BOUNDED. At most CODEVALANCHE_STUDIO_BROWSER_KEPT_TABS_MAX kept (hidden,
 * nobody showing them) tabs stay live: past that the least recently used one
 * is let go, a tab a run used in the last two minutes last; a kept tab nobody
 * used for 15 minutes is let go too (one timer, for the earliest, never a
 * poll). Letting a tab go closes its native webview and keeps its record
 * (address, title, who opened it): the person finds it in the conversation's
 * strip and it loads again when shown, and a run that uses it gets it
 * re-opened, hidden, at its address before it acts. A run never fails
 * because its tab was let go.
 *
 * Moved here from CodevalancheStudioBrowserPanel.tsx: the remembered tabs of
 * each conversation (D63) and who opened each tab (H2), so both outlive the
 * panel and serve the conversation's run while its panel is not mounted.
 */

import type { Dispatch, SetStateAction } from "react"
import type {
  CodevalancheDesktopHostUserBrowserBounds,
  CodevalancheDesktopHostUserBrowserEvent,
} from "../../../lib/desktop/host-contract/codevalancheDesktopHostUserBrowserSchemas.ts"
import type { CodevalancheDesktopBrowserHistoryOrigin } from "../../../lib/desktop/codevalancheDesktopBrowserHistoryOrigin.ts"
import { readCodevalancheDesktopModeFromGlobal } from "../../../lib/desktop/codevalancheDesktopModeClient.ts"
import {
  queueCodevalancheUserBrowserTabOperation,
  type CodevalancheDesktopUserBrowserBridge,
  type CodevalancheUserBrowserNativeTabKeeper,
  type CodevalancheUserBrowserTabsState,
} from "../../../lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import { applyCodevalancheStudioBrowserNativeEvent } from "./codevalancheStudioBrowserNativeEvents.ts"
import {
  createCodevalancheStudioBrowserTabVisits,
  recordCodevalancheStudioBrowserTitle,
  recordCodevalancheStudioBrowserVisit,
  type CodevalancheStudioBrowserTabVisits,
} from "./codevalancheStudioBrowserVisitRecorder.ts"
import {
  closeCodevalancheUserBrowserTab,
  createCodevalancheUserBrowserTabId,
  isSecondSignIn,
  createCodevalancheUserBrowserTabsState,
  openCodevalancheUserBrowserTab,
} from "./codevalancheStudioUserBrowserTabsModel.ts"
import type { CodevalancheEmbeddedBrowserConversationTabs } from "./useCodevalancheEmbeddedBrowserAgent.ts"

/** Kept tabs (live, hidden, shown by no panel) at most; the least recently used goes first. */
const CODEVALANCHE_STUDIO_BROWSER_KEPT_TABS_MAX = 8
/** A kept tab nobody used for this long is let go. */
const CODEVALANCHE_STUDIO_BROWSER_KEPT_TAB_IDLE_MS = 15 * 60_000
/**
 * How often the idle limit is checked. Runs only while a kept tab waits for its
 * limit (none kept: no timer); each check is an in-memory pass, no request. A
 * tab is let go at most this late past its 15 minutes.
 */
const KEPT_TAB_RECHECK_MS = 60_000
/** A tab a run used this recently is let go last. */
const AGENT_RECENT_MS = 2 * 60_000
/** A tab opened while no panel shows the conversation: the panel's last size, else this one. */
const HIDDEN_TAB_BOUNDS: CodevalancheDesktopHostUserBrowserBounds = { x: 0, y: 0, width: 1280, height: 800 }
const LOAD_WAIT_MS = 15_000
/** Conversations remembered at most; one with live tabs or a mounted panel is never dropped. */
const SCOPES_MAX = 200

type TabsState = CodevalancheUserBrowserTabsState
type LiveTab = { readonly scope: string; readonly workspaceId: string; holders: number; usedAt: number; agentAt: number }
type Scope = {
  owner: string | null
  readonly visits: CodevalancheStudioBrowserTabVisits
  remembered: TabsState | null
  /** What the mounted panel last rendered; a change after it is handed to the panel when it mounts. */
  rendered: TabsState | null
  workspaceId: string | null
  panel: Dispatch<SetStateAction<TabsState>> | null
}

/**
 * The Linux app has no built-in page browser (the shell answers every call with
 * `host_authority_unavailable`): a page a person asks for opens in their default browser.
 */
export function codevalancheStudioPagesOpenInDefaultBrowser(): boolean {
  return typeof window !== "undefined" && readCodevalancheDesktopModeFromGlobal().platform === "linux"
}

/** The desktop browser the Studio drives, or null outside the desktop app and on Linux (moved from the panel). */
export function readCodevalancheDesktopUserBrowserBridge(): CodevalancheDesktopUserBrowserBridge | null {
  if (typeof window === "undefined" || codevalancheStudioPagesOpenInDefaultBrowser()) return null
  const desktop = (window as typeof window & {
    codevalancheDesktop?: { userBrowser?: Partial<CodevalancheDesktopUserBrowserBridge> }
  }).codevalancheDesktop
  const bridge = desktop?.userBrowser
  if (!bridge) return null
  if ([bridge.createTab, bridge.navigateTab, bridge.setTabBounds, bridge.setTabVisibility, bridge.closeTab, bridge.onUserBrowserEvent]
    .some((method) => typeof method !== "function")) return null
  return bridge as CodevalancheDesktopUserBrowserBridge
}

export function createCodevalancheStudioBrowserConversationTabs(deps: {
  readonly bridge: () => CodevalancheDesktopUserBrowserBridge | null
  readonly now?: () => number
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown
  readonly clearTimer?: (timer: unknown) => void
  readonly createOwner?: () => string
  readonly createTabId?: () => string
  /** H2: a page a kept tab committed, and a title it reported; production records them through the visit recorder. */
  readonly recordVisit?: (input: { workspaceId: string; url: string; title: string; origin: CodevalancheDesktopBrowserHistoryOrigin }) => void
  readonly recordTitle?: (input: { visits: CodevalancheStudioBrowserTabVisits; workspaceId: string; tabId: string; url: string; title: string }) => void
  readonly keptMax?: number
  readonly idleMs?: number
}) {
  const now = deps.now ?? Date.now
  const setTimer = deps.setTimer ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs))
  const clearTimer = deps.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  const keptMax = deps.keptMax ?? CODEVALANCHE_STUDIO_BROWSER_KEPT_TABS_MAX
  const idleMs = deps.idleMs ?? CODEVALANCHE_STUDIO_BROWSER_KEPT_TAB_IDLE_MS
  const createTabId = deps.createTabId ?? createCodevalancheUserBrowserTabId
  const historyScope = (workspaceId: string) => ({ current: { workspaceId, generation: 0, forgottenUrlGenerations: new Map<string, number>() } })
  const recordVisit = deps.recordVisit ?? ((input) => recordCodevalancheStudioBrowserVisit({ ...input, scopeRef: historyScope(input.workspaceId), setServerHistory: () => undefined }))
  const recordTitle = deps.recordTitle ?? ((input) => recordCodevalancheStudioBrowserTitle({ ...input, scopeRef: historyScope(input.workspaceId), setServerHistory: () => undefined }))
  const scopes = new Map<string, Scope>()
  const live = new Map<string, LiveTab>()
  /** Tabs the person closed while a session still held them: closed, not kept, when it lets go. */
  const forgotten = new Set<string>()
  /** Keep Close tombstones until every queued/in-flight create has settled. */
  const pendingCreates = new Map<string, number>()
  const loadWaiters = new Map<string, Set<() => void>>()
  const keepers = new Map<string, CodevalancheUserBrowserNativeTabKeeper>()
  let lastBounds: CodevalancheDesktopHostUserBrowserBounds | null = null
  let listening: CodevalancheDesktopUserBrowserBridge | null = null
  let timer: unknown = null

  function scopeOf(scope: string): Scope {
    let entry = scopes.get(scope)
    if (entry) {
      scopes.delete(scope) // Newest last.
      scopes.set(scope, entry)
      return entry
    }
    entry = { owner: null, visits: createCodevalancheStudioBrowserTabVisits(), remembered: null, rendered: null, workspaceId: null, panel: null }
    scopes.set(scope, entry)
    if (scopes.size > SCOPES_MAX) {
      const busy = new Set(Array.from(live.values(), (tab) => tab.scope))
      for (const [key, candidate] of scopes) {
        if (scopes.size <= SCOPES_MAX) break
        if (key !== scope && !candidate.panel && !busy.has(key)) scopes.delete(key)
      }
    }
    return entry
  }

  function ownerOf(scope: string): string {
    const entry = scopeOf(scope)
    entry.owner ??= deps.createOwner?.() ?? `cvo-${crypto.randomUUID()}`
    return entry.owner
  }

  /** A change to a conversation's tabs: its mounted panel's state when it has one, else the record kept here. */
  function apply(scope: string, update: SetStateAction<TabsState>): void {
    const entry = scopeOf(scope)
    if (entry.panel) return entry.panel(update)
    const current = entry.remembered ?? createCodevalancheUserBrowserTabsState()
    entry.remembered = typeof update === "function" ? update(current) : update
  }

  function scopeOfTab(tabId: string): string | null {
    const kept = live.get(tabId)
    if (kept) return kept.scope
    for (const [scope, entry] of scopes) if ((entry.panel ? entry.rendered : entry.remembered)?.tabs.some((tab) => tab.id === tabId)) return scope
    return null
  }

  function listen(): CodevalancheDesktopUserBrowserBridge | null {
    const bridge = deps.bridge()
    if (!bridge || listening === bridge) return bridge
    listening = bridge
    bridge.onUserBrowserEvent(onEvent)
    // The panel's tabs close with the page (their own unload hook); the kept ones close here.
    if (typeof window !== "undefined") window.addEventListener("pagehide", () => {
      for (const [tabId, tab] of live) if (tab.holders === 0) void bridge.closeTab(tabId).catch(() => undefined)
    })
    return bridge
  }

  function onEvent(event: CodevalancheDesktopHostUserBrowserEvent): void {
    if (event.type === "loadFinished") for (const done of loadWaiters.get(event.tabId) ?? []) done()
    if (event.type === "closed") {
      const tab = live.get(event.tabId)
      if (tab && tab.holders === 0) live.delete(event.tabId)
      if (!pendingCreates.has(event.tabId)) forgotten.delete(event.tabId)
    }
    const scope = scopeOfTab(event.tabId)
    const entry = scope === null ? undefined : scopes.get(scope)
    // A mounted panel handles its own tabs' events; these are a hidden conversation's.
    if (scope === null || !entry || entry.panel || !entry.workspaceId) return
    const visits = entry.visits
    applyCodevalancheStudioBrowserNativeEvent({
      event,
      workspaceId: entry.workspaceId,
      tabsStateRef: { current: entry.remembered ?? createCodevalancheUserBrowserTabsState() },
      tabNavigationRef: { current: new Map() },
      confirmedTabNavigationRef: { current: new Map() },
      pendingTabNavigationBaselineRef: { current: new Map() },
      setNativeHistory: () => undefined,
      setNativeLoadEpochs: () => undefined,
      setNavigationIntentEpoch: () => undefined,
      setTabsState: (update) => apply(scope, update),
      setBrowserNotice: () => undefined,
      rememberBrowserVisit: (workspaceId, url, title, tabId) => recordVisit({ workspaceId, url, title: title || visits.titleFor(tabId, url), origin: visits.originOf(tabId) }),
      rememberBrowserTitle: (workspaceId, tabId, url, title) => recordTitle({ visits, workspaceId, tabId, url, title }),
      inheritTabOrigin: visits.inherit,
      rollbackPendingTabNavigation: () => undefined,
    })
  }

  function letGo(tabId: string): void {
    const tab = live.get(tabId)
    if (!tab || tab.holders > 0) return
    live.delete(tabId)
    const bridge = deps.bridge()
    void queueCodevalancheUserBrowserTabOperation(tabId, async () => {
      await bridge?.closeTab(tabId).catch(() => undefined)
    })
  }

  /** Keeps the kept tabs within bounds now, and arms one timer for the next idle one. */
  function enforce(): void {
    if (timer !== null) clearTimer(timer)
    timer = null
    const at = now()
    const recent = (tab: LiveTab) => at - tab.agentAt < AGENT_RECENT_MS
    const kept = Array.from(live).filter(([, tab]) => tab.holders === 0)
      .sort(([, left], [, right]) => Number(recent(left)) - Number(recent(right)) || left.usedAt - right.usedAt)
    let excess = kept.length - keptMax
    let next = Number.POSITIVE_INFINITY
    for (const [tabId, tab] of kept) {
      if (excess > 0 || at - tab.usedAt >= idleMs) {
        letGo(tabId)
        excess -= 1
      } else next = Math.min(next, tab.usedAt + idleMs)
    }
    if (Number.isFinite(next)) timer = setTimer(enforce, KEPT_TAB_RECHECK_MS)
  }

  function waitForLoad(tabId: string, signal: AbortSignal, timeoutMs: number): { promise: Promise<void>; cancel: () => void } {
    let done = () => {}
    const promise = new Promise<void>((resolve) => {
      const finish = () => {
        clearTimer(waitTimer)
        signal.removeEventListener("abort", finish)
        const waiters = loadWaiters.get(tabId)
        waiters?.delete(finish)
        if (waiters?.size === 0) loadWaiters.delete(tabId)
        resolve()
      }
      const waitTimer = setTimer(finish, timeoutMs)
      signal.addEventListener("abort", finish, { once: true })
      loadWaiters.set(tabId, (loadWaiters.get(tabId) ?? new Set()).add(finish))
      done = finish
    })
    return { promise, cancel: () => done() }
  }

  /** Creates the conversation's tab hidden, with its owner, unless it is live; resolves once it loaded. */
  async function createHidden(scope: string, workspaceId: string, tabId: string, url: string, signal: AbortSignal, timeoutMs: number): Promise<boolean> {
    const bridge = listen()
    if (!bridge || signal.aborted) return false
    pendingCreates.set(tabId, (pendingCreates.get(tabId) ?? 0) + 1)
    const loaded = waitForLoad(tabId, signal, timeoutMs)
    try {
      let outcome = "failed" as "created" | "live" | "failed"
      await queueCodevalancheUserBrowserTabOperation(tabId, async () => {
        if (forgotten.has(tabId) || signal.aborted) return
        if (live.has(tabId)) {
          outcome = live.get(tabId)!.scope === scope ? "live" : "failed"
          return
        }
        const result = await bridge.createTab(workspaceId, tabId, url, lastBounds ?? HIDDEN_TAB_BOUNDS, false, ownerOf(scope))
          .catch(() => ({ ok: false } as const))
        if (!result.ok) return
        // Close may have arrived before the native reply, when there was no
        // live entry for forgetTab to retire. Close within this same serialized
        // operation; enqueueing another operation and awaiting it would deadlock.
        if (forgotten.has(tabId) || signal.aborted) {
          await bridge.closeTab(tabId).catch(() => undefined)
          return
        }
        live.set(tabId, { scope, workspaceId, holders: 0, usedAt: now(), agentAt: now() })
        outcome = "created"
      })
      if (outcome !== "created") return outcome === "live"
      await loaded.promise
      if (signal.aborted || forgotten.has(tabId) || !live.has(tabId)) return false
      enforce()
      return true
    } finally {
      loaded.cancel()
      const remaining = (pendingCreates.get(tabId) ?? 1) - 1
      if (remaining > 0) pendingCreates.set(tabId, remaining)
      else {
        pendingCreates.delete(tabId)
        if (!live.has(tabId)) forgotten.delete(tabId)
      }
    }
  }
  function forgetTab(tabId: string): void {
    if (pendingCreates.has(tabId)) forgotten.add(tabId)
    for (const done of loadWaiters.get(tabId) ?? []) done()
    const scope = scopeOfTab(tabId)
    if (scope !== null) scopeOf(scope).visits.forget(tabId)
    const tab = live.get(tabId)
    if (!tab) return
    if (tab.holders > 0) forgotten.add(tabId)
    else letGo(tabId)
  }

  function touch(tabId: string): void {
    const tab = live.get(tabId)
    if (!tab) return
    tab.usedAt = tab.agentAt = now()
  }

  return {
    /** The tabs a conversation had when its panel last showed them, kept here (D63). */
    remembered: (scope: string): TabsState | null => scopeOf(scope).remembered,
    /** Read-only strip metadata; does not adopt the tab or create a scope. */
    readTab(tabId: string) {
      const scope = scopeOfTab(tabId)
      const entry = scope === null ? undefined : scopes.get(scope)
      const tab = (entry?.panel ? entry.rendered : entry?.remembered)?.tabs.find(item => item.id === tabId)
      return tab && entry?.workspaceId && scope !== null ? { tab, workspaceId: entry.workspaceId, scope } : null
    },
    /** Close a strip row belonging to another conversation through its existing owner. */
    closeTab(tabId: string): void {
      const scope = scopeOfTab(tabId)
      if (scope === null) return
      forgetTab(tabId)
      apply(scope, current => closeCodevalancheUserBrowserTab(current, tabId))
    },
    remember(scope: string, state: TabsState): void {
      const entry = scopeOf(scope)
      entry.remembered = entry.rendered = state
    },
    ownerOf,
    /** Who opened each of the conversation's tabs, and their titles (H2), across remounts. */
    visitsOf: (scope: string): CodevalancheStudioBrowserTabVisits => scopeOf(scope).visits,
    /** The conversation's panel is mounted: it holds the tabs' state and handles their events. Returns the unmount. */
    mountPanel(scope: string, workspaceId: string, setTabsState: Dispatch<SetStateAction<TabsState>>): () => void {
      const entry = scopeOf(scope)
      entry.workspaceId = workspaceId
      entry.panel = setTabsState
      if (entry.remembered && entry.remembered !== entry.rendered) setTabsState(entry.remembered)
      return () => { if (entry.panel === setTabsState) entry.panel = null }
    },
    /** The keeper the conversation's native sessions use. */
    keeper(scope: string, workspaceId: string): CodevalancheUserBrowserNativeTabKeeper {
      const key = `${workspaceId}\u0000${scope}`
      const existing = keepers.get(key)
      if (existing) return existing
      const keeper: CodevalancheUserBrowserNativeTabKeeper = {
        adopt(tabId, bounds) {
          const tab = live.get(tabId)
          if (!tab || tab.scope !== scope) return false
          tab.holders += 1
          tab.usedAt = now()
          lastBounds = bounds
          return true
        },
        created(tabId, bounds) {
          listen()
          live.set(tabId, { scope, workspaceId, holders: 1, usedAt: now(), agentAt: 0 })
          lastBounds = bounds
        },
        release(tabId) {
          const tab = live.get(tabId)
          if (!tab) return false
          tab.holders = Math.max(0, tab.holders - 1)
          if (forgotten.has(tabId)) {
            if (tab.holders > 0) return true
            forgotten.delete(tabId)
            live.delete(tabId)
            return false
          }
          tab.usedAt = now()
          if (tab.holders === 0) enforce()
          return true
        },
        closed(tabId) {
          live.delete(tabId)
          forgotten.delete(tabId)
        },
      }
      keepers.set(key, keeper)
      return keeper
    },
    /** The person closed the tab: it is not kept, and who opened it is forgotten. */
    forget: forgetTab,
    /** One conversation's tabs as its run works them; `onBackgroundOpen`: a page opened while it is not on screen. */
    forConversation(scope: string, workspaceId: string, onBackgroundOpen?: () => void): CodevalancheEmbeddedBrowserConversationTabs {
      const entry = scopeOf(scope)
      entry.workspaceId ??= workspaceId
      return {
        owner: ownerOf(scope),
        owns: (tabId) => !isSecondSignIn(tabId) && (entry.panel ? entry.rendered : entry.remembered)?.tabs.some(tab => tab.id === tabId) === true,
        async openHidden(url, options) {
          if (!listen()) return null
          onBackgroundOpen?.()
          const tabId = createTabId()
          entry.visits.claim(tabId, "agent")
          // The blank tab on top gives way to the page, as in the panel (`resolveCodevalancheStudioBrowserOpenTab`).
          const shown = entry.panel ? entry.rendered : entry.remembered
          const blank = shown?.tabs.find((tab) => tab.id === shown.activeTabId && !isSecondSignIn(tab.id) && tab.kind === "web" && !tab.url)
          apply(scope, (current) => {
            const active = current.tabs.find((tab) => tab.id === current.activeTabId)
            const base = active?.kind === "web" && !isSecondSignIn(active.id) && !active.url ? closeCodevalancheUserBrowserTab(current, active.id) : current
            return openCodevalancheUserBrowserTab(base, { url, activate: true }, () => tabId)
          })
          if (blank) forgetTab(blank.id)
          if (await createHidden(scope, workspaceId, tabId, url, options.signal, Math.min(options.timeoutMs, LOAD_WAIT_MS))) return { tabId }
          apply(scope, (current) => closeCodevalancheUserBrowserTab(current, tabId))
          entry.visits.forget(tabId)
          return null
        },
        async ensureLive(tabId, options) {
          if (isSecondSignIn(tabId)) return false
          const tab = live.get(tabId)
          if (tab) {
            if (tab.scope !== scope) return false
            touch(tabId)
            return true
          }
          const record = (entry.panel ? entry.rendered : entry.remembered)?.tabs.find((candidate) => candidate.id === tabId)
          if (!record || record.kind !== "web" || !record.url) return false
          const opened = await createHidden(scope, workspaceId, tabId, record.url, options.signal, LOAD_WAIT_MS)
          touch(tabId)
          return opened
        },
        letGo: () => ((entry.panel ? entry.rendered : entry.remembered)?.tabs ?? [])
          .filter((tab) => tab.kind === "web" && tab.url && !isSecondSignIn(tab.id) && !live.has(tab.id))
          .map((tab) => ({ tabId: tab.id, url: tab.url })),
      }
    },
    /** Test seam: what is live, kept or held right now. */
    liveTabsForTesting: () => new Map(Array.from(live, ([tabId, tab]) => [tabId, { ...tab }])),
  }
}

/** The Studio's one keeper of every conversation's tabs. */
export const codevalancheStudioBrowserConversationTabs = createCodevalancheStudioBrowserConversationTabs({
  bridge: readCodevalancheDesktopUserBrowserBridge,
})
