"use client"

import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction} from "react"
import type { CodevalancheStudioPaneKind } from "./codevalancheStudioPaneRegistry"
import type { PendingWorkspaceNavigation } from "./codevalancheStudioShellActions"
import { CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT, readCodevalancheStudioNewChatRequestedWorkspaceId } from "./codevalancheStudioNewChatEvent"
import { holdCodevalancheEarlyNewTaskKeys } from "./codevalancheStudioEarlyNewTaskKeys"
import { DRAFT_WORKSPACE_CONVERSATION_ID, isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { TERMINAL_INPUT_SESSION_ATTRIBUTE, TERMINAL_STARTUP_INPUT_EVENT } from "./codevalancheStudioPtyInterruptKeymap"

function focusable(node: HTMLElement | null): node is HTMLElement {
  return !!node && node !== document.body && node !== document.documentElement
    && node.matches('button, input, select, textarea, a[href], area[href], summary, [tabindex], [contenteditable="true"], [contenteditable=""]')
    && node.isConnected && !node.closest("[inert], [hidden]")
    && node.getAttribute("aria-disabled") !== "true" && !("disabled" in node && node.disabled)
    && node.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden"
}

export function useCodevalancheStudioDialogOpenState(initial=false) {
  const [open,setState]=useState(initial)
  const requested=useRef(initial)
  const returnFocusRef=useRef<HTMLElement|null>(null)
  const setOpen=useCallback<Dispatch<SetStateAction<boolean>>>(next=>{
    const value=typeof next==="function"?next(requested.current):next
    if(value&&!requested.current&&typeof HTMLElement!=="undefined") {
      const active=document.activeElement
      returnFocusRef.current=active instanceof HTMLElement&&focusable(active)?active:null
    }
    requested.current=value;setState(value)
  },[])
  return [open,setOpen,returnFocusRef] as const
}

export function restoreCodevalancheDialogFocus(target:HTMLElement|null,composerHost:HTMLElement|null) {
  // Called after content unmount. A newer exterior/dialog focus always wins.
  if(document.activeElement!==document.body)return
  const composer=composerHost?.querySelector<HTMLTextAreaElement>('textarea:not(:disabled):not([readonly])')??null
  for(const node of [target,composer])if(focusable(node)){
    node.focus({preventScroll:true})
    if(document.activeElement===node)break
  }
}

/** Keeps what is typed until the box of that place can take it. */
export function holdCodevalancheNewTaskKeys(place: { workspaceId: string; conversationId: string } | null) {
  return holdCodevalancheEarlyNewTaskKeys({ place, isBoxReady: (box): box is HTMLTextAreaElement => focusable(box) && !box.readOnly })
}

/** The same while a task is being made: its box is known once it exists. */
export async function holdCodevalancheNewTaskKeysUntilMade<Made extends { workspaceId: string; conversation: { id: string } }>(making: Promise<Made>): Promise<Made> {
  const early = holdCodevalancheNewTaskKeys(null)
  try {
    const made = await making
    early.setPlace({ workspaceId: made.workspaceId, conversationId: made.conversation.id })
    return made
  } catch (error) {
    early.fail()
    throw error
  }
}

/** The old editor stays mounted but inert while New opens. Hand off once,
 * only to the matching primary draft. Back and other focus owners win. */
export function useCodevalancheNewTaskFocus(
  hostRef: RefObject<HTMLElement|null>, workspaceId: string, conversationId: string,
  openingConversation: boolean, covered: boolean,
) {
  const requested = useRef<string|null>(null)
  useLayoutEffect(() => {
    const target = requested.current
    if (!target) return
    if (target === workspaceId && openingConversation && !covered) return
    requested.current = null
    const host = hostRef.current
    if (target !== workspaceId || covered || !isDraftWorkspaceConversationId(conversationId)
        || host?.dataset.codevalancheChatWorkspace !== target || host.dataset.codevalancheChatConversation !== conversationId
        || document.visibilityState !== "visible" || document.querySelector('[aria-modal="true"], dialog[open], [role="menu"]')) return
    restoreCodevalancheDialogFocus(null, host.querySelector("#codevalanche-agent-composer"))
  }, [workspaceId, conversationId, openingConversation, covered, hostRef])
  // "+" and its shortcut open New task at the press, so its box takes the very
  // next key, whatever held the focus: the button pressed, or the old chat.
  const coveredRef = useRef(covered)
  useLayoutEffect(() => { coveredRef.current = covered })
  useEffect(() => {
    const onRequested = (event: Event) => {
      const target = readCodevalancheStudioNewChatRequestedWorkspaceId(event)
      if (!target) return
      // After the handler and the switch it asked for (both end in this turn).
      queueMicrotask(() => queueMicrotask(() => {
        if (document.querySelector('[aria-modal="true"], dialog[open]')) return
        const host = hostRef.current
        if (target === workspaceId && !coveredRef.current && host && isDraftWorkspaceConversationId(host.dataset.codevalancheChatConversation)) {
          const composer = host.querySelector<HTMLTextAreaElement>("#codevalanche-agent-composer textarea:not(:disabled):not([readonly])")
          if (focusable(composer)) {
            if (document.activeElement !== composer) composer.focus({ preventScroll: true })
            return
          }
        }
        holdCodevalancheNewTaskKeys({ workspaceId: target, conversationId: DRAFT_WORKSPACE_CONVERSATION_ID })
      }))
    }
    window.addEventListener(CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT, onRequested)
    return () => window.removeEventListener(CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT, onRequested)
  }, [workspaceId, hostRef])
  return (destination: NonNullable<PendingWorkspaceNavigation>) => {
    requested.current = destination.workspaceId === workspaceId && !isDraftWorkspaceConversationId(conversationId)
      && isDraftWorkspaceConversationId(destination.conversationId) ? workspaceId : null
  }
}

/** Return only the focus the closing panel owns, before inert/removal. */
export function useCodevalancheStudioPanelFocusReturn(input:{
  open:boolean
  present?:boolean
  setOpen:Dispatch<SetStateAction<boolean>>
  panelRef:RefObject<HTMLDivElement|null>
  toggleRef:RefObject<HTMLButtonElement|null>
  composerHostRef:RefObject<HTMLElement|null>
  ownedFocusRef:RefObject<HTMLElement|null>
}):Dispatch<SetStateAction<boolean>> {
  const requested=useRef(input.open)
  requested.current=input.open
  const opener=useRef<HTMLElement|null>(null)
  const pending=useRef(false)
  const restore=useCallback(()=>{
    const composer=input.composerHostRef.current?.querySelector<HTMLTextAreaElement>("textarea:not(:disabled):not([readonly])")??null
    for(const target of [opener.current,input.toggleRef.current,composer])if(focusable(target)&&!input.panelRef.current?.contains(target)){
      target.focus({preventScroll:true});if(document.activeElement===target)return true
    }
    return false
  },[input.panelRef,input.toggleRef,input.composerHostRef])
  const setOpen=useCallback<Dispatch<SetStateAction<boolean>>>((next)=>{
    const value=typeof next==="function"?next(requested.current):next
    const active=typeof document==="undefined"?null:document.activeElement
    if(value&&!requested.current&&typeof HTMLElement!=="undefined")opener.current=active instanceof HTMLElement&&focusable(active)&&!input.panelRef.current?.contains(active)&&active!==input.ownedFocusRef.current?active:null
    if(!value&&requested.current&&active&&(input.panelRef.current?.contains(active)||active===input.ownedFocusRef.current))pending.current=!restore()
    if(value)pending.current=false
    requested.current=value
    input.setOpen(value)
  },[input.setOpen,input.panelRef,input.ownedFocusRef,restore])
  useLayoutEffect(()=>{
    if(input.open||!pending.current)return
    const active=document.activeElement
    // A valid exterior focus is a newer intention; never override it.
    if(active===document.body||!!active&&(input.panelRef.current?.contains(active)||active===input.ownedFocusRef.current))pending.current=!restore()
    else pending.current=false
  },[input.open,input.present,input.panelRef,input.ownedFocusRef,restore])
  return setOpen
}

const paneSelector = "[data-codevalanche-pane]"
const terminalInputSelector = '[data-codevalanche-pane-focus="terminal-input"]'
function enterStartingTerminal(pane: HTMLElement) {
  const startupInput = pane.ownerDocument.createElement("input")
  startupInput.type = "text"
  startupInput.className = "sr-only"
  startupInput.setAttribute("aria-label", pane.getAttribute("aria-label") ?? "")
  startupInput.autocomplete = "off"
  startupInput.spellcheck = false
  let submitted = ""
  let sessionId: string | null = null
  const rememberLine = (event: KeyboardEvent) => {
    if (event.isComposing) return
    const interrupt = event.key === "c" && event.ctrlKey && !event.altKey && startupInput.selectionStart === startupInput.selectionEnd
    if (event.key === "Escape" || interrupt) {
      submitted = ""
      startupInput.value = ""
      return
    }
    if (event.key !== "Enter" || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    event.preventDefault()
    submitted += startupInput.value + "\r"
    startupInput.value = ""
  }
  const stop = () => {
    observer.disconnect()
    startupInput.removeEventListener("focusout", stop)
    startupInput.removeEventListener("keydown", rememberLine)
    startupInput.remove()
  }
  const observer = new MutationObserver(() => {
    const input = pane.querySelector<HTMLElement>(`[${TERMINAL_INPUT_SESSION_ATTRIBUTE}]`)
    const nextSession = input?.getAttribute(TERMINAL_INPUT_SESSION_ATTRIBUTE) ?? null
    if (document.activeElement !== startupInput || !pane.isConnected) {
      stop()
      return
    }
    if (pane.querySelector("[data-codevalanche-terminal-start-error]") || (sessionId && sessionId !== nextSession)) {
      stop()
      pane.focus({ preventScroll: true })
      return
    }
    sessionId = nextSession
    if (!input?.matches(terminalInputSelector) || !focusable(input)) return

    const data = submitted + startupInput.value
    stop()
    input.focus({ preventScroll: true })
    if (document.activeElement === input && data && sessionId) {
      input.dispatchEvent(new CustomEvent(TERMINAL_STARTUP_INPUT_EVENT, { detail: { sessionId, data } }))
    }
  })
  startupInput.addEventListener("keydown", rememberLine)
  startupInput.addEventListener("focusout", stop)
  pane.prepend(startupInput)
  startupInput.focus({ preventScroll: true })
  if (document.activeElement !== startupInput) {
    stop()
    return
  }
  observer.observe(pane, { subtree: true, childList: true, attributeFilter: [
    "data-codevalanche-pane-focus", TERMINAL_INPUT_SESSION_ATTRIBUTE, "data-codevalanche-terminal-start-error",
  ] })
  return stop
}

type PaneNode = {
  element: WeakRef<HTMLElement>
  selector: string | undefined
}

type PanePosition = {
  control: PaneNode
  scroll: { container: PaneNode; depth: number; left: number; top: number }[]
}

function uniquePaneNode(pane: HTMLElement, selector: string) {
  if (pane.matches(selector)) return pane
  const matches = pane.querySelectorAll(selector)
  return matches.length === 1 && matches[0] instanceof HTMLElement ? matches[0] : null
}

function rememberPaneNode(pane: HTMLElement, target: HTMLElement): PaneNode {
  const attribute = (name: string) => {
    const value = target.getAttribute(name)
    return value ? `[${name}="${CSS.escape(value)}"]` : ""
  }
  const nativeTab = attribute("data-native-tab-id")
  const testId = attribute("data-testid")
  // A native tab and its close button share an id. The close button also has a test id.
  const selector = [
    attribute("data-codevalanche-pane-focus"),
    attribute("data-codevalanche-pane-scroll"),
    nativeTab && (testId ? nativeTab + testId : nativeTab + ":not([data-testid])"),
    testId,
    attribute("id"),
    attribute("data-codevalanche-pane"),
  ].filter(Boolean).map((candidate) => target.localName + candidate)
    .find((candidate) => uniquePaneNode(pane, candidate) === target)
  return { element: new WeakRef(target), selector }
}

function resolvePaneNode(pane: HTMLElement, saved: PaneNode) {
  const previous = saved.element.deref()
  if (previous && pane.contains(previous) && (!saved.selector || previous.matches(saved.selector))) return previous
  return saved.selector ? uniquePaneNode(pane, saved.selector) : null
}

function visitPaneAncestors(target: HTMLElement, pane: HTMLElement, visit: (node: HTMLElement, depth: number) => void) {
  for (let node: HTMLElement | null = target, depth = 0; node; node = node.parentElement, depth++) {
    visit(node, depth)
    if (node === pane) break
  }
}

function readPaneScroll(node: HTMLElement) {
  return {
    left: node.scrollLeft,
    top: node.scrollTop,
    maxLeft: node.scrollWidth - node.clientWidth,
    maxTop: node.scrollHeight - node.clientHeight,
  }
}

type PaneScrollAttempts = WeakMap<HTMLElement, ReturnType<typeof readPaneScroll> | null>

function cancelMovedPaneScroll(node: HTMLElement, attempts: PaneScrollAttempts) {
  const last = attempts.get(node)
  if (!last) return
  const current = readPaneScroll(node)
  // The browser can clamp or anchor scroll after the file list changes length.
  const movedWithSameRange = (current.left !== last.left && current.maxLeft === last.maxLeft)
    || (current.top !== last.top && current.maxTop === last.maxTop)
  attempts.set(node, movedWithSameRange ? null : current)
}

function restorePaneScroll(pane: HTMLElement, control: HTMLElement | null, scroll: PanePosition["scroll"], attempts: PaneScrollAttempts) {
  const ancestors: HTMLElement[] = []
  let moved = false
  if (control) visitPaneAncestors(control, pane, (node) => ancestors.push(node))
  for (const { container, depth, left, top } of scroll) {
    const node = resolvePaneNode(pane, container) ?? (container.selector ? null : ancestors[depth])
    if (!node || !node.getClientRects().length) continue
    cancelMovedPaneScroll(node, attempts)
    if (attempts.get(node) === null) continue
    const previousLeft = node.scrollLeft
    const previousTop = node.scrollTop
    node.scrollTo({ left, top, behavior: "instant" })
    const actual = readPaneScroll(node)
    moved ||= actual.left !== previousLeft || actual.top !== previousTop
    // A list that is still loading can reach the old offset on a later paint.
    attempts.set(node, actual.left === left && actual.top === top ? null : actual)
  }
  return moved
}

/** Keep the last control and scroll for each pane in the conversation on screen. */
export function useCodevalancheStudioPaneKeyboardFocus(scopeKey: string, region: HTMLElement | null) {
  const positions = useMemo(() => new Map<string, PanePosition>(), [scopeKey])
  const [request, setRequest] = useState<{ kind: CodevalancheStudioPaneKind; origin: WeakRef<Element> | null; positions: typeof positions } | null>(null)
  const handled = useRef<typeof request>(null)

  const remember = useCallback((target: EventTarget | null) => {
    if (!(target instanceof HTMLElement)) return
    const pane = target.closest<HTMLElement>(paneSelector)
    const kind = pane?.dataset.codevalanchePane
    if (!pane || !kind || pane === target || !region?.contains(pane) || !focusable(target)) return
    const scroll: PanePosition["scroll"] = []
    visitPaneAncestors(target, pane, (node, depth) => {
      if (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth) {
        scroll.push({ container: rememberPaneNode(pane, node), depth, left: node.scrollLeft, top: node.scrollTop })
      }
    })
    positions.set(kind, { control: rememberPaneNode(pane, target), scroll })
  }, [positions, region])

  const enter = useCallback((kind: CodevalancheStudioPaneKind) => {
    const origin = document.activeElement
    if (origin?.closest(paneSelector)?.getAttribute("data-codevalanche-pane") === kind && kind !== "terminal") return
    remember(origin)
    setRequest({ kind, origin: origin ? new WeakRef(origin) : null, positions })
  }, [positions, remember])

  useLayoutEffect(() => {
    if (!request || request === handled.current || request.positions !== positions) return
    const pane = region?.querySelector<HTMLElement>(`[data-codevalanche-pane="${request.kind}"]`) ?? null
    if (!focusable(pane)) return
    handled.current = request
    const active = document.activeElement
    if (active !== request.origin?.deref() && active !== document.body && !pane.contains(active)) return

    if (request.kind === "terminal") {
      const input = pane.querySelector<HTMLElement>(terminalInputSelector)
      if (focusable(input)) {
        input.focus({ preventScroll: true })
        if (document.activeElement === input) return
      }
      // Keep the opening keystrokes with this focus request while xterm starts.
      return enterStartingTerminal(pane)
    }

    const saved = positions.get(request.kind)
    const scrollAttempts: PaneScrollAttempts = new WeakMap()
    let movingFocus = false
    const restorePosition = () => {
      const target = saved ? resolvePaneNode(pane, saved.control) : null
      movingFocus = true
      if (focusable(target)) target.focus({ preventScroll: true })
      const restored = target && document.activeElement === target ? target : null
      if (!restored) pane.focus({ preventScroll: true })
      movingFocus = false
      if (saved) restorePaneScroll(pane, restored, saved.scroll, scrollAttempts)
      if (restored) remember(restored)
      return restored
    }

    let restored = restorePosition()
    if (!saved) return

    // Pane content can arrive or disappear during a refresh after the layout commits.
    // Once the user moves focus, the refresh must no longer move it for them.
    const observer = new MutationObserver(() => {
      const focused = document.activeElement
      if (restored && (focused === document.body || focused === restored) && !pane.contains(restored)) {
        restored = restorePosition()
      } else if (!restored && focused === pane) {
        restored = restorePosition()
      } else if (restored && focused === restored && restorePaneScroll(pane, restored, saved.scroll, scrollAttempts)) {
        remember(restored)
      }
    })
    const stop = () => {
      observer.disconnect()
      document.removeEventListener("focusin", onFocus)
      pane.removeEventListener("scroll", onScroll, true)
    }
    const onFocus = (event: FocusEvent) => {
      if (!movingFocus && event.target !== pane && event.target !== restored) stop()
    }
    const onScroll = (event: Event) => {
      if (event.target instanceof HTMLElement) cancelMovedPaneScroll(event.target, scrollAttempts)
    }
    observer.observe(pane, { childList: true, subtree: true })
    document.addEventListener("focusin", onFocus)
    pane.addEventListener("scroll", onScroll, true)
    return stop
  }, [positions, region, remember, request])

  return { enter, remember }
}
