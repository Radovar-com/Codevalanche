"use client"

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react"

import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import {
  CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT,
  readCodevalancheStudioNewChatRequestedWorkspaceId,
} from "./codevalancheStudioNewChatEvent.ts"
import {
  buildCodevalancheStudioConversationPaneKey,
  createCodevalancheStudioConversationPaneStore,
  isCodevalancheStudioConversationDraftHandoff,
} from "./codevalancheStudioConversationPanes.ts"
import type { CodevalancheStudioPaneLayoutScope as Scope } from "./codevalancheStudioPaneLayoutStorage.ts"
import {
  CODEVALANCHE_PANE_LAYOUT_LIMITS,
  closeAllCodevalanchePanes,
  closeCodevalanchePane,
  createEmptyCodevalanchePaneLayout,
  focusCodevalanchePane,
  isCodevalanchePaneContentNarrow,
  isCodevalanchePaneOpen,
  listCodevalanchePaneKinds,
  openCodevalanchePane,
  resolveCodevalanchePaneRegionWidth,
  restoreCodevalanchePaneMaximized,
  setCodevalanchePaneActiveTab,
  setCodevalanchePaneRegionRatio,
  setCodevalanchePaneSplitRatio,
  toggleCodevalanchePaneMaximized,
  type CodevalanchePaneLayout,
  type CodevalanchePaneSize,
  type CodevalanchePaneSplitPath,
} from "./codevalancheStudioPaneLayout.ts"
import { resolveCodevalancheStudioPaneShortcut, type CodevalancheStudioPaneKind } from "./codevalancheStudioPaneRegistry.ts"
import { useCodevalancheStudioPaneKeyboardFocus, useCodevalancheStudioPanelFocusReturn } from "./useCodevalancheStudioPanelFocusReturn"

type Layout = CodevalanchePaneLayout<CodevalancheStudioPaneKind>

/** The region's vertical margins: the same `my-4` the conversation container has. */
export const CODEVALANCHE_STUDIO_PANE_REGION_MARGIN_BLOCK = 16
const NO_UNOFFERED_KINDS: readonly CodevalancheStudioPaneKind[] = []

export function buildCodevalancheStudioPaneBarButtonTestId(kind: CodevalancheStudioPaneKind): string {
  return `codevalanche-pane-bar-${kind}`
}

/**
 * The size the region has (or would have) in a content area of `content`:
 * docked beside the conversation, or as the narrow window's drawer.
 */
export function resolveCodevalancheStudioPaneRegionSize(layout: Layout, content: CodevalanchePaneSize | null): CodevalanchePaneSize | null {
  if (!content || content.width <= 0 || content.height <= 0) return null
  const height = Math.max(0, content.height - 2 * CODEVALANCHE_STUDIO_PANE_REGION_MARGIN_BLOCK)
  if (isCodevalanchePaneContentNarrow(content.width, CODEVALANCHE_PANE_LAYOUT_LIMITS, layout.root)) {
    return { width: Math.max(0, content.width - CODEVALANCHE_PANE_LAYOUT_LIMITS.overlayStartMargin), height }
  }
  return { width: resolveCodevalanchePaneRegionWidth(layout, content.width), height }
}

export type CodevalancheStudioPanesController = ReturnType<typeof useCodevalancheStudioPanes>

/** The server render cannot read this computer's storage: no panes until the client reads them. */
const readNoPanes = (): Layout => createEmptyCodevalanchePaneLayout()

/**
 * THE PANES OF THE CONVERSATION ON SCREEN (owner, 14 Oct 2026: panes as in
 * Claude's desktop app, never opened by themselves; owner, 14 Oct 2026
 * afternoon: they are the CONVERSATION's own, not the project's).
 *
 * Each conversation keeps its own layout (codevalancheStudioConversationPanes.ts):
 * another conversation shows its own panes or none, and coming back restores
 * them. Every action -- the bar, Ctrl+1..5, Ctrl+\, the address's `?tab=` --
 * acts on the conversation on screen, and nothing opens a pane by itself: a
 * page another conversation's run opens waits in that conversation's Browser
 * tabs. Switching conversations only shows another layout: it never
 * closes a pane, so nothing is asked about an unsaved file (that is for an
 * explicit close) and the Files editor's buffer, which is the project's,
 * stays as it is.
 *
 * Also measures the content area the region shares with the conversation, and
 * gives focus back when panes close: to the control that opened them, else
 * their bar button, else the composer.
 */
export function useCodevalancheStudioPanes(input: {
  workspaceId: string | null
  /** The conversation on screen; the draft id (or null) for a New task. */
  conversationId: string | null
  /** The project's listed conversations: a New task becoming one that was not listed keeps its panes. */
  conversations?: readonly { id: string }[]
  composerHostRef: RefObject<HTMLElement | null>
  /** Asked before panes close; false keeps them (an unsaved file in Files). */
  confirmClose?: (kinds: readonly CodevalancheStudioPaneKind[]) => Promise<boolean>
  /** Kinds this conversation does not offer (a Coordinator's side chat): never opened, and closed if remembered open. */
  unofferedKinds?: readonly CodevalancheStudioPaneKind[]
  /** Allows isolated previews to use the complete pane controller without persisting layout. */
  store?: ReturnType<typeof createCodevalancheStudioConversationPaneStore>
}) {
  const [store] = useState(() => input.store ?? createCodevalancheStudioConversationPaneStore())
  const workspaceId = input.workspaceId
  const conversationId = input.conversationId || DRAFT_WORKSPACE_CONVERSATION_ID
  const key = buildCodevalancheStudioConversationPaneKey(workspaceId, conversationId)
  const scope = useMemo<Scope | null>(() => workspaceId ? { workspaceId, conversationId } : null, [workspaceId, conversationId])

  const listedIds = () => new Set((input.conversations ?? []).map((conversation) => conversation.id))
  const [shown, setShown] = useState(() => ({
    key, workspaceId, conversationId, listedConversationIds: listedIds(), handoffFrom: null as Scope | null,
  }))
  let current = shown
  if (shown.key !== key) {
    // Adjusted during render, so the first frame of a conversation is already
    // its own panes. A New task that just became this conversation hands its
    // panes over (moved in the layout effect below) and they stay mounted.
    const from = shown.workspaceId ? { workspaceId: shown.workspaceId, conversationId: shown.conversationId } : null
    const handoff = Boolean(scope && from
      && isCodevalancheStudioConversationDraftHandoff({ from: shown, to: scope, toHasOwn: store.has(scope) })
      && store.has(from))
    current = { key, workspaceId, conversationId, listedConversationIds: listedIds(), handoffFrom: handoff ? from : null }
    setShown(current)
  }
  const handoffFrom = current.handoffFrom
  const readLayout = useCallback((): Layout => {
    if (!scope) return createEmptyCodevalanchePaneLayout()
    if (handoffFrom && !store.has(scope)) return store.read(handoffFrom)
    return store.read(scope)
  }, [store, scope, handoffFrom])
  const layout = useSyncExternalStore(store.subscribe, readLayout, readNoPanes)
  useLayoutEffect(() => {
    if (handoffFrom && scope) store.handOff(handoffFrom, scope)
  }, [store, handoffFrom, scope])

  const layoutRef = useRef(layout)
  layoutRef.current = layout
  const scopeRef = useRef(scope)
  scopeRef.current = scope

  // A New task asked for again starts with no panes (the composer's draft is cleared the same way).
  useEffect(() => {
    if (typeof window === "undefined") return undefined
    const onNewTask = (event: Event) => {
      const requested = readCodevalancheStudioNewChatRequestedWorkspaceId(event)
      if (requested) store.forget({ workspaceId: requested, conversationId: DRAFT_WORKSPACE_CONVERSATION_ID })
    }
    window.addEventListener(CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT, onNewTask)
    return () => window.removeEventListener(CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT, onNewTask)
  }, [store])

  /** Changes the panes of the conversation on screen when called. */
  const change = useCallback((update: (current: Layout) => Layout) => {
    const target = scopeRef.current
    if (target) store.change(target, update)
  }, [store])

  // The content area the region shares with the conversation.
  const [content, setContent] = useState<CodevalanchePaneSize | null>(null)
  const contentRef = useRef<CodevalanchePaneSize | null>(null)
  contentRef.current = content
  const observerRef = useRef<ResizeObserver | null>(null)
  const contentAreaRef = useCallback((element: HTMLElement | null) => {
    observerRef.current?.disconnect()
    observerRef.current = null
    if (!element || typeof ResizeObserver === "undefined") return
    const measure = () => {
      const width = element.clientWidth
      const height = element.clientHeight
      setContent((current) => current && current.width === width && current.height === height ? current : { width, height })
    }
    observerRef.current = new ResizeObserver(measure)
    observerRef.current.observe(element)
    measure()
  }, [])

  // The region element: the portal target the panes render into.
  const regionRef = useRef<HTMLDivElement | null>(null)
  const [regionElement, setRegionElement] = useState<HTMLDivElement | null>(null)
  const regionCallbackRef = useCallback((element: HTMLDivElement | null) => {
    regionRef.current = element
    setRegionElement(element)
  }, [])

  const regionSize = useCallback((current: Layout) => resolveCodevalancheStudioPaneRegionSize(current, contentRef.current), [])

  // Focus: the region as a whole gives focus back the way the old side panel did.
  const anyOpen = layout.root !== null
  const { enter: enterPane, remember: rememberPaneFocus } = useCodevalancheStudioPaneKeyboardFocus(key, regionElement)
  const ownedFocusRef = useRef<HTMLElement | null>(null)
  const returnButtonRef = useRef<HTMLButtonElement | null>(null)
  const pendingOpenRef = useRef<CodevalancheStudioPaneKind | null>(null)
  const applyRegionOpen = useCallback((action: boolean | ((current: boolean) => boolean)) => {
    const open = typeof action === "function" ? action(layoutRef.current.root !== null) : action
    const kind = pendingOpenRef.current
    pendingOpenRef.current = null
    const target = scopeRef.current
    if (!target) return
    if (!open) {
      const root = layoutRef.current.root
      if (root) store.rememberClosed(target, root)
      store.change(target, closeAllCodevalanchePanes)
      return
    }
    if (kind) {
      store.change(target, (current) => openCodevalanchePane(current, kind, regionSize(current)))
      return
    }
    // Toggle side panel brings back what it closed in THIS conversation; Files when it closed nothing.
    const remembered = store.closed(target)
    store.change(target, (current) => {
      if (current.root) return current
      if (!remembered) return openCodevalanchePane(current, "files", regionSize(current))
      const kinds = listCodevalanchePaneKinds(remembered)
      return { ...current, root: remembered, focusOrder: kinds, maximized: null }
    })
  }, [regionSize, store])
  const setRegionOpen = useCodevalancheStudioPanelFocusReturn({
    open: anyOpen,
    present: anyOpen,
    setOpen: applyRegionOpen,
    panelRef: regionRef,
    toggleRef: returnButtonRef,
    composerHostRef: input.composerHostRef,
    ownedFocusRef,
  })

  const barButton = (kind: CodevalancheStudioPaneKind) => typeof document === "undefined"
    ? null
    : document.querySelector<HTMLButtonElement>(`[data-testid="${buildCodevalancheStudioPaneBarButtonTestId(kind)}"]`)

  // A pane closing while others stay: focus it held goes to its bar button.
  const pendingFocusRef = useRef<CodevalancheStudioPaneKind | null>(null)
  useLayoutEffect(() => {
    const kind = pendingFocusRef.current
    if (!kind) return
    pendingFocusRef.current = null
    const active = document.activeElement
    if (active && active !== document.body && active.isConnected) return
    barButton(kind)?.focus({ preventScroll: true })
  }, [layout.root])

  const confirmClose = input.confirmClose
  const close = useCallback(async (kind: CodevalancheStudioPaneKind) => {
    const target = scopeRef.current
    if (!target || !isCodevalanchePaneOpen(layoutRef.current, kind)) return
    if (confirmClose && !(await confirmClose([kind]))) return
    if (scopeRef.current !== target) {
      // Another conversation came on screen meanwhile: the pane closes where it was asked to.
      store.change(target, (latest) => closeCodevalanchePane(latest, kind))
      return
    }
    const open = listCodevalanchePaneKinds(layoutRef.current.root)
    const active = document.activeElement
    const pane = regionRef.current?.querySelector(`[data-codevalanche-pane="${kind}"]`)
    if (pane?.contains(active)) rememberPaneFocus(active)
    if (open.length <= 1) {
      returnButtonRef.current = barButton(kind)
      setRegionOpen(false)
      return
    }
    if (pane?.contains(active)) pendingFocusRef.current = kind
    change((latest) => closeCodevalanchePane(latest, kind))
  }, [change, confirmClose, rememberPaneFocus, setRegionOpen, store])

  const closeAll = useCallback(async () => {
    const target = scopeRef.current
    const open = listCodevalanchePaneKinds(layoutRef.current.root)
    if (!target || open.length === 0) return
    if (confirmClose && !(await confirmClose(open))) return
    if (scopeRef.current !== target) {
      const root = store.read(target).root
      if (root) store.rememberClosed(target, root)
      store.change(target, closeAllCodevalanchePanes)
      return
    }
    const focused = layoutRef.current.focusOrder[layoutRef.current.focusOrder.length - 1]
    returnButtonRef.current = focused ? barButton(focused) : null
    rememberPaneFocus(document.activeElement)
    setRegionOpen(false)
  }, [confirmClose, rememberPaneFocus, setRegionOpen, store])

  const unoffered = input.unofferedKinds
  const open = useCallback((kind: CodevalancheStudioPaneKind, keyboard = false) => {
    if (!scopeRef.current || unoffered?.includes(kind)) return
    if (keyboard || kind === "terminal") enterPane(kind)
    if (layoutRef.current.root === null) {
      pendingOpenRef.current = kind
      setRegionOpen(true)
      return
    }
    change((current) => openCodevalanchePane(current, kind, regionSize(current)))
  }, [change, enterPane, regionSize, setRegionOpen, unoffered])

  const toggle = useCallback((kind: CodevalancheStudioPaneKind, keyboard = false) => {
    if (isCodevalanchePaneOpen(layoutRef.current, kind)) void close(kind)
    else open(kind, keyboard)
  }, [close, open])

  const handleKeyboardCommand = useCallback((command: string) => {
    const action = resolveCodevalancheStudioPaneShortcut(command)
    if (!action) return false
    if (action.type === "close-all") void closeAll()
    else if (action.type === "toggle") toggle(action.kind, true)
    else open(action.kind, true)
    return true
  }, [closeAll, open, toggle])

  /** View ▸ Toggle side panel and its shortcut: closes every pane, or brings back the ones it closed. */
  const toggleAll = useCallback(() => {
    if (layoutRef.current.root) void closeAll()
    else setRegionOpen(true)
  }, [closeAll, setRegionOpen])

  const focus = useCallback((kind: CodevalancheStudioPaneKind) => change((current) => focusCodevalanchePane(current, kind)), [change])
  const toggleMaximized = useCallback((kind: CodevalancheStudioPaneKind) => change((current) => toggleCodevalanchePaneMaximized(current, kind)), [change])
  const restore = useCallback(() => change(restoreCodevalanchePaneMaximized), [change])
  const setSplitRatio = useCallback((path: CodevalanchePaneSplitPath, ratio: number) =>
    change((current) => setCodevalanchePaneSplitRatio(current, path, ratio, regionSize(current))), [change, regionSize])
  const setRegionRatio = useCallback((ratio: number) =>
    change((current) => setCodevalanchePaneRegionRatio(current, ratio, contentRef.current?.width ?? null)), [change])
  const setActiveTab = useCallback((kind: CodevalancheStudioPaneKind, tabId: string | null) =>
    change((current) => setCodevalanchePaneActiveTab(current, kind, tabId)), [change])

  const openKinds = useMemo(() => listCodevalanchePaneKinds(layout.root), [layout.root])
  // A pane this conversation no longer offers, remembered open from before, closes (its content stays on disk).
  useEffect(() => {
    for (const kind of openKinds) if (unoffered?.includes(kind)) void close(kind)
  }, [openKinds, unoffered, close])
  const narrow = isCodevalanchePaneContentNarrow(content?.width ?? null, CODEVALANCHE_PANE_LAYOUT_LIMITS, layout.root)
  return {
    layout,
    openKinds,
    anyOpen,
    /** The content area is too narrow to dock: the region floats over the conversation. */
    narrow,
    content,
    regionSize: resolveCodevalancheStudioPaneRegionSize(layout, content),
    contentAreaRef,
    regionRef: regionCallbackRef,
    regionElement,
    ownedFocusRef,
    rememberPaneFocus,
    handleKeyboardCommand,
    open,
    close,
    closeAll,
    toggle,
    toggleAll,
    focus,
    toggleMaximized,
    restore,
    setSplitRatio,
    setRegionRatio,
    setActiveTab,
    /** Kinds this conversation does not offer: the bar draws no button for them. */
    unofferedKinds: unoffered ?? NO_UNOFFERED_KINDS,
  }
}
