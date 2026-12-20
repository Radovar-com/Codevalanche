"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"

import { subscribeCodevalancheTranscriptRevealRequests } from "./revealRequest.ts"
import {
  CODEVALANCHE_TRANSCRIPT_WINDOW_THRESHOLD_TURNS,
  initialTranscriptTurnBudget,
  extendCodevalancheTranscriptWindow,
  resolveCodevalancheTranscriptWindow,
  resolveCodevalancheTranscriptWindowExtensionAfterPrepend,
  resolveCodevalancheTranscriptWindowExtensionForTurnIndex,
  type CodevalancheTranscriptWindow,
} from "./visibleWindow.ts"

/**
 * The transcript's visible window, held PER CONVERSATION KEY (Lot 3, step 7).
 *
 * Keyed state, not keyed remounting: the reset happens in the render that first
 * sees a new conversation key, so a switch never shows the previous thread's
 * window for a frame. Opening a thread always starts at its newest turns, which
 * is the screen a reader expects and the position the scroll controller assumes.
 *
 * It also reveals the whole thread when the reader is about to act on text they
 * cannot see: Ctrl/Cmd+F and Ctrl/Cmd+A. The collapsed region already keeps that
 * history as findable, selectable, copyable text, so this is not what makes
 * search and copy correct — it is what makes what they land on VISIBLE. Both are
 * ignored while focus is in an editable element, because Ctrl+A in the composer
 * is a request about the composer and must not cost a two-thousand-turn render.
 */
export function useCodevalancheTranscriptWindow(input: {
  conversationKey: string
  totalTurns: number
  /**
   * The message id each turn renders under, in turn order. The transcript is the
   * only place that knows this mapping, which is why the reveal request travels
   * as a message id and is resolved here.
   */
  turnMessageIds?: readonly (string | null)[]
  turns?: readonly { body: string }[]
  windowTurns?: number
  /**
   * Older history exists that has not been READ yet (history on demand). Select
   * all and find are about the whole thread, so on those keys the reader's
   * request for the rest of it goes out too (`onRevealUnreadHistory`).
   */
  hasUnreadHistory?: boolean
  onRevealUnreadHistory?: () => void
}): {
  window: CodevalancheTranscriptWindow
  showEarlier: () => void
  showAll: () => void
  /** Opens the window far enough to include one turn, and no further. */
  revealTurnIndex: (turnIndex: number) => void
} {
  type WindowState = { conversationKey: string; extendedBy: number; showAll: boolean; revealedMessageId?: string }
  const reset = (conversationKey: string): WindowState => ({ conversationKey, extendedBy: 0, showAll: false })
  const [state, setState] = useState<WindowState>(() => reset(input.conversationKey))
  // Read through, so the first render after a switch already uses the reset
  // values instead of waiting for the effect below to land.
  const active = state.conversationKey === input.conversationKey ? state : reset(input.conversationKey)
  useEffect(() => {
    setState((current) => (
      current.conversationKey === input.conversationKey ? current : reset(input.conversationKey)
    ))
  }, [input.conversationKey])

  // A page of OLDER history landing must not un-render what the reader is
  // looking at (see `resolveCodevalancheTranscriptWindowExtensionAfterPrepend`).
  // Held in state during this render, so no frame ever shows the cut.
  const previousRef = useRef<{ conversationKey: string; firstTurnId: string | null; firstRenderedTurnId: string | null; budget?: number } | null>(null)
  // Lock the budget when this thread first needs a window. An append or
  // a new fence in a streaming answer must never shrink the reader's view.
  const previous = previousRef.current?.conversationKey === input.conversationKey ? previousRef.current : null
  const budget = previous?.budget ?? (input.turns && input.totalTurns > CODEVALANCHE_TRANSCRIPT_WINDOW_THRESHOLD_TURNS
    ? initialTranscriptTurnBudget(input.turns) : undefined)
  const windowTurns = input.windowTurns ?? budget
  const prependedExtension = active.showAll ? active.extendedBy : resolveCodevalancheTranscriptWindowExtensionAfterPrepend({
    previous,
    turnIds: input.turnMessageIds ?? [],
    extendedBy: active.extendedBy,
    windowTurns,
  })
  if (prependedExtension !== active.extendedBy) setState({ ...active, extendedBy: prependedExtension })
  // Appending at the newest end otherwise moves the start of the window past
  // the message that just became visible. Keep that boundary until the switch.
  const heldExtension = !active.showAll && active.revealedMessageId
    ? resolveCodevalancheTranscriptWindowExtensionForTurnIndex({
      totalTurns: input.totalTurns,
      turnIndex: input.turnMessageIds?.indexOf(active.revealedMessageId) ?? -1,
      extendedBy: prependedExtension,
      windowTurns,
    }) : prependedExtension

  const window_ = resolveCodevalancheTranscriptWindow({
    totalTurns: input.totalTurns,
    extendedBy: heldExtension,
    showAll: active.showAll,
    windowTurns,
  })
  const firstTurnId = input.turnMessageIds?.[0] ?? null
  const firstRenderedTurnId = input.turnMessageIds?.[window_.renderedFrom] ?? null
  useLayoutEffect(() => {
    previousRef.current = { conversationKey: input.conversationKey, firstTurnId, firstRenderedTurnId, budget }
  }, [input.conversationKey, firstTurnId, firstRenderedTurnId, budget])

  const showEarlier = useCallback(() => {
    setState((current) => {
      const base = current.conversationKey === input.conversationKey ? current : reset(input.conversationKey)
      if (base.showAll) return base
      return { ...base, extendedBy: extendCodevalancheTranscriptWindow(base.extendedBy) }
    })
  }, [input.conversationKey])

  const hasUnreadHistory = input.hasUnreadHistory === true
  const onRevealUnreadHistoryRef = useRef(input.onRevealUnreadHistory)
  onRevealUnreadHistoryRef.current = input.onRevealUnreadHistory
  const showAll = useCallback(() => {
    setState((current) => {
      const base = current.conversationKey === input.conversationKey ? current : reset(input.conversationKey)
      return { ...base, showAll: true }
    })
    // The whole conversation includes pages that have not been read yet,
    // whether the request came from the button or a keyboard shortcut.
    if (hasUnreadHistory) onRevealUnreadHistoryRef.current?.()
  }, [input.conversationKey, hasUnreadHistory])

  const turnMessageIds = input.turnMessageIds
  const conversationKey = input.conversationKey
  const revealTurnIndex = useCallback((turnIndex: number) => {
    setState((current) => {
      const base = current.conversationKey === conversationKey ? current : reset(conversationKey)
      if (base.showAll) return base
      const extendedBy = resolveCodevalancheTranscriptWindowExtensionForTurnIndex({
        totalTurns: input.totalTurns,
        turnIndex,
        extendedBy: base.extendedBy,
        windowTurns,
      })
      return extendedBy === base.extendedBy ? base : { ...base, extendedBy }
    })
  }, [conversationKey, input.totalTurns, windowTurns])
  useEffect(() => {
    return subscribeCodevalancheTranscriptRevealRequests((request) => {
      // A request raised for the thread the reader has already left must not open
      // this one's history.
      if (request.conversationKey !== conversationKey) return
      if (request.intent === "release-search") {
        setState((current) => current.conversationKey === conversationKey && current.revealedMessageId
          ? { ...current, revealedMessageId: undefined } : current)
        return
      }
      const index = turnMessageIds ? turnMessageIds.indexOf(request.messageId) : -1
      if (index < 0) return
      if (request.intent === "search") {
        setState((current) => {
          const base = current.conversationKey === conversationKey ? current : reset(conversationKey)
          return base.showAll || base.revealedMessageId === request.messageId ? base : { ...base, revealedMessageId: request.messageId }
        })
        return
      }
      revealTurnIndex(index)
    }, true)
  }, [conversationKey, turnMessageIds, revealTurnIndex])

  const windowed = window_.windowed
  useEffect(() => {
    if (!windowed && !hasUnreadHistory) return
    if (typeof document === "undefined") return
    function isEditable(target: EventTarget | null): boolean {
      if (!(target instanceof HTMLElement)) return false
      if (target.isContentEditable) return true
      const tag = target.tagName
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT"
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey)) return
      if (event.altKey) return
      const key = event.key.toLowerCase()
      if (key !== "f" && key !== "a") return
      if (isEditable(event.target)) return
      showAll()
    }
    // Capture, so the reveal happens even if something downstream stops the
    // event; this listener never prevents the default behaviour it observes.
    document.addEventListener("keydown", handleKeyDown, true)
    return () => document.removeEventListener("keydown", handleKeyDown, true)
  }, [windowed, hasUnreadHistory, showAll])

  return { window: window_, showEarlier, showAll, revealTurnIndex }
}
