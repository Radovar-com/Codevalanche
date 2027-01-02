/**
 * Pure tab-state operations for Codevalanche's in-app user browser.
 *
 * THE DEFECT THIS PREVENTS. Browser chrome state that mutates in place, or
 * that produces a fresh object for a no-op, breaks in two opposite ways. A
 * mutated snapshot lets a delayed async update roll the visible tab strip
 * back to an older state, and a stale-version fence cannot catch it. A fresh-but-equal object makes every React
 * subscriber re-render on every event, and effects keyed on the state loop
 * forever.
 *
 * So every operation here obeys one law: it returns a NEW state whose
 * `version` is exactly `previous.version + 1`, or it returns the SAME state
 * object (identity-equal) when the operation does not apply - unknown tabId,
 * or a change that would alter nothing. Consumers can trust `version` as a
 * staleness fence and `===` as a did-anything-change test.
 *
 * Invariant kept by every operation: `activeTabId` is null exactly when
 * `tabs` is empty (the UI shows home). There is never a tab strip with no
 * active tab.
 *
 * The preview tab is special only in placement and cardinality: at most one
 * `kind: "preview"` tab exists, always pinned first. The browser never
 * starts or stops the preview - `ensureCodevalancheUserBrowserPreviewTab` only
 * MIRRORS the preview session lifecycle that the workspace owns.
 *
 */

import type {
  CodevalancheUserBrowserTab,
  CodevalancheUserBrowserTabKind,
  CodevalancheUserBrowserTabsState,
} from "../../../lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"

/** Injectable so tests can pin tab ids; production uses the default below. */
export type CodevalancheUserBrowserTabIdFactory = () => string

let codevalancheUserBrowserTabIdCounter = 0

/**
 * Counter + random suffix: the counter keeps ids unique within a session even
 * if Math.random collides, the suffix keeps them unique across reloads so a
 * persisted reference can never silently match a new tab.
 */
function createDefaultCodevalancheUserBrowserTabId(): string {
  codevalancheUserBrowserTabIdCounter += 1
  const suffix = Math.random().toString(36).slice(2, 8)
  return `codevalanche-user-tab-${codevalancheUserBrowserTabIdCounter}-${suffix}`
}

/**
 * A new tab id minted BEFORE the tab is opened (lot C · C6): the panel names
 * the tab that took an agent's `browser_open` at once, and the functional
 * state update then opens exactly that tab, however often React runs it.
 */
export function createCodevalancheUserBrowserTabId(): string {
  return createDefaultCodevalancheUserBrowserTabId()
}

// Matched by WorkspaceProfile::for_tab. The host chooses the actual storage directory.
export function isSecondSignIn(tabId: string): boolean {
  return tabId.startsWith("cv2-")
}

export function secondSignInTabId(): string {
  return "cv2-" + createDefaultCodevalancheUserBrowserTabId()
}

/** One blank "web" tab (url "" is the new-tab home), active, version 0. */
export function createCodevalancheUserBrowserTabsState(
  createTabId: CodevalancheUserBrowserTabIdFactory = createDefaultCodevalancheUserBrowserTabId,
): CodevalancheUserBrowserTabsState {
  const homeTab: CodevalancheUserBrowserTab = {
    id: createTabId(),
    kind: "web",
    url: "",
    title: "",
    faviconUrl: null,
  }
  return { tabs: [homeTab], activeTabId: homeTab.id, version: 0 }
}

export type CodevalancheUserBrowserOpenTabInput = {
  readonly url?: string
  readonly kind?: CodevalancheUserBrowserTabKind
  /** Defaults to true; ignored (forced true) when the state has no tabs. */
  readonly activate?: boolean
}

/**
 * Adds a tab. Web tabs append; a preview tab pins first. Opening a second
 * preview tab never duplicates: it activates the existing preview tab, and
 * when that tab is already active (or activation was declined) the call is a
 * no-op returning the same state object.
 */
export function openCodevalancheUserBrowserTab(
  state: CodevalancheUserBrowserTabsState,
  input: CodevalancheUserBrowserOpenTabInput = {},
  createTabId: CodevalancheUserBrowserTabIdFactory = createDefaultCodevalancheUserBrowserTabId,
): CodevalancheUserBrowserTabsState {
  const kind = input.kind ?? "web"
  const activate = input.activate !== false

  if (kind === "preview") {
    const existing = state.tabs.find((tab) => tab.kind === "preview")
    if (existing) {
      if (!activate || state.activeTabId === existing.id) {
        return state
      }
      return { tabs: state.tabs, activeTabId: existing.id, version: state.version + 1 }
    }
  }

  const tab: CodevalancheUserBrowserTab = {
    id: createTabId(),
    kind,
    url: input.url ?? "",
    title: "",
    faviconUrl: null,
  }
  const tabs = kind === "preview" ? [tab, ...state.tabs] : [...state.tabs, tab]
  // A null activeTabId means the strip was empty; the new tab must become
  // active regardless of `activate` to keep the null-iff-empty invariant.
  const activeTabId = activate || state.activeTabId === null ? tab.id : state.activeTabId
  return { tabs, activeTabId, version: state.version + 1 }
}

/**
 * + → Figma (22 Oct 2026): the Figma start screen is one tab. A Figma tab
 * still on its start screen (no address yet) is activated instead of opening a
 * second one - an identity no-op when it is already active; otherwise a new
 * "figma" tab appends, active.
 */
export function openCodevalancheUserBrowserFigmaTab(
  state: CodevalancheUserBrowserTabsState,
  createTabId: CodevalancheUserBrowserTabIdFactory = createDefaultCodevalancheUserBrowserTabId,
): CodevalancheUserBrowserTabsState {
  const startScreen = state.tabs.find((tab) => tab.kind === "figma" && !tab.url)
  if (startScreen) return selectCodevalancheUserBrowserTab(state, startScreen.id)
  return openCodevalancheUserBrowserTab(state, { kind: "figma", activate: true }, createTabId)
}

/**
 * Removes a tab. When the closed tab was active, the nearest RIGHT neighbor
 * takes over, else the nearest left one. Closing the last tab leaves zero
 * tabs and a null activeTabId - the UI shows home for that state.
 */
export function closeCodevalancheUserBrowserTab(
  state: CodevalancheUserBrowserTabsState,
  tabId: string,
): CodevalancheUserBrowserTabsState {
  const index = state.tabs.findIndex((tab) => tab.id === tabId)
  if (index < 0) return state
  const tabs = state.tabs.filter((tab) => tab.id !== tabId)
  let activeTabId = state.activeTabId
  if (activeTabId === tabId) {
    activeTabId = (state.tabs[index + 1] ?? state.tabs[index - 1])?.id ?? null
  }
  return { tabs, activeTabId, version: state.version + 1 }
}

/**
 * Moves a tab beside another; which tab is on screen, and every page, stay as
 * they are. The preview tab keeps the first place: it neither moves nor lets
 * another tab before it.
 */
export function moveCodevalancheUserBrowserTab(
  state: CodevalancheUserBrowserTabsState,
  tabId: string,
  targetId: string,
  position: "before" | "after",
): CodevalancheUserBrowserTabsState {
  const tab = state.tabs.find((candidate) => candidate.id === tabId)
  const target = state.tabs.find((candidate) => candidate.id === targetId)
  if (!tab || !target || tab === target || tab.kind === "preview") return state
  const tabs = state.tabs.filter((candidate) => candidate !== tab)
  tabs.splice(tabs.indexOf(target) + (position === "after" || target.kind === "preview" ? 1 : 0), 0, tab)
  if (tabs.every((candidate, index) => candidate === state.tabs[index])) return state
  return { tabs, activeTabId: state.activeTabId, version: state.version + 1 }
}

/** Unknown tabId and re-selecting the active tab are identity no-ops. */
export function selectCodevalancheUserBrowserTab(
  state: CodevalancheUserBrowserTabsState,
  tabId: string,
): CodevalancheUserBrowserTabsState {
  if (state.activeTabId === tabId) return state
  if (!state.tabs.some((tab) => tab.id === tabId)) return state
  return { tabs: state.tabs, activeTabId: tabId, version: state.version + 1 }
}

/**
 * Points a tab at a new document: sets the url and clears title/favicon,
 * because metadata from the previous document would be a lie about the next
 * one. Navigating to the current url of an already-blank-metadata tab
 * changes nothing and returns the same state object.
 */
export function navigateCodevalancheUserBrowserTab(
  state: CodevalancheUserBrowserTabsState,
  tabId: string,
  url: string,
): CodevalancheUserBrowserTabsState {
  const tab = state.tabs.find((candidate) => candidate.id === tabId)
  if (!tab) return state
  if (tab.url === url && tab.title === "") return state
  // WebView2 tells a name or an icon again only when it differs from the one before:
  // the same address keeps its name, and a page of the same site its icon.
  const title = tab.url === url ? tab.title : ""
  const faviconUrl = originOf(tab.url) === originOf(url) ? tab.faviconUrl : null
  const leaving = tab.pageOrigin !== undefined && tab.pageOrigin !== originOf(url)
  const tabs = state.tabs.map((candidate) =>
    candidate.id === tabId ? { ...candidate, url, title, faviconUrl, leaving } : candidate,
  )
  return { tabs, activeTabId: state.activeTabId, version: state.version + 1 }
}

export type CodevalancheUserBrowserTabMetadataPatch = {
  readonly url?: string
  readonly title?: string
  readonly faviconUrl?: string | null
  readonly loading?: boolean
}

/**
 * Merges what the guest reported about its page (final url, document title,
 * favicon, whether it loads). Fields absent from the patch stay untouched; a
 * patch that changes no field returns the same state object.
 */
export function updateCodevalancheUserBrowserTabMetadata(
  state: CodevalancheUserBrowserTabsState,
  tabId: string,
  patch: CodevalancheUserBrowserTabMetadataPatch,
): CodevalancheUserBrowserTabsState {
  const tab = state.tabs.find((candidate) => candidate.id === tabId)
  if (!tab) return state
  const url = patch.url ?? tab.url
  const title = patch.title ?? tab.title
  const faviconUrl = patch.faviconUrl === undefined ? tab.faviconUrl : patch.faviconUrl
  const loading = patch.loading ?? tab.loading ?? false
  if (url === tab.url && title === tab.title && faviconUrl === tab.faviconUrl && loading === (tab.loading ?? false)) return state
  const tabs = state.tabs.map((candidate) =>
    candidate.id === tabId ? { ...candidate, url, title, faviconUrl, loading } : candidate,
  )
  return { tabs, activeTabId: state.activeTabId, version: state.version + 1 }
}

function originOf(url: string): string | null {
  return URL.canParse(url) ? new URL(url).origin : null
}

/**
 * A new document begins to arrive in a tab. Pages of one site keep the name
 * and icon on screen until the next page says its own, so moving around a site
 * does not flicker; a page of another site never wears the previous one's.
 */
export function beginCodevalancheUserBrowserTabDocument(
  state: CodevalancheUserBrowserTabsState,
  tabId: string,
  url: string,
): CodevalancheUserBrowserTabsState {
  const tab = state.tabs.find((candidate) => candidate.id === tabId)
  if (!tab) return state
  const pageOrigin = originOf(url)
  const sameSite = pageOriginOf(tab) === pageOrigin
  if (sameSite && tab.pageOrigin === pageOrigin && !tab.leaving) return state
  const page = sameSite ? { title: tab.title, faviconUrl: tab.faviconUrl } : { title: "", faviconUrl: null }
  const tabs = state.tabs.map((candidate) => candidate.id === tabId ? { ...candidate, ...page, pageOrigin, leaving: false } : candidate)
  return { tabs, activeTabId: state.activeTabId, version: state.version + 1 }
}

const pageOriginOf = (tab: CodevalancheUserBrowserTab) => tab.pageOrigin === undefined ? originOf(tab.url) : tab.pageOrigin

/**
 * The name or icon a page says it has. Only the page that is in the tab may
 * say it: the one being left still runs until the next begins to arrive, and a
 * picture can come after its page has gone.
 */
export function nameCodevalancheUserBrowserTabPage(
  state: CodevalancheUserBrowserTabsState,
  tabId: string,
  pageUrl: string,
  patch: Pick<CodevalancheUserBrowserTabMetadataPatch, "title" | "faviconUrl">,
): CodevalancheUserBrowserTabsState {
  const tab = state.tabs.find((candidate) => candidate.id === tabId)
  if (!tab || tab.leaving || pageOriginOf(tab) !== originOf(pageUrl)) return state
  return updateCodevalancheUserBrowserTabMetadata(state, tabId, patch)
}

function resolveSurvivingActiveTabId(
  originalTabs: readonly CodevalancheUserBrowserTab[],
  removedTabIds: ReadonlySet<string>,
  activeTabId: string | null,
): string | null {
  if (activeTabId === null || !removedTabIds.has(activeTabId)) {
    return activeTabId
  }
  const activeIndex = originalTabs.findIndex((tab) => tab.id === activeTabId)
  for (let index = activeIndex + 1; index < originalTabs.length; index += 1) {
    const candidate = originalTabs[index]
    if (candidate && !removedTabIds.has(candidate.id)) {
      return candidate.id
    }
  }
  for (let index = activeIndex - 1; index >= 0; index -= 1) {
    const candidate = originalTabs[index]
    if (candidate && !removedTabIds.has(candidate.id)) {
      return candidate.id
    }
  }
  return null
}

/**
 * Mirrors the workspace preview lifecycle into the tab strip. With a running
 * preview (`previewUrl` non-null) the result has exactly one preview tab,
 * pinned first, showing that url - created if missing, moved/updated if not.
 * A url change clears title/favicon like any navigation. With `previewUrl`
 * null every preview tab is removed. When the strip already satisfies the
 * requested shape the same state object comes back.
 *
 * This function only mirrors: it never starts or stops the preview, and it
 * never steals activation from a tab the user is on (it activates the
 * preview tab only when the strip was empty, to keep null-iff-empty).
 */
export function ensureCodevalancheUserBrowserPreviewTab(
  state: CodevalancheUserBrowserTabsState,
  previewUrl: string | null,
  createTabId: CodevalancheUserBrowserTabIdFactory = createDefaultCodevalancheUserBrowserTabId,
): CodevalancheUserBrowserTabsState {
  const previewTabs = state.tabs.filter((tab) => tab.kind === "preview")

  if (previewUrl === null) {
    if (previewTabs.length === 0) {
      return state
    }
    const removedTabIds = new Set(previewTabs.map((tab) => tab.id))
    const tabs = state.tabs.filter((tab) => !removedTabIds.has(tab.id))
    const activeTabId = resolveSurvivingActiveTabId(state.tabs, removedTabIds, state.activeTabId)
    return { tabs, activeTabId, version: state.version + 1 }
  }

  const canonical = previewTabs[0]
  if (!canonical) {
    const tab: CodevalancheUserBrowserTab = {
      id: createTabId(),
      kind: "preview",
      url: previewUrl,
      title: "",
      faviconUrl: null,
    }
    return {
      tabs: [tab, ...state.tabs],
      activeTabId: state.activeTabId ?? tab.id,
      version: state.version + 1,
    }
  }

  const urlChanged = canonical.url !== previewUrl
  const isFirst = state.tabs[0]?.id === canonical.id
  const hasExtraPreviewTabs = previewTabs.length > 1
  if (!urlChanged && isFirst && !hasExtraPreviewTabs) {
    return state
  }
  const nextCanonical: CodevalancheUserBrowserTab = urlChanged
    ? { ...canonical, url: previewUrl, title: "", faviconUrl: null }
    : canonical
  const rest = state.tabs.filter((tab) => tab.kind !== "preview")
  // A state produced by this module never holds two preview tabs, but the
  // postcondition ("exactly one") must hold for any input: extras collapse
  // into the canonical tab, inheriting activation if one of them had it.
  const removedExtraIds = new Set(
    previewTabs.filter((tab) => tab.id !== canonical.id).map((tab) => tab.id),
  )
  const activeTabId =
    state.activeTabId !== null && removedExtraIds.has(state.activeTabId)
      ? canonical.id
      : state.activeTabId
  return { tabs: [nextCanonical, ...rest], activeTabId, version: state.version + 1 }
}
