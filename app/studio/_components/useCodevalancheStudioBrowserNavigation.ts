import { useEffect, useMemo, useRef, useState, type Dispatch, type KeyboardEvent, type RefObject, type SetStateAction } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import {
  createCodevalancheUserBrowserTabNavigation,
  isCodevalancheUserBrowserPageTabKind,
  reloadCodevalancheUserBrowserTabNavigation,
  requestCodevalancheUserBrowserTabNavigation,
  type CodevalancheDesktopUserBrowserBridge,
  type CodevalancheUserBrowserSuggestion,
  type CodevalancheUserBrowserTab,
  type CodevalancheUserBrowserTabNavigation,
  type CodevalancheUserBrowserTabsState,
} from "@/lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import {
  reportCodevalancheStudioBrowserOpenServed,
  resolveCodevalancheStudioBrowserLinkTarget,
  resolveCodevalancheStudioBrowserOpenTab,
  subscribeCodevalancheStudioBrowserOpenRequests,
  takeCodevalancheStudioBrowserOpenRequests,
  type CodevalancheStudioBrowserOpenRequest,
} from "./codevalancheStudioBrowserOpenRequest"
import {
  isCodevalancheStudioHttpBrowserUrl,
  isCodevalancheStudioLocalBrowserUrl,
  moveCodevalancheStudioPreviewHistory,
  readCodevalancheStudioPreviewHistoryLength,
  reconcileCodevalancheStudioPreviewHistory,
} from "./CodevalancheStudioBrowserPanelModel"
import {
  closeCodevalancheUserBrowserTab,
  createCodevalancheUserBrowserTabId,
  isSecondSignIn,
  secondSignInTabId,
  ensureCodevalancheUserBrowserPreviewTab,
  navigateCodevalancheUserBrowserTab,
  openCodevalancheUserBrowserTab,
  moveCodevalancheUserBrowserTab,
  selectCodevalancheUserBrowserTab,
  updateCodevalancheUserBrowserTabMetadata,
} from "./codevalancheStudioUserBrowserTabsModel"
import {
  buildCodevalancheUserBrowserAddressSuggestions,
  mergeCodevalancheUserBrowserSuggestionHistory,
  normalizeCodevalancheUserBrowserAddressInput,
} from "./codevalancheStudioUserBrowserSuggestions"
import { readCodevalancheUserBrowserHistory } from "./codevalancheStudioUserBrowserHistory"
import {
  codevalancheStudioBrowserConversationTabs as conversationTabs,
  codevalancheStudioPagesOpenInDefaultBrowser,
  readCodevalancheDesktopUserBrowserBridge,
} from "./codevalancheStudioBrowserConversationTabs"
import { codevalancheStudioBrowserAgentActivity } from "./codevalancheStudioBrowserAgentActivity.ts"
import {
  codevalancheStudioBrowserConsentWatch,
  describeCodevalancheBrowserConsentAnswerFailure,
} from "./codevalancheStudioBrowserConsentWatch"
import {
  fetchCodevalancheDesktopBrowserDownloadsOutcomeViaApi,
  fetchCodevalancheDesktopBrowserHistoryOutcomeViaApi,
} from "@/lib/desktop/codevalancheDesktopBrowserDataClient"
import type {
  CodevalancheDesktopBrowserDownloadEntry,
  CodevalancheDesktopBrowserHistoryEntry,
} from "@/lib/desktop/codevalancheDesktopBrowserDataStore"
import type {
  CodevalancheDesktopBrowserConsentDecision,
  CodevalancheDesktopBrowserConsentRequest,
} from "@/lib/desktop/codevalancheDesktopBrowserConsent"
import type { CodevalancheDesktopBrowserSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import type {
  CodevalancheStudioBrowserHistoryScope,
  CodevalancheStudioBrowserTabVisits,
} from "./codevalancheStudioBrowserVisitRecorder"

type NativeHistoryCapability = { canGoBack: boolean; canGoForward: boolean }

/** Draft key for typed address text before the first tab exists. */
const PENDING_ADDRESS_TAB_KEY = "__codevalanche-browser-pending__"

/** Which of the two lists the last read could not bring. */
export type CodevalancheStudioBrowserDataReadFailed = { readonly history: boolean; readonly downloads: boolean }

/**
 * Loads persisted project history and downloads while honoring forget
 * generations (audit N2). A list that could not be read keeps its rows and is
 * reported as failed, never as empty.
 */
export function loadCodevalancheStudioBrowserProjectData(input: {
  readonly workspaceId: string
  readonly scopeRef: { readonly current: CodevalancheStudioBrowserHistoryScope }
  readonly setServerHistory: (entries: readonly CodevalancheDesktopBrowserHistoryEntry[]) => void
  readonly setServerDownloads: (entries: readonly CodevalancheDesktopBrowserDownloadEntry[]) => void
  readonly setReadFailed: (failed: CodevalancheStudioBrowserDataReadFailed) => void
}): () => void {
  let cancelled = false
  const historyScope = input.scopeRef.current
  const historyGeneration = historyScope.generation
  const urlGenerations = new Map(historyScope.forgottenUrlGenerations)
  void Promise.all([
    fetchCodevalancheDesktopBrowserHistoryOutcomeViaApi({ workspaceId: input.workspaceId }),
    fetchCodevalancheDesktopBrowserDownloadsOutcomeViaApi({ workspaceId: input.workspaceId }),
  ]).then(([history, downloads]) => {
    if (cancelled) return
    if (history.ok && input.scopeRef.current === historyScope && historyScope.generation === historyGeneration) {
      input.setServerHistory(history.entries.filter((entry) =>
        historyScope.forgottenUrlGenerations.get(entry.url) === urlGenerations.get(entry.url)))
    }
    if (downloads.ok) input.setServerDownloads(downloads.entries)
    input.setReadFailed({ history: !history.ok, downloads: !downloads.ok })
  })
  return () => {
    cancelled = true
  }
}

// Desktop uses the native shell. In the web preview this helper runs only for
// an explicit "Open externally" action; address-bar navigation stays in-panel.
async function openCodevalancheBrowserUrlExternally(url: string): Promise<"opened" | "failed" | "unavailable"> {
  if (!isCodevalancheStudioHttpBrowserUrl(url)) return "failed"
  const desktop = (window as typeof window & {
    codevalancheDesktop?: { openExternal?: (targetUrl: string) => Promise<{ ok?: boolean }> }
  }).codevalancheDesktop
  if (typeof desktop?.openExternal !== "function") {
    const link = document.createElement("a")
    link.href = url
    link.target = "_blank"
    link.rel = "noopener noreferrer"
    document.body.appendChild(link)
    link.click()
    link.remove()
    return "opened"
  }
  try {
    const result = await desktop.openExternal(url)
    return result?.ok === true ? "opened" : "failed"
  } catch (error) {
    void error
    return "failed"
  }
}

export function useCodevalancheStudioBrowserNavigation(input: {
  selectedWorkspaceId: string
  conversationId: string | null
  tabsState: CodevalancheUserBrowserTabsState
  tabsStateRef: RefObject<CodevalancheUserBrowserTabsState>
  setTabsState: Dispatch<SetStateAction<CodevalancheUserBrowserTabsState>>
  activeTab: CodevalancheUserBrowserTab | null
  previewTab: CodevalancheUserBrowserTab | null
  activeBrowserUrl: string
  runningPreviewUrl: string
  browserSettings: CodevalancheDesktopBrowserSettings | null
  onRecordApp?: () => void
  serverHistory: readonly CodevalancheDesktopBrowserHistoryEntry[]
  userBrowserBridge: CodevalancheDesktopUserBrowserBridge | null
  iframeRef: RefObject<HTMLIFrameElement | null>
  tabNavigationRef: RefObject<Map<string, CodevalancheUserBrowserTabNavigation>>
  confirmedTabNavigationRef: RefObject<Map<string, CodevalancheUserBrowserTabNavigation>>
  pendingTabNavigationBaselineRef: RefObject<Map<string, { navigation: CodevalancheUserBrowserTabNavigation; url: string }>>
  nativeOverlayInstallsRef: RefObject<Map<string, string>>
  tabVisits: CodevalancheStudioBrowserTabVisits
  setNativeHistory: Dispatch<SetStateAction<ReadonlyMap<string, NativeHistoryCapability>>>
  setNativeLoadEpochs: Dispatch<SetStateAction<ReadonlyMap<string, number>>>
  setNavigationIntentEpoch: Dispatch<SetStateAction<number>>
  setBrowserNotice: Dispatch<SetStateAction<string | null>>
  /** Reads this project's history and downloads again. */
  onReadProjectData: () => void
  isAnsweringConsent: boolean
  setIsAnsweringConsent: Dispatch<SetStateAction<boolean>>
  onRefreshPreview: () => void
  onNativeHistory: (direction: "back" | "forward") => void
  rememberBrowserVisit: (workspaceId: string, url: string, title: string, tabId?: string) => void
}) {
  const previewHistoryFrameRef = useRef<HTMLIFrameElement | null>(null)
  const [previewHistory, setPreviewHistory] = useState({ length: 0, index: -1 })
  const [frameKeys, setFrameKeys] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [loadedPreviewUrlByTab, setLoadedPreviewUrlByTab] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [addressDrafts, setAddressDrafts] = useState<Readonly<Record<string, string>>>({})
  const [addressFocusTarget, setAddressFocusTarget] = useState<Element | null>(null)
  const readProjectDataRef = useRef(input.onReadProjectData)
  readProjectDataRef.current = input.onReadProjectData
  const takenBlankTabsRef = useRef<{ version: number; tabIds: Set<string> }>({ version: -1, tabIds: new Set() })

  const committedBrowserUrl = input.activeTab?.kind === "preview"
    ? loadedPreviewUrlByTab.get(input.activeTab.id) || ""
    : input.activeTab && isCodevalancheUserBrowserPageTabKind(input.activeTab.kind)
      ? input.confirmedTabNavigationRef.current.get(input.activeTab.id)?.committedUrl || ""
      : ""

  const activeAddressTabKey = input.tabsState.activeTabId ?? PENDING_ADDRESS_TAB_KEY
  const activeAddressDraft = addressDrafts[activeAddressTabKey]
  const committedAddressValue = input.activeBrowserUrl
    ? (input.browserSettings?.showFullUrl ? input.activeBrowserUrl : input.activeBrowserUrl.replace(/^https?:\/\//, ""))
    : ""
  const displayedBrowserAddress = activeAddressDraft ?? committedAddressValue
  const addressSuggestions = useMemo<readonly CodevalancheUserBrowserSuggestion[]>(() => {
    if (!activeAddressDraft || !activeAddressDraft.trim()) return []
    return buildCodevalancheUserBrowserAddressSuggestions({
      query: activeAddressDraft,
      tabs: input.tabsState.tabs,
      activeTabId: input.tabsState.activeTabId,
      recentHistory: mergeCodevalancheUserBrowserSuggestionHistory(
        readCodevalancheUserBrowserHistory(input.selectedWorkspaceId),
        input.serverHistory,
      ),
    })
  }, [activeAddressDraft, input.selectedWorkspaceId, input.serverHistory, input.tabsState])

  // An input removed from the toolbar may never deliver blur. Its own
  // document tells us whether it still owns focus before the pane uses it.
  function hasAddressFocus(): boolean {
    return addressFocusTarget?.isConnected === true && addressFocusTarget.ownerDocument.activeElement === addressFocusTarget
  }

  function setIsAddressFocused(focused: boolean) {
    const target = focused && typeof document !== "undefined" ? document.activeElement : null
    setAddressFocusTarget(target?.getAttribute("data-codevalanche-pane-focus") === "browser-address" ? target : null)
  }

  // The preview participates only as a tab and only while it is running: the
  // tab appears with the session and disappears when the session stops. No
  // chrome control ever starts or stops the session from here (owner decision
  // 2026-08-10). A fresh launch takes the screen only from the blank home tab,
  // never from a page the user is actually on.
  useEffect(() => {
    input.setTabsState((current) => {
      const next = ensureCodevalancheUserBrowserPreviewTab(current, input.runningPreviewUrl || null)
      if (!input.runningPreviewUrl || next === current) return next
      const activeInNext = next.tabs.find((tab) => tab.id === next.activeTabId) || null
      const previewInNext = next.tabs.find((tab) => tab.kind === "preview") || null
      if (previewInNext && activeInNext && activeInNext.kind === "web" && !activeInNext.url) {
        return selectCodevalancheUserBrowserTab(next, previewInNext.id)
      }
      return next
    })
  }, [input.runningPreviewUrl, input.setTabsState])

  function setAddressDraft(tabKey: string, value: string) {
    setAddressDrafts((current) => ({ ...current, [tabKey]: value }))
  }

  function clearAddressDraft(tabKey: string) {
    setAddressDrafts((current) => {
      if (!(tabKey in current)) return current
      const next = { ...current }
      delete next[tabKey]
      return next
    })
  }

  function bumpTabFrameKey(tabId: string) {
    setFrameKeys((current) => {
      const next = new Map(current)
      next.set(tabId, (next.get(tabId) ?? 0) + 1)
      return next
    })
  }

  function handleSelectTab(tabId: string) {
    input.setBrowserNotice(null)
    input.setTabsState((current) => selectCodevalancheUserBrowserTab(current, tabId))
  }

  function handleCloseTab(tabId: string) {
    clearAddressDraft(tabId)
    input.tabNavigationRef.current.delete(tabId)
    input.confirmedTabNavigationRef.current.delete(tabId)
    input.pendingTabNavigationBaselineRef.current.delete(tabId)
    input.nativeOverlayInstallsRef.current.delete(tabId)
    conversationTabs.forget(tabId) // not kept, and who opened it forgotten
    codevalancheStudioBrowserAgentActivity.forget(tabId)
    input.setNativeHistory((current) => {
      if (!current.has(tabId)) return current
      const next = new Map(current)
      next.delete(tabId)
      return next
    })
    input.setNativeLoadEpochs((current) => {
      if (!current.has(tabId)) return current
      const next = new Map(current)
      next.delete(tabId)
      return next
    })
    setFrameKeys((current) => {
      if (!current.has(tabId)) return current
      const next = new Map(current)
      next.delete(tabId)
      return next
    })
    input.setTabsState((current) => closeCodevalancheUserBrowserTab(current, tabId))
  }

  function handleMoveTab(tabId: string, targetId: string, position: "before" | "after") {
    input.setTabsState((current) => moveCodevalancheUserBrowserTab(current, tabId, targetId, position))
  }

  function handleNewTab() {
    input.setBrowserNotice(null)
    input.setTabsState((current) => openCodevalancheUserBrowserTab(current, { activate: true }))
  }

  /** Answers the page the tab goes back to; null when it stays where it is or the refused address was that page. */
  function rollbackPendingTabNavigation(tabId: string): string | null {
    const baseline = input.pendingTabNavigationBaselineRef.current.get(tabId)
    if (!baseline) return null
    input.pendingTabNavigationBaselineRef.current.delete(tabId)
    const rejectedNavigation = input.tabNavigationRef.current.get(tabId)
    const confirmedUrl = baseline.navigation.committedUrl || baseline.url
    const restoredNavigation = rejectedNavigation?.intent && confirmedUrl
      ? reloadCodevalancheUserBrowserTabNavigation({
        ...baseline.navigation,
        nextRevision: Math.max(baseline.navigation.nextRevision, rejectedNavigation.nextRevision),
      })
      : baseline.navigation
    input.tabNavigationRef.current.set(tabId, restoredNavigation)
    input.setNavigationIntentEpoch((current) => current + 1)
    input.setTabsState((current) => navigateCodevalancheUserBrowserTab(current, tabId, baseline.url))
    return confirmedUrl && confirmedUrl !== rejectedNavigation?.intent?.url ? confirmedUrl : null
  }

  function publishTabNavigation(tabId: string, navigation: CodevalancheUserBrowserTabNavigation) {
    if (navigation.intent) {
      const tabUrl = input.tabsStateRef.current.tabs.find((tab) => tab.id === tabId)?.url || ""
      const confirmedNavigation = input.confirmedTabNavigationRef.current.get(tabId)
        ?? input.tabNavigationRef.current.get(tabId)
        ?? createCodevalancheUserBrowserTabNavigation(tabUrl)
      input.pendingTabNavigationBaselineRef.current.set(tabId, { navigation: confirmedNavigation, url: tabUrl })
    }
    input.tabNavigationRef.current.set(tabId, navigation)
    input.setNavigationIntentEpoch((current) => current + 1)
  }

  /** Synchronous twin of routeLinkBySettings for the tab decision; the async half only reports. */
  function shouldRouteElsewhere(url: string): boolean {
    if (codevalancheStudioPagesOpenInDefaultBrowser()) return true
    if (!readCodevalancheDesktopUserBrowserBridge()) return false
    if (!input.browserSettings) return false
    const destination = isCodevalancheStudioLocalBrowserUrl(url)
      ? input.browserSettings.localLinkDestination
      : input.browserSettings.webLinkDestination
    return destination === "default_browser"
  }

  /**
   * Settings > Browser decides where a link lands. True when the settings sent
   * it to the default browser (and the tab must not navigate); the notice
   * says so, or says why the default browser could not be reached.
   */
  async function routeLinkBySettings(url: string): Promise<boolean> {
    if (!shouldRouteElsewhere(url)) return false
    const outcome = await openCodevalancheBrowserUrlExternally(url)
    input.setBrowserNotice(
      outcome === "opened"
        ? studioT("studio.remaining.browserOpenedExternally")
        : outcome === "unavailable"
          ? studioT("studio.remaining.systemBrowserNeedsDesktopApp")
          : studioT("studio.remaining.couldNotOpenSystemBrowser"),
    )
    return true
  }

  async function handleDecideConsent(
    request: CodevalancheDesktopBrowserConsentRequest,
    decision: CodevalancheDesktopBrowserConsentDecision,
    saveDirectory: string | null,
  ) {
    if (input.isAnsweringConsent) return
    input.setIsAnsweringConsent(true)
    try {
      // Through the shared watch: the answer clears this banner AND the same
      // question in the conversation.
      const ok = await codevalancheStudioBrowserConsentWatch.decide({
        workspaceId: input.selectedWorkspaceId,
        requestId: request.id,
        decision,
        saveDirectory,
      })
      if (!ok) {
        // #198: a late answer says why (expired, the run ended, no longer waiting).
        input.setBrowserNotice(studioT(describeCodevalancheBrowserConsentAnswerFailure(codevalancheStudioBrowserConsentWatch.readAnswerFailure(request.id))))
        return
      }
      if (request.kind === "download") {
        // The row lands once the file is saved; refresh shortly after.
        window.setTimeout(() => readProjectDataRef.current(), 1_500)
      }
    } finally {
      input.setIsAnsweringConsent(false)
    }
  }

  function navigateTabTo(tabId: string, url: string) {
    input.tabVisits.claim(tabId, "person") // the person sent this tab here
    const fromUrl = input.tabsStateRef.current.tabs.find((tab) => tab.id === tabId)?.url ?? ""
    const currentNavigation = input.tabNavigationRef.current.get(tabId) ?? createCodevalancheUserBrowserTabNavigation(fromUrl)
    publishTabNavigation(tabId, requestCodevalancheUserBrowserTabNavigation(currentNavigation, url))
    input.setTabsState((current) => navigateCodevalancheUserBrowserTab(current, tabId, url))
    bumpTabFrameKey(tabId)
  }

  function commitAddressNavigation(rawValue: string) {
    const targetUrl = normalizeCodevalancheUserBrowserAddressInput(rawValue)
    if (!targetUrl || !isCodevalancheStudioHttpBrowserUrl(targetUrl)) {
      input.setBrowserNotice(studioT("studio.browser.nativeUrlDenied"))
      return
    }
    input.setBrowserNotice(null)
    // Searches (about:/file: excluded upstream) route by the same rule as
    // typed links: the person chose "default browser" for that kind of link.
    void routeLinkBySettings(targetUrl).then((routedElsewhere) => {
      if (routedElsewhere) clearAddressDraft(input.tabsState.activeTabId ?? PENDING_ADDRESS_TAB_KEY)
    })
    if (shouldRouteElsewhere(targetUrl)) return
    const targetTabId = input.tabsState.activeTabId
    clearAddressDraft(targetTabId ?? PENDING_ADDRESS_TAB_KEY)
    if (!targetTabId) {
      input.setTabsState((current) => openCodevalancheUserBrowserTab(current, { url: targetUrl, activate: true }))
    } else {
      navigateTabTo(targetTabId, targetUrl)
    }
    // Committed navigations land in history immediately; native load events
    // update the same tab if the engine redirects.
    input.rememberBrowserVisit(input.selectedWorkspaceId, targetUrl, "")
  }

  function handleAddressChange(value: string) {
    setAddressDraft(activeAddressTabKey, value)
  }

  function handleNavigateAddress(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      clearAddressDraft(activeAddressTabKey)
      return
    }
    if (event.key !== "Enter") return
    event.preventDefault()
    commitAddressNavigation(displayedBrowserAddress)
  }

  function handleChooseSuggestion(suggestion: CodevalancheUserBrowserSuggestion) {
    if (suggestion.kind === "tab" && suggestion.tabId) {
      clearAddressDraft(activeAddressTabKey)
      input.setBrowserNotice(null)
      input.setTabsState((current) => selectCodevalancheUserBrowserTab(current, suggestion.tabId!))
      return
    }
    commitAddressNavigation(suggestion.url)
  }

  /** The tab that took the address (C6: `browser_open` answers with it), or null when it went elsewhere. */
  function handleOpenUrlFromHome(url: string, options: { followSettings?: boolean; origin?: "agent" | "person" } = {}): string | null {
    if (!isCodevalancheStudioHttpBrowserUrl(url)) return null
    input.setBrowserNotice(null)
    const pagesOpenOutside = codevalancheStudioPagesOpenInDefaultBrowser()
    if (pagesOpenOutside && options.origin === "agent") return null
    if (pagesOpenOutside || (options.followSettings !== false && shouldRouteElsewhere(url))) {
      void routeLinkBySettings(url)
      return null
    }
    // Lot C · C6: the blank tab goes to ONE address per render. Two addresses
    // read against the same tabs (drained together) each get their own tab.
    if (takenBlankTabsRef.current.version !== input.tabsState.version) {
      takenBlankTabsRef.current = { version: input.tabsState.version, tabIds: new Set() }
    }
    const placement = resolveCodevalancheStudioBrowserOpenTab({
      activeTab: input.activeTab && isSecondSignIn(input.activeTab.id) ? null : input.activeTab,
      takenTabIds: takenBlankTabsRef.current.tabIds,
      createTabId: createCodevalancheUserBrowserTabId,
    })
    if (placement.reuse) {
      const blankActiveTabId = placement.tabId
      takenBlankTabsRef.current.tabIds.add(blankActiveTabId)
      publishTabNavigation(
        blankActiveTabId,
        requestCodevalancheUserBrowserTabNavigation(
          input.tabNavigationRef.current.get(blankActiveTabId) ?? createCodevalancheUserBrowserTabNavigation(),
          url,
        ),
      )
      input.setTabsState((current) => navigateCodevalancheUserBrowserTab(current, blankActiveTabId, url))
      bumpTabFrameKey(blankActiveTabId)
    } else {
      input.setTabsState((current) => openCodevalancheUserBrowserTab(current, { url, activate: true }, () => placement.tabId))
    }
    input.tabVisits.claim(placement.tabId, options.origin ?? "person")
    input.rememberBrowserVisit(input.selectedWorkspaceId, url, "", placement.tabId)
    return placement.tabId
  }

  function handleOpenPreviewTabFromHome() {
    if (input.previewTab) {
      input.setTabsState((current) => selectCodevalancheUserBrowserTab(current, input.previewTab!.id))
      return
    }
    if (input.runningPreviewUrl) {
      input.setTabsState((current) => ensureCodevalancheUserBrowserPreviewTab(current, input.runningPreviewUrl))
    }
  }

  function focusLinkTab(target: { tabId: string; navigateTo: string | null }) {
    handleSelectTab(target.tabId)
    if (target.navigateTo) navigateTabTo(target.tabId, target.navigateTo)
  }

  const resolveLinkTarget = (url: string) => resolveCodevalancheStudioBrowserLinkTarget({
    url,
    previewUrl: input.runningPreviewUrl || null,
    tabs: input.tabsState.tabs,
    pageTabsAvailable: Boolean(readCodevalancheDesktopUserBrowserBridge()),
  })

  const openRequestedAddressRef = useRef<(request: CodevalancheStudioBrowserOpenRequest) => void>(() => {})
  openRequestedAddressRef.current = (request) => {
    if (request.record) input.onRecordApp?.()
    const target = request.source === "link" && (codevalancheStudioPagesOpenInDefaultBrowser() || !shouldRouteElsewhere(request.url)) ? resolveLinkTarget(request.url) : null
    if (target?.kind === "focus") return focusLinkTab(target)
    if (target?.kind === "preview") return handleOpenPreviewTabFromHome()
    const tabId = handleOpenUrlFromHome(request.url, { followSettings: request.source === "link", origin: request.source === "agent" ? "agent" : "person" })
    if (tabId) reportCodevalancheStudioBrowserOpenServed({ requestId: request.id, tabId })
  }
  useEffect(() => {
    const drain = () => {
      for (const request of takeCodevalancheStudioBrowserOpenRequests(input.selectedWorkspaceId, Date.now(), input.conversationId)) {
        openRequestedAddressRef.current(request)
      }
    }
    drain()
    return subscribeCodevalancheStudioBrowserOpenRequests(drain)
  }, [input.selectedWorkspaceId, input.conversationId])

  async function handleOpenExternally(url = committedBrowserUrl) {
    if (!url || !isCodevalancheStudioHttpBrowserUrl(url)) return
    const outcome = await openCodevalancheBrowserUrlExternally(url)
    if (outcome === "unavailable") {
      input.setBrowserNotice(studioT("studio.remaining.systemBrowserNeedsDesktopApp"))
    } else if (outcome === "failed") {
      input.setBrowserNotice(studioT("studio.remaining.couldNotOpenSystemBrowser"))
    }
  }

  function handleOpenPreviewInPageTab(url: string) {
    if (!readCodevalancheDesktopUserBrowserBridge()) return void handleOpenExternally(url)
    const target = resolveLinkTarget(url)
    if (target.kind === "focus") focusLinkTab(target)
    else handleOpenUrlFromHome(url, { followSettings: false })
  }

  function handleBrowserBack() {
    if (!input.activeTab) return
    if (isCodevalancheUserBrowserPageTabKind(input.activeTab.kind)) {
      input.onNativeHistory("back")
      return
    }
    if (!input.activeBrowserUrl) return
    if (previewHistory.index <= 0) return
    try {
      input.iframeRef.current?.contentWindow?.history.back()
      setPreviewHistory((current) => moveCodevalancheStudioPreviewHistory(current, -1))
    } catch {
      input.setBrowserNotice(studioT("studio.remaining.backUnavailableForFrame"))
    }
  }

  function handleBrowserForward() {
    if (!input.activeTab) return
    if (isCodevalancheUserBrowserPageTabKind(input.activeTab.kind)) {
      input.onNativeHistory("forward")
      return
    }
    if (!input.activeBrowserUrl) return
    if (previewHistory.index >= previewHistory.length - 1) return
    try {
      input.iframeRef.current?.contentWindow?.history.forward()
      setPreviewHistory((current) => moveCodevalancheStudioPreviewHistory(current, 1))
    } catch {
      input.setBrowserNotice(studioT("studio.remaining.forwardUnavailableForFrame"))
    }
  }

  function handleBrowserReload(force = false) {
    if (!input.activeTab || !input.activeBrowserUrl) return
    if (input.activeTab.kind === "preview") {
      input.onRefreshPreview()
    }
    if (isCodevalancheUserBrowserPageTabKind(input.activeTab.kind)) {
      if (!input.userBrowserBridge) return
      const navigation = input.tabNavigationRef.current.get(input.activeTab.id)
        ?? createCodevalancheUserBrowserTabNavigation(input.activeBrowserUrl)
      const reloaded = reloadCodevalancheUserBrowserTabNavigation(navigation)
      if (reloaded !== navigation) publishTabNavigation(input.activeTab.id, reloaded)
      return
    }
    if (force) {
      bumpTabFrameKey(input.activeTab.id)
      return
    }
    try {
      input.iframeRef.current?.contentWindow?.location.reload()
    } catch {
      bumpTabFrameKey(input.activeTab.id)
    }
  }

  function handleFrameLoad() {
    const frame = input.iframeRef.current
    const length = readCodevalancheStudioPreviewHistoryLength(frame)
    const newFrame = frame !== previewHistoryFrameRef.current
    previewHistoryFrameRef.current = frame
    setPreviewHistory((current) => reconcileCodevalancheStudioPreviewHistory(current, length, newFrame))
    const loadedPreviewTab = input.tabsStateRef.current.tabs.find((tab) => tab.kind === "preview")
    if (loadedPreviewTab && frame?.src && isCodevalancheStudioHttpBrowserUrl(frame.src)) {
      setLoadedPreviewUrlByTab((current) => new Map(current).set(loadedPreviewTab.id, frame.src))
    }
    try {
      const nextHref = input.iframeRef.current?.contentWindow?.location.href
      const frameTitle = input.iframeRef.current?.contentDocument?.title || ""
      if (nextHref && isCodevalancheStudioLocalBrowserUrl(nextHref)) {
        input.setTabsState((current) => {
          const previewTabInState = current.tabs.find((tab) => tab.kind === "preview")
          if (!previewTabInState) return current
          return updateCodevalancheUserBrowserTabMetadata(current, previewTabInState.id, {
            title: frameTitle,
            url: nextHref,
          })
        })
        input.rememberBrowserVisit(input.selectedWorkspaceId, nextHref, frameTitle)
      }
    } catch (error) {
      // Cross-origin frames do not expose their location to the Studio shell.
      void error
    }
  }

  async function handleCopyLink() {
    if (!input.activeBrowserUrl) return
    try {
      await navigator.clipboard.writeText(input.activeBrowserUrl)
      input.setBrowserNotice(studioT("studio.remaining.linkCopied"))
    } catch {
      input.setBrowserNotice(studioT("studio.remaining.couldNotCopyLink"))
    }
  }

  const navEventsRef = useRef({ handleBrowserReload, handleBrowserBack, handleBrowserForward })
  navEventsRef.current = { handleBrowserReload, handleBrowserBack, handleBrowserForward }
  useEffect(() => {
    const handleReloadEvent = () => navEventsRef.current.handleBrowserReload(false)
    const handleBackEvent = () => navEventsRef.current.handleBrowserBack()
    const handleForwardEvent = () => navEventsRef.current.handleBrowserForward()
    window.addEventListener("codevalanche-studio-browser-reload", handleReloadEvent)
    window.addEventListener("codevalanche-studio-browser-back", handleBackEvent)
    window.addEventListener("codevalanche-studio-browser-forward", handleForwardEvent)
    return () => {
      window.removeEventListener("codevalanche-studio-browser-reload", handleReloadEvent)
      window.removeEventListener("codevalanche-studio-browser-back", handleBackEvent)
      window.removeEventListener("codevalanche-studio-browser-forward", handleForwardEvent)
    }
  }, [])

  return {
    previewHistory,
    frameKeys,
    committedBrowserUrl,
    activeAddressDraft,
    displayedBrowserAddress,
    addressSuggestions,
    get showAddressSuggestions() { return hasAddressFocus() && addressSuggestions.length > 0 },
    get isAddressFocused() { return hasAddressFocus() },
    setIsAddressFocused,
    handleSelectTab,
    handleMoveTab,
    handleCloseTab,
    handleNewTab,
    handleSecondSignIn() {
      const id = secondSignInTabId()
      input.setBrowserNotice(null)
      input.setTabsState((current) => openCodevalancheUserBrowserTab(current, { activate: true }, () => id))
    },
    rollbackPendingTabNavigation,
    navigateTabTo,
    handleAddressChange,
    handleNavigateAddress,
    handleChooseSuggestion,
    handleOpenUrlFromHome,
    handleOpenPreviewTabFromHome,
    handleOpenPreviewInPageTab,
    handleBrowserBack,
    handleBrowserForward,
    handleBrowserReload,
    handleFrameLoad,
    handleCopyLink,
    handleOpenExternally,
    handleDecideConsent,
  }
}
