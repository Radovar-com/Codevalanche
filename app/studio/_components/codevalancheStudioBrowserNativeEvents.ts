import type { Dispatch, RefObject, SetStateAction } from "react"
import type { CodevalancheDesktopHostUserBrowserEvent } from "../../../lib/desktop/host-contract/codevalancheDesktopHostUserBrowserSchemas.ts"
import {
  commitCodevalancheUserBrowserTabNavigation,
  createCodevalancheUserBrowserTabNavigation,
  isCodevalancheUserBrowserPageTabKind,
  resolveCodevalancheUserBrowserNativeEventAction,
  type CodevalancheUserBrowserTabNavigation,
  type CodevalancheUserBrowserTabsState,
} from "../../../lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import { beginCodevalancheUserBrowserTabDocument, isSecondSignIn, secondSignInTabId, createCodevalancheUserBrowserTabId, openCodevalancheUserBrowserTab, nameCodevalancheUserBrowserTabPage, updateCodevalancheUserBrowserTabMetadata } from "./codevalancheStudioUserBrowserTabsModel.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { codevalancheStudioBrowserNoticeAfterPageLoad, type CodevalancheStudioBrowserRefusedTab } from "./codevalancheStudioBrowserFailureMessage.ts"

type NativeHistoryCapability = { canGoBack: boolean; canGoForward: boolean }

/**
 * A title that names the page. WebView2 names a page without a title by its
 * address (`example.com/path`); that says nothing the history row does not
 * already show, so it never replaces a title (owner, 12 Oct 2026).
 */
function isCodevalancheStudioBrowserPageTitleMeaningful(title: string, url: string): boolean {
  const bare = (value: string) => value.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/\/+$/, "")
  const named = bare(title)
  if (!named) return false
  const spellings = [bare(url)]
  try {
    const parsed = new URL(url)
    spellings.push(bare(parsed.href), parsed.host.toLowerCase(), parsed.hostname.toLowerCase())
  } catch {
    // Not an address: only its own spelling is compared.
  }
  return !spellings.includes(named)
}

/** Applies one tab-scoped native event; stale/unknown tab ids change nothing. */
export function applyCodevalancheStudioBrowserNativeEvent(input: {
  event: CodevalancheDesktopHostUserBrowserEvent
  workspaceId: string
  tabsStateRef: RefObject<CodevalancheUserBrowserTabsState>
  tabNavigationRef: RefObject<Map<string, CodevalancheUserBrowserTabNavigation>>
  confirmedTabNavigationRef: RefObject<Map<string, CodevalancheUserBrowserTabNavigation>>
  pendingTabNavigationBaselineRef: RefObject<Map<string, { navigation: CodevalancheUserBrowserTabNavigation; url: string }>>
  setNativeHistory: Dispatch<SetStateAction<ReadonlyMap<string, NativeHistoryCapability>>>
  setNativeLoadEpochs: Dispatch<SetStateAction<ReadonlyMap<string, number>>>
  setNavigationIntentEpoch: Dispatch<SetStateAction<number>>
  setTabsState: Dispatch<SetStateAction<CodevalancheUserBrowserTabsState>>
  setBrowserNotice: Dispatch<SetStateAction<string | null>>
  /** `tabId`: the tab that committed the page; its owner is who opened it (owner, 12 Oct 2026). */
  rememberBrowserVisit: (workspaceId: string, url: string, title: string, tabId?: string) => void
  /** A page's title, already checked to name the page. */
  rememberBrowserTitle?: (workspaceId: string, tabId: string, url: string, title: string) => void
  /** A popup routed to a new tab: that tab has the owner of the tab it came from. */
  inheritTabOrigin?: (sourceTabId: string, tabId: string) => void
  rollbackPendingTabNavigation: (tabId: string) => unknown
  /** The tab the last "check the address" notice is about. */
  refusedTabRef?: RefObject<CodevalancheStudioBrowserRefusedTab | null>
}): void {
  const snapshot = input.tabsStateRef.current
  const knownNativeTabIds = new Set(snapshot.tabs.filter((tab) => isCodevalancheUserBrowserPageTabKind(tab.kind)).map((tab) => tab.id))
  const action = resolveCodevalancheUserBrowserNativeEventAction(input.event, knownNativeTabIds)
  if (!action) return
  if (action.type === "historyChanged") {
    input.setNativeHistory((current) => new Map(current).set(action.tabId, {
      canGoBack: action.canGoBack,
      canGoForward: action.canGoForward,
    }))
    return
  }
  if (action.type === "loadStarted") {
    input.setTabsState((current) => beginCodevalancheUserBrowserTabDocument(current, action.tabId, action.url))
    return
  }
  // A tab whose page was let go waits for nothing.
  if (action.type === "loadingChanged" || action.type === "closed") {
    const loading = action.type === "loadingChanged" && action.loading
    input.setTabsState((current) => updateCodevalancheUserBrowserTabMetadata(current, action.tabId, { loading }))
    return
  }
  if (action.type === "faviconChanged") {
    input.setTabsState((current) => nameCodevalancheUserBrowserTabPage(current, action.tabId, action.url, { faviconUrl: action.icon || null }))
    return
  }
  if (action.type === "commitNavigation") {
    const sourceTab = snapshot.tabs.find((tab) => tab.id === action.tabId)
    const currentNavigation = input.tabNavigationRef.current.get(action.tabId)
      ?? createCodevalancheUserBrowserTabNavigation(sourceTab?.url || "")
    const committedNavigation = commitCodevalancheUserBrowserTabNavigation(currentNavigation, action.url)
    input.tabNavigationRef.current.set(action.tabId, committedNavigation)
    input.confirmedTabNavigationRef.current.set(action.tabId, committedNavigation)
    input.pendingTabNavigationBaselineRef.current.delete(action.tabId)
    input.setNavigationIntentEpoch((current) => current + 1)
    input.setNativeLoadEpochs((current) => {
      const next = new Map(current)
      next.set(action.tabId, (next.get(action.tabId) ?? 0) + 1)
      return next
    })
    input.setTabsState((current) => updateCodevalancheUserBrowserTabMetadata(current, action.tabId, { url: action.url }))
    const refused = input.refusedTabRef?.current ?? null
    if (refused) input.setBrowserNotice((notice) => codevalancheStudioBrowserNoticeAfterPageLoad(notice, refused, action))
    input.rememberBrowserVisit(input.workspaceId, action.url, "", action.tabId)
    return
  }
  if (action.type === "titleChanged") {
    // The tab is named by its page, as in any browser; a page without a name
    // leaves the tab to its address. (In a Figma tab the name is the file's,
    // which its floating bar and the composer's context chip show too.)
    const title = isCodevalancheStudioBrowserPageTitleMeaningful(action.title, action.url) ? action.title.trim() : ""
    if (title) input.rememberBrowserTitle?.(input.workspaceId, action.tabId, action.url, title)
    input.setTabsState((current) => nameCodevalancheUserBrowserTabPage(current, action.tabId, action.url, { title }))
    return
  }
  if (action.type === "openTab") {
    const tabId = isSecondSignIn(action.sourceTabId) ? secondSignInTabId() : createCodevalancheUserBrowserTabId()
    input.inheritTabOrigin?.(action.sourceTabId, tabId)
    input.setTabsState((current) => openCodevalancheUserBrowserTab(current, { url: action.url, activate: true }, () => tabId))
    // The native popup window remains denied; its safe destination was routed
    // here instead. Do not leave the preceding denial as the result.
    input.setBrowserNotice(studioT("studio.notice.browser.openedInNewTab", { url: action.url }))
    return
  }
  if (action.type === "downloadRefused") {
    if (snapshot.activeTabId !== action.tabId) return
    input.setBrowserNotice(studioT("studio.remaining.browserDownloadRefused"))
    return
  }
  if (action.type === "navigationDenied") {
    const pending = input.tabNavigationRef.current.get(action.tabId)?.intent
    if (pending?.url === action.url) input.rollbackPendingTabNavigation(action.tabId)
  }
  if (snapshot.activeTabId !== action.tabId) return
  input.setBrowserNotice(
    action.type === "permissionDenied"
      ? studioT("studio.notice.browser.permissionRefused", { permission: action.permissionKind })
      : studioT(action.type === "popupDenied" ? "studio.notice.browser.popupRefused" : "studio.notice.browser.navigationRefused", { url: action.url }),
  )
}
