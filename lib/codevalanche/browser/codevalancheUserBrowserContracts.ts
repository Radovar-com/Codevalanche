/**
 * Shared contracts for Codevalanche's in-app user browser (the
 * transplant, 2026-08-10 owner decision).
 *
 * The browser is a real multi-tab surface: tab state lives in the renderer as
 * versioned snapshots (a stale update can never roll the chrome back), web
 * tabs render in native child views owned by the desktop authority, while the
 * renderer owns tab metadata and measured layout only. The workspace preview
 * participates as one tab kind among others - the browser never gates on the
 * preview lifecycle.
 *
 * Renderer lifecycle and shared types live here. Other runtime logic lives in:
 *  - app/studio/_components/codevalancheStudioUserBrowserTabsModel.ts (tab ops)
 *  - app/studio/_components/codevalancheStudioUserBrowserSuggestions.ts (address bar)
 *  - app/studio/_components/codevalancheStudioUserBrowserHistory.ts (per-workspace history)
 *  - lib/desktop/local-models/codevalancheDesktopLocalServerProcesses.ts (local server truth)
 *  - desktop/src-tauri/src/window/user_browser_windows.rs (native lifecycle)
 */

import type {
  CodevalancheDesktopHostUserBrowserBounds,
  CodevalancheDesktopHostUserBrowserCutout,
  CodevalancheDesktopHostUserBrowserEvent,
  CodevalancheDesktopHostUserBrowserLifecycleError,
  CodevalancheDesktopHostUserBrowserLifecycleResult,
} from "../../desktop/host-contract/codevalancheDesktopHostUserBrowserSchemas.ts"

/**
 * "figma" (22 Oct 2026) is a page tab like "web" - the same native view and
 * browser profile, showing figma.com itself - that starts on the Figma start
 * screen instead of the blank home while it has no address.
 */
export type CodevalancheUserBrowserTabKind = "preview" | "web" | "figma"

/** The kinds a native page view shows (everything but the workspace preview frame). */
export function isCodevalancheUserBrowserPageTabKind(kind: CodevalancheUserBrowserTabKind): kind is "web" | "figma" {
  return kind === "web" || kind === "figma"
}

export type CodevalancheUserBrowserTab = {
  readonly id: string
  readonly kind: CodevalancheUserBrowserTabKind
  /** Current target/committed URL. Empty string means a blank new tab (home). */
  readonly url: string
  /** Last known document title; empty until the page reports one. */
  readonly title: string
  readonly faviconUrl: string | null
}

export type CodevalancheUserBrowserTabsState = {
  readonly tabs: readonly CodevalancheUserBrowserTab[]
  readonly activeTabId: string | null
  /** Monotonic; every mutation increments it exactly once. */
  readonly version: number
}

export type CodevalancheUserBrowserHistoryEntry = {
  readonly url: string
  readonly title: string
}

type CodevalancheUserBrowserSuggestionKind = "navigate" | "search" | "tab" | "history"

export type CodevalancheUserBrowserSuggestion = {
  readonly id: string
  readonly kind: CodevalancheUserBrowserSuggestionKind
  readonly title: string
  readonly detail: string
  readonly url: string
  /** Present only for kind "tab": selecting focuses that tab instead of navigating. */
  readonly tabId?: string
}

/** Neutral bridge surface exposed at window.codevalancheDesktop.userBrowser. */
export type CodevalancheDesktopUserBrowserBridge = {
  createTab: (
    workspaceId: string,
    tabId: string,
    url: string,
    bounds: CodevalancheDesktopHostUserBrowserBounds,
    visible: boolean,
    /** Owner, 12 Oct 2026: the conversation whose tab it is; only that conversation's run works it. */
    owner?: string,
  ) => Promise<CodevalancheDesktopHostUserBrowserLifecycleResult>
  navigateTab: (
    tabId: string,
    url: string,
  ) => Promise<CodevalancheDesktopHostUserBrowserLifecycleResult>
  /** Optional for compatibility with shells predating native history support. */
  traverseHistory?: (
    tabId: string,
    direction: "back" | "forward",
  ) => Promise<CodevalancheDesktopHostUserBrowserLifecycleResult>
  setTabBounds: (
    tabId: string,
    bounds: CodevalancheDesktopHostUserBrowserBounds,
  ) => Promise<CodevalancheDesktopHostUserBrowserLifecycleResult>
  setTabVisibility: (
    tabId: string,
    visible: boolean,
  ) => Promise<CodevalancheDesktopHostUserBrowserLifecycleResult>
  /** Opens the tab's window where renderer layers lie over it; an empty list makes it whole. Optional: older shells lack it. */
  setTabCutouts?: (
    tabId: string,
    cutouts: readonly CodevalancheDesktopHostUserBrowserCutout[],
  ) => Promise<CodevalancheDesktopHostUserBrowserLifecycleResult>
  closeTab: (
    tabId: string,
  ) => Promise<CodevalancheDesktopHostUserBrowserLifecycleResult>
  onUserBrowserEvent: (
    listener: (event: CodevalancheDesktopHostUserBrowserEvent) => void,
  ) => () => void
  /**
   * Runs Studio-authored script in one of the Studio's own tabs; the page
   * answers through `inspector` events. Optional: a shell that predates it
   * still opens tabs, it just cannot annotate them.
   */
  evalScript?: (
    tabId: string,
    script: string,
  ) => Promise<CodevalancheDesktopHostUserBrowserLifecycleResult>
}

type CodevalancheUserBrowserSurfaceRectangle = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export type CodevalancheUserBrowserNativeSurfaceElement = {
  getBoundingClientRect: () => CodevalancheUserBrowserSurfaceRectangle
}

export type CodevalancheUserBrowserResizeObserver = {
  observe: (surface: CodevalancheUserBrowserNativeSurfaceElement) => void
  disconnect: () => void
}

export type CodevalancheUserBrowserVisibilityCoordinator = {
  register: (
    participantId: string,
    applyVisibility: (visible: boolean) => Promise<boolean>,
  ) => {
    retire: () => Promise<boolean>
    remove: () => void
  }
  select: (participantId: string, visible: boolean) => Promise<void>
  refresh: () => Promise<void>
}

export function createCodevalancheUserBrowserVisibilityCoordinator(): CodevalancheUserBrowserVisibilityCoordinator {
  type Participant = {
    readonly applyVisibility: (visible: boolean) => Promise<boolean>
    hidden: boolean
    hideFailed: boolean
    retiring: boolean
  }
  const participants = new Map<string, Participant[]>()
  let desiredSelectedParticipantId: string | null = null
  let transition = Promise.resolve()

  function reconcile(): Promise<void> {
    const next = transition.catch(() => undefined).then(async () => {
      const selectedParticipantId = desiredSelectedParticipantId
      const selected = selectedParticipantId
        ? participants.get(selectedParticipantId)?.findLast((participant) => !participant.retiring)
        : undefined
      let everyOtherTabHidden = true
      for (const [participantId, registrations] of participants) {
        for (const participant of registrations) {
          const mustHide = participant.retiring
            || participantId !== selectedParticipantId
            || participant !== selected
          if (!mustHide) continue
          if (participant.retiring && participant.hideFailed) {
            everyOtherTabHidden = false
            continue
          }
          participant.hidden = await participant.applyVisibility(false)
          if (!participant.hidden) {
            if (participant.retiring) participant.hideFailed = true
            everyOtherTabHidden = false
          }
        }
      }
      if (
        !everyOtherTabHidden
        || selectedParticipantId !== desiredSelectedParticipantId
        || !selected
        || selected.retiring
      ) return
      selected.hidden = !await selected.applyVisibility(true)
    })
    transition = next
    return next
  }

  return {
    register(participantId, applyVisibility) {
      const participant: Participant = {
        applyVisibility,
        hidden: true,
        hideFailed: false,
        retiring: false,
      }
      const registrations = participants.get(participantId) ?? []
      participants.set(participantId, [...registrations, participant])
      return {
        retire() {
          participant.retiring = true
          const remaining = participants.get(participantId)?.some((candidate) => !candidate.retiring) === true
          if (desiredSelectedParticipantId === participantId && !remaining) {
            desiredSelectedParticipantId = null
          }
          return reconcile().then(() => participant.hidden)
        },
        remove() {
          const current = participants.get(participantId)
          if (!current?.includes(participant)) return
          const remaining = current.filter((candidate) => candidate !== participant)
          if (remaining.length > 0) participants.set(participantId, remaining)
          else participants.delete(participantId)
          if (
            desiredSelectedParticipantId === participantId
            && !remaining.some((candidate) => !candidate.retiring)
          ) desiredSelectedParticipantId = null
          void reconcile()
        },
      }
    },
    select(participantId, visible) {
      if (visible) desiredSelectedParticipantId = participantId
      else if (desiredSelectedParticipantId === participantId) desiredSelectedParticipantId = null
      return reconcile()
    },
    refresh: reconcile,
  }
}

/**
 * Is the native surface covered by a modal? (D68, 2026-09-06)
 *
 * The native tab is a child WINDOW, not a DOM node: nothing the renderer
 * paints can cover it, so on the installed 0.2.7006 example.com sat on top of
 * the Settings dialog and of the onboarding overlay. The renderer's modals are
 * Radix dialogs, which leave two marks while open: `data-scroll-locked` on the
 * body (react-remove-scroll) and `aria-hidden="true"` on every sibling of the
 * dialog (aria-hidden's hideOthers), so the surface's own ancestors carry it.
 * Either mark means "covered"; the surface hides and comes back when they go.
 */
export type CodevalancheUserBrowserObscurableSurface = {
  readonly parentElement: { closest: (selector: string) => unknown } | null
}

export function isCodevalancheUserBrowserSurfaceObscured(input: {
  readonly surface: CodevalancheUserBrowserObscurableSurface | null
  readonly body: { hasAttribute: (name: string) => boolean } | null
}): boolean {
  if (input.body?.hasAttribute("data-scroll-locked")) return true
  return Boolean(input.surface?.parentElement?.closest('[aria-hidden="true"]'))
}

export function observeCodevalancheUserBrowserSurfaceObscured(input: {
  readonly surface: CodevalancheUserBrowserObscurableSurface | null
  readonly document: {
    readonly body: { hasAttribute: (name: string) => boolean } | null
    readonly documentElement: unknown
  }
  readonly createMutationObserver: (callback: () => void) => {
    observe: (target: unknown, options: { attributes: boolean; subtree: boolean; attributeFilter: string[] }) => void
    disconnect: () => void
  } | null
  readonly onChange: (obscured: boolean) => void
}): () => void {
  let last: boolean | null = null
  const read = () => {
    const next = isCodevalancheUserBrowserSurfaceObscured({ surface: input.surface, body: input.document.body })
    if (next === last) return
    last = next
    input.onChange(next)
  }
  read()
  const observer = input.createMutationObserver(read)
  observer?.observe(input.document.documentElement, {
    attributes: true,
    subtree: true,
    attributeFilter: ["aria-hidden", "data-scroll-locked"],
  })
  return () => observer?.disconnect()
}

/**
 * Owner, 12 Oct 2026: keeps a conversation's native tabs live while that
 * conversation is not on screen (app/studio/_components/codevalancheStudioBrowserConversationTabs.ts).
 * A session takes over a kept tab instead of creating it, says which tabs it
 * created, and on dispose, once its tab is hidden, asks whether the tab is
 * kept (live, hidden) or closed.
 */
export type CodevalancheUserBrowserNativeTabKeeper = {
  /** True when a live tab of this id is kept: the session takes it over as it is. */
  readonly adopt: (tabId: string, bounds: CodevalancheDesktopHostUserBrowserBounds) => boolean
  readonly created: (tabId: string, bounds: CodevalancheDesktopHostUserBrowserBounds) => void
  /** The session lets go of its hidden tab: true keeps it live, false closes it now. */
  readonly release: (tabId: string) => boolean
  /** The tab is gone (closed, or found gone when taken over). */
  readonly closed: (tabId: string) => void
}

export type CodevalancheUserBrowserNativeSurfaceSession = {
  updateNavigationIntent: (intent: CodevalancheUserBrowserNavigationIntent) => void
  updateVisibility: (visible: boolean) => void
  dispose: () => void
}

type CodevalancheUserBrowserTabHistory = {
  readonly entries: readonly string[]
  readonly index: number
}

function createCodevalancheUserBrowserTabHistory(url = ""): CodevalancheUserBrowserTabHistory {
  return url && url !== "about:blank"
    ? { entries: [url], index: 0 }
    : { entries: [], index: -1 }
}

function pushCodevalancheUserBrowserTabHistory(
  history: CodevalancheUserBrowserTabHistory,
  url: string,
): CodevalancheUserBrowserTabHistory {
  if (!url || url === "about:blank" || history.entries[history.index] === url) return history
  const entries = [...history.entries.slice(0, history.index + 1), url]
  return { entries, index: entries.length - 1 }
}

function replaceCodevalancheUserBrowserTabHistory(
  history: CodevalancheUserBrowserTabHistory,
  url: string,
): CodevalancheUserBrowserTabHistory {
  if (!url || url === "about:blank") return history
  if (history.index < 0) return createCodevalancheUserBrowserTabHistory(url)
  if (history.entries[history.index] === url) return history
  const entries = history.entries.slice()
  entries[history.index] = url
  return { entries, index: history.index }
}

function moveCodevalancheUserBrowserTabHistory(
  history: CodevalancheUserBrowserTabHistory,
  delta: -1 | 1,
): { readonly history: CodevalancheUserBrowserTabHistory; readonly url: string } | null {
  const index = history.index + delta
  const url = history.entries[index]
  if (index < 0 || !url) return null
  return { history: { entries: history.entries, index }, url }
}

export type CodevalancheUserBrowserNavigationIntent = {
  readonly revision: number
  readonly url: string
}

export type CodevalancheUserBrowserTabNavigation = {
  readonly committedUrl: string
  readonly history: CodevalancheUserBrowserTabHistory
  readonly pendingCommitUrl: string | null
  readonly intent: CodevalancheUserBrowserNavigationIntent | null
  readonly nextRevision: number
}

export function createCodevalancheUserBrowserTabNavigation(url = ""): CodevalancheUserBrowserTabNavigation {
  const normalizedUrl = url === "about:blank" ? "" : url
  return {
    committedUrl: "",
    history: createCodevalancheUserBrowserTabHistory(normalizedUrl),
    pendingCommitUrl: normalizedUrl || null,
    intent: null,
    nextRevision: 1,
  }
}

export function requestCodevalancheUserBrowserTabNavigation(
  navigation: CodevalancheUserBrowserTabNavigation,
  url: string,
): CodevalancheUserBrowserTabNavigation {
  const intent = { revision: navigation.nextRevision, url }
  return {
    ...navigation,
    history: pushCodevalancheUserBrowserTabHistory(navigation.history, url),
    pendingCommitUrl: url,
    intent,
    nextRevision: navigation.nextRevision + 1,
  }
}

export function reloadCodevalancheUserBrowserTabNavigation(
  navigation: CodevalancheUserBrowserTabNavigation,
): CodevalancheUserBrowserTabNavigation {
  const url = navigation.history.entries[navigation.history.index] || navigation.committedUrl
  if (!url) return navigation
  return {
    ...navigation,
    pendingCommitUrl: url,
    intent: { revision: navigation.nextRevision, url },
    nextRevision: navigation.nextRevision + 1,
  }
}

export function moveCodevalancheUserBrowserTabNavigation(
  navigation: CodevalancheUserBrowserTabNavigation,
  delta: -1 | 1,
): { readonly navigation: CodevalancheUserBrowserTabNavigation; readonly url: string } | null {
  const movement = moveCodevalancheUserBrowserTabHistory(navigation.history, delta)
  if (!movement) return null
  return {
    url: movement.url,
    navigation: {
      ...navigation,
      history: movement.history,
      pendingCommitUrl: movement.url,
      intent: { revision: navigation.nextRevision, url: movement.url },
      nextRevision: navigation.nextRevision + 1,
    },
  }
}

export function commitCodevalancheUserBrowserTabNavigation(
  navigation: CodevalancheUserBrowserTabNavigation,
  url: string,
): CodevalancheUserBrowserTabNavigation {
  const history = navigation.pendingCommitUrl
    ? replaceCodevalancheUserBrowserTabHistory(navigation.history, url)
    : pushCodevalancheUserBrowserTabHistory(navigation.history, url)
  return {
    ...navigation,
    committedUrl: url,
    history,
    pendingCommitUrl: null,
    intent: null,
  }
}

export type CodevalancheUserBrowserNativeEventAction =
  | { readonly type: "commitNavigation"; readonly tabId: string; readonly url: string }
  | { readonly type: "historyChanged"; readonly tabId: string; readonly canGoBack: boolean; readonly canGoForward: boolean }
  | { readonly type: "openTab"; readonly sourceTabId: string; readonly url: string }
  | { readonly type: "navigationDenied" | "popupDenied"; readonly tabId: string; readonly url: string }
  | { readonly type: "downloadRefused"; readonly tabId: string; readonly url: string }
  | { readonly type: "permissionDenied"; readonly tabId: string; readonly permissionKind: number }
  | { readonly type: "titleChanged"; readonly tabId: string; readonly url: string; readonly title: string }

const nativeTabOperationQueues = new Map<string, Promise<void>>()

/** One native tab's operations, in order: create, navigate, show, close (and a kept tab's, owner 12 Oct 2026). */
export function queueCodevalancheUserBrowserTabOperation(tabId: string, operation: () => Promise<void>): Promise<void> {
  const previous = nativeTabOperationQueues.get(tabId) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(operation)
  nativeTabOperationQueues.set(tabId, next)
  void next.finally(() => {
    if (nativeTabOperationQueues.get(tabId) === next) {
      nativeTabOperationQueues.delete(tabId)
    }
  }).catch(() => undefined)
  return next
}

/** Serializes native history with navigation and close; never reloads a URL. */
export async function traverseCodevalancheUserBrowserNativeHistory(
  bridge: CodevalancheDesktopUserBrowserBridge,
  tabId: string,
  direction: "back" | "forward",
): Promise<CodevalancheDesktopHostUserBrowserLifecycleResult> {
  const traverse = bridge.traverseHistory
  if (typeof traverse !== "function") return { ok: false, error: "host_authority_unavailable" }
  let result: CodevalancheDesktopHostUserBrowserLifecycleResult = { ok: false, error: "user_browser_operation_failed" }
  await queueCodevalancheUserBrowserTabOperation(tabId, async () => {
    try { result = await traverse.call(bridge, tabId, direction) } catch { /* The typed failure above remains. */ }
  })
  return result
}

function measureCodevalancheUserBrowserSurface(
  surface: CodevalancheUserBrowserNativeSurfaceElement,
  viewport: CodevalancheUserBrowserSurfaceRectangle,
  containing: CodevalancheUserBrowserSurfaceRectangle | null,
): CodevalancheDesktopHostUserBrowserBounds | null {
  const rectangle = surface.getBoundingClientRect()
  const rectangles = containing ? [rectangle, viewport, containing] : [rectangle, viewport]
  if (rectangles.some((candidate) => ![
    candidate.x,
    candidate.y,
    candidate.width,
    candidate.height,
  ].every(Number.isFinite))) return null
  if (rectangles.some((candidate) => candidate.width <= 0 || candidate.height <= 0)) return null
  const left = Math.max(0, ...rectangles.map((candidate) => candidate.x))
  const top = Math.max(0, ...rectangles.map((candidate) => candidate.y))
  const right = Math.min(...rectangles.map((candidate) => candidate.x + candidate.width))
  const bottom = Math.min(...rectangles.map((candidate) => candidate.y + candidate.height))
  const x = Math.round(left)
  const y = Math.round(top)
  const width = Math.round(right) - x
  const height = Math.round(bottom) - y
  if (width < 1 || height < 1) return null
  return {
    x: Math.min(32_768, x),
    y: Math.min(32_768, y),
    width: Math.min(32_768, width),
    height: Math.min(32_768, height),
  }
}

function sameCodevalancheUserBrowserBounds(
  left: CodevalancheDesktopHostUserBrowserBounds,
  right: CodevalancheDesktopHostUserBrowserBounds,
): boolean {
  return left.x === right.x
    && left.y === right.y
    && left.width === right.width
    && left.height === right.height
}

/**
 * Owns one renderer-side native-tab lifecycle. It carries no native handle:
 * only the tab id, desired URL/visibility, and the latest logical DOM bounds.
 */
export function createCodevalancheUserBrowserNativeSurfaceSession(input: {
  readonly bridge: CodevalancheDesktopUserBrowserBridge
  readonly workspaceId: string
  readonly tabId: string
  readonly initialUrl: string
  readonly initialVisible: boolean
  readonly surface: CodevalancheUserBrowserNativeSurfaceElement
  readonly getViewportRectangle: () => CodevalancheUserBrowserSurfaceRectangle
  readonly getContainingRectangle: () => CodevalancheUserBrowserSurfaceRectangle | null
  readonly createResizeObserver: (
    callback: () => void,
  ) => CodevalancheUserBrowserResizeObserver
  readonly addGeometryListener: (callback: () => void) => () => void
  readonly requestAnimationFrame: (callback: () => void) => number
  readonly cancelAnimationFrame: (frameId: number) => void
  readonly visibilityCoordinator?: CodevalancheUserBrowserVisibilityCoordinator
  readonly onRefusal?: (error: CodevalancheDesktopHostUserBrowserLifecycleError) => void
  /** Owner, 12 Oct 2026: the conversation's owner its tab carries, and the keeper of its tabs. */
  readonly owner?: string
  readonly keeper?: CodevalancheUserBrowserNativeTabKeeper
}): CodevalancheUserBrowserNativeSurfaceSession {
  let created = false
  let createQueued = false
  let disposed = false
  let desiredVisible = input.initialVisible
  let appliedVisible = false
  let desiredBounds = measureCodevalancheUserBrowserSurface(
    input.surface,
    input.getViewportRectangle(),
    input.getContainingRectangle(),
  )
  let appliedBounds: CodevalancheDesktopHostUserBrowserBounds | null = null
  let desiredNavigationIntent: CodevalancheUserBrowserNavigationIntent | null = null
  let appliedNavigationRevision = 0
  let attemptedNavigationRevision = 0
  let animationFrameId: number | null = null
  const visibilityCoordinator = input.visibilityCoordinator
    ?? createCodevalancheUserBrowserVisibilityCoordinator()
  const visibilityParticipantId = `${input.workspaceId}\0${input.tabId}`

  function run(operation: () => Promise<CodevalancheDesktopHostUserBrowserLifecycleResult>): Promise<boolean> {
    return operation()
      .then((result) => {
        if (!result.ok && !disposed) input.onRefusal?.(result.error)
        return result.ok
      })
      .catch(() => {
        if (!disposed) input.onRefusal?.("user_browser_operation_failed")
        return false
      })
  }

  function queue(operation: () => Promise<void>): Promise<void> {
    return queueCodevalancheUserBrowserTabOperation(input.tabId, operation)
  }

  async function applyVisibilityNow(requestedVisible: boolean): Promise<boolean> {
    if (!created) return !requestedVisible
    if (disposed && requestedVisible) return false
    const boundsAreCurrent = desiredBounds !== null
      && appliedBounds !== null
      && sameCodevalancheUserBrowserBounds(desiredBounds, appliedBounds)
    const navigationIsCurrent = desiredNavigationIntent === null
      || appliedNavigationRevision >= desiredNavigationIntent.revision
    const visible = requestedVisible
      && !disposed
      && desiredVisible
      && boundsAreCurrent
      && navigationIsCurrent
    if (visible === appliedVisible) return true
    if (!await run(() => input.bridge.setTabVisibility(input.tabId, visible))) return false
    appliedVisible = visible
    return true
  }

  function applyCoordinatedVisibility(visible: boolean): Promise<boolean> {
    return queue(async () => {
      await applyVisibilityNow(visible)
    }).then(() => appliedVisible === visible)
  }

  async function applyDesiredNavigationNow(initialUrlAlreadyLoaded = false): Promise<boolean> {
    if (disposed || !desiredNavigationIntent) return !disposed
    if (desiredNavigationIntent.revision <= appliedNavigationRevision) return true
    if (desiredNavigationIntent.revision <= attemptedNavigationRevision) return false
    const intentToApply = desiredNavigationIntent
    attemptedNavigationRevision = intentToApply.revision
    if (!initialUrlAlreadyLoaded || intentToApply.url !== input.initialUrl) {
      if (!await run(() => input.bridge.navigateTab(input.tabId, intentToApply.url))) return false
    }
    appliedNavigationRevision = intentToApply.revision
    return true
  }

  function queueCreate(): void {
    if (disposed || created || createQueued || !desiredBounds) return
    createQueued = true
    queue(async () => {
      if (disposed || created || !desiredBounds) {
        createQueued = false
        return
      }
      const bounds = desiredBounds
      // Owner, 12 Oct 2026: the conversation's tab kept live while it was not
      // on screen is taken over as it is, at this surface's place.
      if (input.keeper?.adopt(input.tabId, bounds)) {
        const placed = await input.bridge.setTabBounds(input.tabId, bounds).catch(() => null)
        if (placed?.ok) {
          createQueued = false
          created = true
          appliedBounds = bounds
          if (!await applyDesiredNavigationNow(true)) return
          if (!disposed) void visibilityCoordinator.refresh()
          return
        }
        input.keeper.closed(input.tabId) // Gone meanwhile: created again below.
      }
      const result = await (input.owner === undefined
        ? input.bridge.createTab(input.workspaceId, input.tabId, input.initialUrl, bounds, false)
        : input.bridge.createTab(input.workspaceId, input.tabId, input.initialUrl, bounds, false, input.owner)
      ).catch(() => ({ ok: false, error: "user_browser_operation_failed" } as const))
      createQueued = false
      if (!result.ok) {
        if (!disposed) input.onRefusal?.(result.error)
        return
      }
      created = true
      input.keeper?.created(input.tabId, bounds)
      appliedBounds = bounds
      if (desiredBounds && !sameCodevalancheUserBrowserBounds(bounds, desiredBounds)) {
        const currentBounds = desiredBounds
        if (!await run(() => input.bridge.setTabBounds(input.tabId, currentBounds))) {
          await applyVisibilityNow(false)
          return
        }
        appliedBounds = currentBounds
      }
      if (!await applyDesiredNavigationNow(true)) return
      if (!disposed) void visibilityCoordinator.refresh()
    })
  }

  function reconcileGeometry(): void {
    if (disposed) return
    const nextBounds = measureCodevalancheUserBrowserSurface(
      input.surface,
      input.getViewportRectangle(),
      input.getContainingRectangle(),
    )
    const changed = nextBounds === null
      ? desiredBounds !== null
      : desiredBounds === null || !sameCodevalancheUserBrowserBounds(desiredBounds, nextBounds)
    const publicationPending = nextBounds !== null
      && created
      && (!appliedBounds || !sameCodevalancheUserBrowserBounds(appliedBounds, nextBounds))
    if (!changed && !publicationPending) return
    desiredBounds = nextBounds
    if (!nextBounds) {
      void visibilityCoordinator.refresh()
      return
    }
    if (!created) {
      queueCreate()
      return
    }
    queue(async () => {
      if (!created || disposed || !desiredBounds) return
      const bounds = desiredBounds
      if (!appliedBounds || !sameCodevalancheUserBrowserBounds(appliedBounds, bounds)) {
        if (!await run(() => input.bridge.setTabBounds(input.tabId, bounds))) {
          await applyVisibilityNow(false)
          return
        }
        appliedBounds = bounds
      }
      void visibilityCoordinator.refresh()
    })
  }

  function schedulePositionFrame(): void {
    if (disposed || !desiredVisible || animationFrameId !== null) return
    animationFrameId = input.requestAnimationFrame(() => {
      animationFrameId = null
      reconcileGeometry()
      schedulePositionFrame()
    })
  }

  const resizeObserver = input.createResizeObserver(reconcileGeometry)
  resizeObserver.observe(input.surface)
  const removeGeometryListener = input.addGeometryListener(() => {
    reconcileGeometry()
    schedulePositionFrame()
  })
  const visibilityRegistration = visibilityCoordinator.register(
    visibilityParticipantId,
    applyCoordinatedVisibility,
  )
  queueCreate()
  schedulePositionFrame()
  void visibilityCoordinator.select(visibilityParticipantId, desiredVisible)

  return {
    updateNavigationIntent(intent) {
      if (disposed || intent.revision <= (desiredNavigationIntent?.revision ?? appliedNavigationRevision)) return
      desiredNavigationIntent = intent
      if (!created) {
        queueCreate() // Explicit intent retries an absent view; RAF geometry stays quiescent.
        return
      }
      queue(async () => {
        if (!created) return
        if (!await applyVisibilityNow(false)) return
        if (await applyDesiredNavigationNow()) void visibilityCoordinator.refresh()
      })
    },
    updateVisibility(visible) {
      if (disposed || visible === desiredVisible) return
      desiredVisible = visible
      if (visible) {
        reconcileGeometry()
        queueCreate()
        schedulePositionFrame()
      } else if (animationFrameId !== null) {
        input.cancelAnimationFrame(animationFrameId)
        animationFrameId = null
      }
      void visibilityCoordinator.select(visibilityParticipantId, visible)
    },
    dispose() {
      if (disposed) return
      disposed = true
      resizeObserver.disconnect()
      removeGeometryListener()
      if (animationFrameId !== null) {
        input.cancelAnimationFrame(animationFrameId)
        animationFrameId = null
      }
      void visibilityRegistration.retire().then(() => queue(async () => {
        if (!created) {
          visibilityRegistration.remove()
          return
        }
        // Owner, 12 Oct 2026: a conversation's tab, hidden, stays live for it.
        if (input.keeper && !appliedVisible && input.keeper.release(input.tabId)) {
          created = false
          visibilityRegistration.remove()
          return
        }
        if (!await run(() => input.bridge.closeTab(input.tabId))) return
        input.keeper?.closed(input.tabId)
        appliedVisible = false
        created = false
        visibilityRegistration.remove()
      }))
    },
  }
}

/** The two events a document fires on its way out; `pagehide` is the one the shell reliably delivers. */
const CODEVALANCHE_USER_BROWSER_UNLOAD_EVENTS = ["pagehide", "beforeunload"] as const

export type CodevalancheUserBrowserUnloadEventTarget = {
  addEventListener: (type: string, listener: () => void) => void
  removeEventListener: (type: string, listener: () => void) => void
}

/**
 * Closes one native tab the moment its document starts unloading.
 *
 * A native tab is a CHILD webview of the Studio window, not a DOM node: when
 * the Studio document is replaced (a full navigation, a reload from any cause)
 * React's effect cleanup never runs, so `dispose()` above is never reached and
 * the child stays parked at its last bounds over whatever loads next. This is
 * the renderer-side half of the fix; the shell closes every child on its own
 * page-load signal as the authoritative half.
 *
 * Deliberately one direct `closeTab` and nothing else: no coordinator, no
 * queue, no await. An unloading page completes no promise, but the bridge call
 * itself posts the IPC message synchronously, and that is all that is needed.
 * Fires at most once per attachment; the returned function detaches it.
 */
export function closeCodevalancheUserBrowserTabOnDocumentUnload(input: {
  readonly bridge: Pick<CodevalancheDesktopUserBrowserBridge, "closeTab">
  readonly tabId: string
  readonly target: CodevalancheUserBrowserUnloadEventTarget
}): () => void {
  let fired = false
  const onUnload = () => {
    if (fired) return
    fired = true
    try {
      void input.bridge.closeTab(input.tabId).catch(() => undefined)
    } catch {
      // The bridge is gone with the document; there is nothing left to close.
    }
  }
  for (const type of CODEVALANCHE_USER_BROWSER_UNLOAD_EVENTS) input.target.addEventListener(type, onUnload)
  return () => {
    for (const type of CODEVALANCHE_USER_BROWSER_UNLOAD_EVENTS) input.target.removeEventListener(type, onUnload)
  }
}

/** Converts a validated native event into one tab-scoped renderer action. */
export function resolveCodevalancheUserBrowserNativeEventAction(
  event: CodevalancheDesktopHostUserBrowserEvent,
  knownTabIds: ReadonlySet<string>,
): CodevalancheUserBrowserNativeEventAction | null {
  if (!knownTabIds.has(event.tabId)) return null
  switch (event.type) {
    case "loadFinished":
    case "sameDocumentNavigation":
      return { type: "commitNavigation", tabId: event.tabId, url: event.url }
    case "historyChanged":
      return { type: "historyChanged", tabId: event.tabId, canGoBack: event.canGoBack, canGoForward: event.canGoForward }
    case "openUrlRequested":
      return { type: "openTab", sourceTabId: event.tabId, url: event.url }
    case "navigationDenied":
    case "popupDenied":
      return { type: event.type, tabId: event.tabId, url: event.url }
    case "downloadRefused":
      return { type: event.type, tabId: event.tabId, url: event.url }
    case "permissionDenied":
      return { type: event.type, tabId: event.tabId, permissionKind: event.permissionKind }
    case "titleChanged":
      return { type: event.type, tabId: event.tabId, url: event.url, title: event.title }
    // Inspector frames belong to the annotation transport, not to tab state.
    case "created":
    case "loadStarted":
    case "boundsChanged":
    case "visibilityChanged":
    case "closed":
    case "inspector":
      return null
  }
}

type CodevalancheLocalServerAddress = {
  readonly host: string
  readonly port: number
  readonly url: string
}

/**
 * A real OS process listening on a local TCP port - the truth behind the
 * browser's new-tab home. Shape: a local server process
 * (MIT-licensed donor); Windows cannot cheaply resolve a process cwd, so
 * attribution fields stop at command line + executable name.
 */
export type CodevalancheLocalServerProcess = {
  readonly id: string
  readonly pid: number
  /** Present only when the listing can attribute this process to a specific project. */
  readonly workspaceId?: string
  readonly displayName: string
  readonly command: string
  readonly args: string
  readonly ports: readonly number[]
  readonly addresses: readonly CodevalancheLocalServerAddress[]
}

/**
 * A dev server the WORKSPACE declares in `.claude/launch.json`. Known by
 * declaration, not by scanning: the row exists because the project says so,
 * and `running` is a loopback TCP probe of its declared port.
 */
export type CodevalancheWorkspaceLaunchServerRow = {
  readonly id: string
  readonly name: string
  readonly port: number
  readonly url: string
  readonly source: "launch.json"
  readonly running: boolean
}

export type CodevalancheLocalServersResponse = {
  readonly ok: boolean
  readonly generatedAt: string
  readonly servers: readonly CodevalancheLocalServerProcess[]
  /** Present when the request named a workspace; absent on older servers. */
  readonly launchServers?: readonly CodevalancheWorkspaceLaunchServerRow[]
  readonly error?: string
}
