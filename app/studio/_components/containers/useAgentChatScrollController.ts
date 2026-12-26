"use client"

import { useEffect, useLayoutEffect, useRef } from "react"
import { createDurableCodevalancheTranscriptScrollPositionStore, keepCodevalancheReadingPosition } from "@/app/studio/_components/transcript/readingPositionsDurable.ts"
import type { Dispatch } from "react"
import type { StudioAction } from "@/app/studio/_state/studioReducer"
import {
  DEFAULT_TRANSCRIPT_SURFACE_ID,
  findTranscriptMarkerElement,
  readRenderedTranscriptSurfaceId,
  type TranscriptSurfaceInstance,
} from "@/app/studio/_components/transcript/markerResolution.ts"
import {
  AGENT_CHAT_FOLLOW_DISTANCE_PX,
  AGENT_CHAT_TIMELINE_TOP_INSET_PX,
} from "./agentChatTimelineAnchoring"
import {
  readCodevalancheTranscriptScrollPosition,
  rememberCodevalancheTranscriptScrollPosition,
  resolveCodevalancheTranscriptScrollRestore,
} from "@/app/studio/_components/transcript/scrollRestore.ts"
import {
  publishCodevalancheTranscriptRevealRequest,
  readCodevalancheTranscriptSearchRequest,
  subscribeCodevalancheTranscriptRevealRequests,
  type CodevalancheTranscriptSearchRequest,
} from "@/app/studio/_components/transcript/revealRequest.ts"
import {
  resolveCodevalancheTranscriptAnchorCorrection,
  shouldRequestOlderTranscriptHistory,
  type CodevalancheTranscriptReaderAnchor,
  type CodevalancheTranscriptScrollSample,
} from "@/app/studio/_components/transcript/olderHistoryTrigger.ts"
import {
  AGENT_CHAT_TIMELINE_ALIGNMENT_TOLERANCE_PX,
  buildAgentChatSubmittedAssistantMessageIds,
  buildAgentChatSubmittedUserMessageIds,
  buildAgentChatTimelineAnchorMetrics,
  buildAgentChatTimelineAnchorSpacerHeight,
  decideAgentChatTimelineScroll,
  resolveAgentChatAwaitingSubmittedTurn,
  resolveAgentChatEndHold,
  type AgentChatTimelineAnchorMetrics,
  type AgentChatTimelineScrollDecision,
  type AgentChatTimelineScrollMode,
} from "./agentChatTimelineAnchoring"

type UseAgentChatScrollControllerInput = {
  workspaceId: string
  conversationId: string
  conversationEntryCount: number
  latestRunId: string | null
  pendingPromptId: string | null
  pendingPromptCreatedAt: string | null
  streamingContentLength: number
  noticeCount: number
  isRunningAgent: boolean
  /**
   * The thread's message ids in order. Used ONLY to answer "does this thread
   * still contain the message the reader was on", which is what separates
   * "the older page has not arrived yet" from "that message is gone".
   */
  transcriptMessageIds?: readonly string[]
  /**
   * The transcript INSTANCE this controller scrolls. Must be the id the
   * transcript inside `chatScrollRef` renders its messages under, because that
   * is the address this controller looks anchors up by.
   */
  surfaceId?: string | null
  /**
   * The chat state's `showScrollToBottom` as rendered. With it the controller
   * states the value only when it changes; without it, only when it differs
   * from what this controller last stated for the conversation.
   */
  showScrollToBottom?: boolean
  /**
   * History on demand (9 Oct 2026): the reader climbed to the start of what is
   * on screen, or a saved position names a message an older page still holds.
   * The loader reads one page per call and ignores calls while one is out.
   */
  onRequestOlderHistory?: () => void
  /**
   * How many older messages of this thread are not loaded yet (history on demand). Saved with
   * a position as the anchor's place in the whole thread, and read back so a newest page that
   * moved on is not taken for "the message is gone".
   */
  olderHistoryRemaining?: number
  dispatch: Dispatch<StudioAction>
}

export function useAgentChatScrollController(input: UseAgentChatScrollControllerInput) {
  // Empty means "this host named no surface". The lookup then reads the surface
  // the scroll container is actually rendering, so this controller cannot end up
  // addressing a pane that is not the one it scrolls.
  const namedSurfaceId = (input.surfaceId ?? "").trim()
  const chatScrollRef = useRef<HTMLDivElement | null>(null)
  const anchorSpacerRef = useRef<HTMLDivElement | null>(null)
  // The end hold's last total height; null when nothing is held (see resolveAgentChatEndHold).
  const endHoldTotalRef = useRef<number | null>(null)
  const endHoldViewportRef = useRef<number | null>(null)
  const scrollModeRef = useRef<AgentChatTimelineScrollMode>("following-end")
  const awaitingNewTurnRef = useRef(false)
  const activeSubmittedPromptIdRef = useRef<string | null>(null)
  // The thread the anchored turn was submitted IN. Recorded so a re-resolution
  // after the reader switches conversations refuses instead of latching onto a
  // same-id message in the thread now on screen.
  const activeSubmittedThreadIdRef = useRef<string | null>(null)
  const anchorElementRef = useRef<HTMLElement | null>(null)
  const lastAnchorTargetRef = useRef<number | null>(null)
  const programmaticScrollRef = useRef(false)
  const scheduledFrameRef = useRef<number | null>(null)
  /**
   * Where the reader was, per conversation key (Lot 3, step 6).
   *
   * Per controller instance rather than module-level: the container that owns
   * this controller outlives every switch, and a module-level map would be shared
   * with a second transcript pane showing a different thread.
   */
  // Seeded once with the positions kept from earlier boots (drum-30 step 4: the place survives a restart).
  const scrollPositionsRef = useRef(null as unknown as ReturnType<typeof createDurableCodevalancheTranscriptScrollPositionStore>)
  if (!scrollPositionsRef.current) scrollPositionsRef.current = createDurableCodevalancheTranscriptScrollPositionStore()
  const conversationKey = `${input.workspaceId}:${input.conversationId}`
  const conversationKeyRef = useRef(conversationKey)
  /**
   * A restore that could not complete yet, with a bounded number of retries.
   *
   * The first page of a switch is bounded and the rest of the thread follows, so
   * the turn the position names may not exist for a few hundred milliseconds.
   * Unbounded retrying would fight a reader who scrolls in the meantime, so the
   * attempt is abandoned after the history has had its chances. `revealing`: it
   * waits on the transcript's window opening onto the message, which changes no
   * input of the content effect, so the layout observer completes it.
   */
  const pendingRestoreRef = useRef<{ conversationKey: string; attempts: number; revealing?: boolean } | null>(null)
  const pendingSearchRef = useRef<CodevalancheTranscriptSearchRequest | null>(null)
  const searchObserverRef = useRef<MutationObserver | null>(null)
  const pinnedSearchRef = useRef<string | null>(null)
  /**
   * History on demand (9 Oct 2026). The last scroll event's measurement, which
   * is what tells a reader's climb from a layout clamp, and the message the
   * reader is on, which is what keeps their place when a page of older history
   * — or the window opening onto it — lands above them.
   */
  const scrollSampleRef = useRef<(CodevalancheTranscriptScrollSample & { conversationKey: string }) | null>(null)
  const readerAnchorRef = useRef<CodevalancheTranscriptReaderAnchor | null>(null)
  const firstTranscriptMessageRef = useRef<{ conversationKey: string; messageId: string } | null>(null)
  /**
   * Lot fidelity F-C (render churn): what the "jump to latest" control shows
   * now, for this conversation -- the chat state's own value when the host
   * passes it, else the last value this controller stated. RETIRED HERE:
   * stating it on every scroll decision (each streamed delta, each scroll
   * event), which re-rendered the whole chat container every time even when
   * nothing had changed.
   */
  const shownScrollToBottomRef = useRef<{ conversationKey: string; show: boolean } | null>(null)
  if (typeof input.showScrollToBottom === "boolean") {
    shownScrollToBottomRef.current = { conversationKey, show: input.showScrollToBottom }
  }
  function setShowScrollToBottom(show: boolean) {
    const shown = shownScrollToBottomRef.current
    if (shown?.conversationKey === conversationKey && shown.show === show) return
    shownScrollToBottomRef.current = { conversationKey, show }
    input.dispatch({ type: "chat/setShowScrollToBottom", show })
  }

  // Imperative on the ref'd node: the headroom must be in layout before the
  // same-tick anchor scroll, which a React state round-trip cannot guarantee.
  function setAnchorSpacerHeight(height: number) {
    // Any explicit height replaces the end hold; the next follow starts a new one.
    endHoldTotalRef.current = null
    endHoldViewportRef.current = null
    writeSpacerHeight(height)
  }

  function writeSpacerHeight(height: number) {
    const spacer = anchorSpacerRef.current
    if (!spacer) return
    const next = height > 0 ? `${Math.round(height)}px` : "0px"
    if (spacer.style.height !== next) {
      spacer.style.height = next
    }
  }

  function scheduleSingleFrame(callback: () => void) {
    if (scheduledFrameRef.current !== null) {
      window.cancelAnimationFrame(scheduledFrameRef.current)
    }
    scheduledFrameRef.current = window.requestAnimationFrame(() => {
      scheduledFrameRef.current = null
      callback()
    })
  }

  function markProgrammaticScroll() {
    programmaticScrollRef.current = true
    scheduleSingleFrame(() => {
      programmaticScrollRef.current = false
    })
  }

  /**
   * Address a submitted message through the transcript's ONE addressing scheme.
   *
   * This used to scan the raw message-id data attribute, a second scheme that
   * scoped to nothing: with one thread rendered twice it returns whichever pane is
   * first in document order, and this controller would then anchor a scroll in
   * the pane the reader is not in. Resolution now goes through the marker
   * resolver against the one surface this controller owns, so a marker raised in
   * another thread -- an anchor captured before a conversation switch -- yields
   * nothing rather than a confident miss.
   *
   * `roleScope` is a scope, not an address: the element the anchor names is only
   * accepted if it really is a message of the role the caller asked for.
   */
  function readSubmittedMessage(
    roleScope: ArrayLike<HTMLElement>,
    messageIds: readonly string[],
  ): HTMLElement | null {
    const node = chatScrollRef.current
    if (!node) return null
    const surfaceId = namedSurfaceId
      || readRenderedTranscriptSurfaceId(node)
      || DEFAULT_TRANSCRIPT_SURFACE_ID
    const surfaces: TranscriptSurfaceInstance[] = [
      { surfaceId, threadId: input.conversationId },
    ]
    const threadId = activeSubmittedThreadIdRef.current ?? input.conversationId
    const scope = Array.from(roleScope)
    for (const messageId of messageIds) {
      const element = findTranscriptMarkerElement(
        node,
        { threadId, messageId, preferredSurfaceId: surfaceId },
        surfaces,
      )
      if (element && scope.includes(element)) return element
    }
    return null
  }

  function readSubmittedUserMessage(promptId: string | null) {
    const node = chatScrollRef.current
    if (!node) return null
    const userMessages = node.querySelectorAll<HTMLElement>('[data-testid="studio-chat-message-user"]')
    return readSubmittedMessage(userMessages, buildAgentChatSubmittedUserMessageIds(promptId))
  }

  function readSubmittedAssistantMessage(promptId: string | null) {
    const node = chatScrollRef.current
    if (!node) return null
    const assistantMessages = node.querySelectorAll<HTMLElement>('[data-testid="studio-chat-message-assistant"]')
    return readSubmittedMessage(assistantMessages, buildAgentChatSubmittedAssistantMessageIds(promptId))
  }

  function readAnchorMetrics(): AgentChatTimelineAnchorMetrics | null {
    const node = chatScrollRef.current
    if (!node) return null
    let anchor = anchorElementRef.current
    if ((!anchor || !node.contains(anchor)) && activeSubmittedPromptIdRef.current) {
      anchor = readSubmittedUserMessage(activeSubmittedPromptIdRef.current)
      anchorElementRef.current = anchor
    }
    if (!anchor || !node.contains(anchor)) return null
    const containerRect = node.getBoundingClientRect()
    const anchorRect = anchor.getBoundingClientRect()
    const turnEnd = readSubmittedAssistantMessage(
      activeSubmittedPromptIdRef.current,
    ) || anchor
    const turnEndRect = turnEnd.getBoundingClientRect()
    return buildAgentChatTimelineAnchorMetrics({
      anchorContentTop: anchorRect.top - containerRect.top + node.scrollTop,
      turnContentBottom: turnEndRect.bottom - containerRect.top + node.scrollTop,
      clientHeight: node.clientHeight,
      scrollHeight: node.scrollHeight,
    })
  }

  function applyDecision(
    decision: AgentChatTimelineScrollDecision,
    metrics: AgentChatTimelineAnchorMetrics | null,
  ) {
    const node = chatScrollRef.current
    if (!node) return
    scrollModeRef.current = decision.mode
    if (decision.mode !== "free-scrolling") releaseSearchPin()
    // The spacer is the end hold's while following; only the anchoring mode sizes it here.
    if (decision.mode === "anchoring-new-turn" && input.isRunningAgent) {
      setAnchorSpacerHeight(buildAgentChatTimelineAnchorSpacerHeight(metrics))
    }
    setShowScrollToBottom(decision.showScrollToBottom)
    if (decision.action === "hold") return
    markProgrammaticScroll()
    if (decision.action === "scroll-anchor" && metrics) {
      lastAnchorTargetRef.current = metrics.targetScrollTop
      node.scrollTo({ top: metrics.targetScrollTop, behavior: "auto" })
      return
    }
    lastAnchorTargetRef.current = null
    node.scrollTo({ top: node.scrollHeight, behavior: "auto" })
    rememberFollowingEnd()
  }

  function scrollChatToBottom(_behavior: ScrollBehavior = "smooth") {
    const node = chatScrollRef.current
    if (!node) return
    // An explicit jump supersedes a saved position that is still waiting for
    // history; that page arriving must not take the reader back to it.
    pendingRestoreRef.current = null
    releaseSearchPin()
    scrollModeRef.current = "following-end"
    awaitingNewTurnRef.current = false
    activeSubmittedPromptIdRef.current = null
    anchorElementRef.current = null
    lastAnchorTargetRef.current = null
    setAnchorSpacerHeight(0)
    activeSubmittedThreadIdRef.current = null
    markProgrammaticScroll()
    node.scrollTo({
      top: node.scrollHeight,
      behavior: "auto",
    })
    rememberFollowingEnd()
    setShowScrollToBottom(false)
  }

  function primeSubmittedTurnAutoFollow(source?: "voice") {
    // Hands-free is also used while reading earlier messages. Only an explicit
    // jump back (or a keyboard submission) should take that reader to the end.
    if (source === "voice" && scrollModeRef.current === "free-scrolling") return
    pendingRestoreRef.current = null
    awaitingNewTurnRef.current = true
    activeSubmittedPromptIdRef.current = null
    activeSubmittedThreadIdRef.current = null
    anchorElementRef.current = null
    lastAnchorTargetRef.current = null
  }

  function cancelSubmittedTurnAutoFollow() {
    awaitingNewTurnRef.current = false
    activeSubmittedPromptIdRef.current = null
    activeSubmittedThreadIdRef.current = null
    anchorElementRef.current = null
    lastAnchorTargetRef.current = null
  }

  /**
   * The conversation the transcript is actually SHOWING, from the boundary's own
   * stamp, rather than the one the URL names.
   *
   * The two differ for a render or two on every switch: the URL moves first and
   * the payload follows. Keying a saved position on the URL wrote the position of
   * the thread still on screen under the id of the thread being opened — measured
   * in the Lot 3b acceptance run, where the 2 000-turn thread's saved position
   * came back as `followingEnd=1, savedTurns=5`: the neighbouring conversation's
   * end, filed under the long thread's key.
   */
  function readRenderedConversationId(): string | null {
    const node = chatScrollRef.current
    if (!node) return null
    const boundary = node.querySelector('[data-testid="codevalanche-deferred-chat-transcript"]')
    return boundary?.getAttribute("data-conversation-key") ?? null
  }

  /** The message at the top of the viewport: the anchor a re-render cannot move. */
  function readTopVisibleMessage(): { id: string | null; offsetTop: number } | null {
    const node = chatScrollRef.current
    if (!node) return null
    const containerTop = node.getBoundingClientRect().top
    const messages = node.querySelectorAll<HTMLElement>(
      '[data-testid="studio-chat-message-user"],[data-testid="studio-chat-message-assistant"]',
    )
    for (const message of Array.from(messages)) {
      const rect = message.getBoundingClientRect()
      if (rect.bottom > containerTop + 1) {
        return { id: message.getAttribute("data-message-id"), offsetTop: rect.top - containerTop }
      }
    }
    return null
  }

  /**
   * Where the reader is, taken at the current `scrollTop` (history on demand).
   * Only while they are reading back: at the followed end there is nothing to
   * hold, and measuring on every streamed frame would cost a layout walk each.
   */
  function recordReaderAnchor() {
    const node = chatScrollRef.current
    const top = node && scrollModeRef.current === "free-scrolling" ? readTopVisibleMessage() : null
    readerAnchorRef.current = node && top?.id
      ? { conversationKey, messageId: top.id, offsetTop: top.offsetTop, scrollTop: node.scrollTop }
      : null
  }

  /**
   * Keeps the reader's message where it was when content lands ABOVE it — a page
   * of older history, the visible window opening onto it, the loading line
   * giving way to the history strip. Called from the content observer, which
   * runs after layout and before paint, so no frame shows the reader moved.
   * Only while the reader is reading: following the end, anchoring a sent turn
   * and restoring a saved position each own the scroll position themselves.
   */
  function holdReaderAnchor() {
    const node = chatScrollRef.current
    if (!node || scrollModeRef.current !== "free-scrolling") return
    if (awaitingNewTurnRef.current || pendingRestoreRef.current?.conversationKey === conversationKey) return
    const anchor = readerAnchorRef.current
    const element = anchor
      ? Array.from(node.querySelectorAll<HTMLElement>("[data-message-id]"))
        .find((candidate) => candidate.getAttribute("data-message-id") === anchor.messageId) ?? null
      : null
    const correction = resolveCodevalancheTranscriptAnchorCorrection({
      anchor,
      conversationKey,
      scrollTop: node.scrollTop,
      currentOffsetTop: element ? element.getBoundingClientRect().top - node.getBoundingClientRect().top : null,
    })
    if (correction !== 0) {
      markProgrammaticScroll()
      node.scrollTo({ top: node.scrollTop + correction, behavior: "auto" })
    } else if (element && anchor?.conversationKey === conversationKey && anchor.scrollTop === node.scrollTop) {
      // Growth below the reader (a live run at the end): the anchor still holds.
      return
    }
    recordReaderAnchor()
  }

  useLayoutEffect(() => {
    const ids = input.transcriptMessageIds
    const firstMessageId = ids?.[0]
    const previous = firstTranscriptMessageRef.current
    if (previous?.conversationKey === conversationKey && previous.messageId === firstMessageId) return
    firstTranscriptMessageRef.current = firstMessageId ? { conversationKey, messageId: firstMessageId } : null
    // A prepend can deliver a layout scroll before ResizeObserver. Correct the
    // still-visible reader anchor before that event can sample the new top row.
    if (previous?.conversationKey === conversationKey && ids?.includes(previous.messageId)) {
      holdReaderAnchor()
    }
  })

  /** The reader climbed to the start of what is on screen: ask for one older page. */
  function requestOlderHistoryIfNearStart(cause: "scroll" | "wheel-up", previous: CodevalancheTranscriptScrollSample | null) {
    const node = chatScrollRef.current
    if (!node || !input.onRequestOlderHistory) return
    if (pendingRestoreRef.current?.conversationKey === conversationKey) return
    const collapsed = Number(node.querySelector("[data-collapsed-turns]")?.getAttribute("data-collapsed-turns") ?? 0)
    if (shouldRequestOlderTranscriptHistory({
      cause,
      scrollTop: node.scrollTop,
      scrollHeight: node.scrollHeight,
      previous,
      collapsedTurns: Number.isFinite(collapsed) ? collapsed : 0,
      showingThisConversation: readRenderedConversationId() === input.conversationId,
    })) input.onRequestOlderHistory()
  }

  /** A wheel turned upward is intent even at the very top, where no scroll event fires. */
  function handleChatWheel(event: { deltaY: number }) {
    if (event.deltaY < 0) requestOlderHistoryIfNearStart("wheel-up", null)
  }

  function rememberCurrentScrollPosition() {
    const node = chatScrollRef.current
    if (!node) return
    const shownConversationId = readRenderedConversationId()
    // No stamp means no transcript to have a position in.
    if (!shownConversationId) return
    const shownKey = `${input.workspaceId}:${shownConversationId}`
    // A restore in flight is still moving the container; a scroll event raised
    // by that movement would overwrite the very position being restored to.
    if (pendingRestoreRef.current?.conversationKey === shownKey) return
    const distanceFromBottom = node.scrollHeight - node.scrollTop - node.clientHeight
    const top = readTopVisibleMessage()
    const anchorThreadIndex = readAnchorThreadIndex(top?.id ?? null)
    rememberCodevalancheTranscriptScrollPosition(scrollPositionsRef.current, shownKey, {
      scrollTop: node.scrollTop,
      distanceFromBottom,
      anchorMessageId: top?.id ?? null,
      anchorOffsetTop: top?.offsetTop,
      ...(anchorThreadIndex === null ? {} : { anchorThreadIndex }),
      totalTurns: input.transcriptMessageIds?.length ?? input.conversationEntryCount,
      // "At the end" is a state, not a pixel: a thread that grew while the reader
      // was away must put them back at the end, not at the old offset.
      followingEnd: scrollModeRef.current === "following-end"
        || distanceFromBottom <= AGENT_CHAT_FOLLOW_DISTANCE_PX,
    })
    const keptPosition = readCodevalancheTranscriptScrollPosition(scrollPositionsRef.current, shownKey)
    if (keptPosition) keepCodevalancheReadingPosition(shownKey, keptPosition)
  }

  /** Where a loaded message sits in the whole thread, when the host says how much older history is unread. */
  function readAnchorThreadIndex(messageId: string | null): number | null {
    const olderRemaining = input.olderHistoryRemaining
    if (!messageId || typeof olderRemaining !== "number" || !Number.isFinite(olderRemaining)) return null
    const index = input.transcriptMessageIds?.indexOf(messageId) ?? -1
    return index < 0 ? null : Math.max(0, Math.floor(olderRemaining)) + index
  }

  /**
   * This controller took the reader to the end: Scroll to latest, a sent turn,
   * a thread opening at its end. Only the reader's own scroll used to save a
   * position, so the place they had last scrolled up to stayed saved under a
   * thread they had since left at its end, and coming back restored that place
   * (owner, 14 Oct 2026). A map read while the saved position already says so,
   * which is every streamed frame of a followed run.
   */
  function rememberFollowingEnd() {
    if (readCodevalancheTranscriptScrollPosition(scrollPositionsRef.current, conversationKey)?.followingEnd) return
    if (readRenderedConversationId() !== input.conversationId) return
    rememberCurrentScrollPosition()
  }

  /**
   * Puts the reader back where they were, or says why it cannot yet.
   *
   * Returns true when it took responsibility for the scroll position, so the
   * caller does not also apply its own decision and overwrite the restore.
   */
  /**
   * The last restore decision, stamped on the scroll container.
   *
   * The restore is the one behaviour here that cannot be seen from the outside:
   * a transcript at the end of a thread looks identical whether the reader was
   * there, the position was never saved, or the attempt gave up. The attribute
   * is what let the acceptance run name the defect instead of guessing at it.
   */
  function publishRestoreState(state: string) {
    const node = chatScrollRef.current
    if (node && node.dataset.transcriptRestore !== state) node.dataset.transcriptRestore = state
  }

  function applyScrollRestore(): boolean {
    const node = chatScrollRef.current
    if (!node) return false
    const search = pendingSearchRef.current
    if (search && (search.workspaceId !== input.workspaceId || search.conversationKey !== input.conversationId
      || search.isCurrent?.() === false)) {
      stopObservingSearch()
      pendingSearchRef.current = null
      if (pendingRestoreRef.current?.conversationKey === `${search.workspaceId}:${search.conversationKey}`) {
        pendingRestoreRef.current = null
      }
      publishCodevalancheTranscriptRevealRequest({ conversationKey: search.conversationKey, messageId: "", intent: "release-search" })
    }
    // Decide nothing until the transcript on screen is the one being opened:
    // measuring the previous thread's DOM can only produce a wrong answer, and
    // "hold" is the right behaviour for the render or two in between.
    const shownConversationId = readRenderedConversationId()
    if (shownConversationId !== null && shownConversationId !== input.conversationId) {
      const waiting = pendingRestoreRef.current
      pendingRestoreRef.current = waiting?.conversationKey === conversationKey
        ? { conversationKey, attempts: waiting.attempts + 1 }
        : { conversationKey, attempts: 1 }
      publishRestoreState(`awaiting-transcript:${pendingRestoreRef.current.attempts}`)
      return (pendingRestoreRef.current.attempts ?? 0) <= 40
    }
    const pendingSearch = pendingSearchRef.current
    const totalTurns = input.transcriptMessageIds?.length ?? input.conversationEntryCount
    const position = pendingSearch ? {
      anchorMessageId: pendingSearch.messageId,
      anchorOffsetTop: AGENT_CHAT_TIMELINE_TOP_INSET_PX,
      scrollTop: node.scrollTop,
      distanceFromBottom: node.scrollHeight - node.scrollTop - node.clientHeight,
      totalTurns,
      followingEnd: false,
    } : readCodevalancheTranscriptScrollPosition(scrollPositionsRef.current, conversationKey)
    const anchorMessageId = position?.anchorMessageId ?? null
    // Compared as an attribute VALUE rather than built into a selector: a
    // message id carries colons and dots, and escaping it into a selector is a
    // second spelling of the same identity that can silently stop matching.
    const anchorElement = anchorMessageId
      ? Array.from(node.querySelectorAll<HTMLElement>("[data-message-id]"))
        .find((element) => element.getAttribute("data-message-id") === anchorMessageId) ?? null
      : null
    const anchorIndex = anchorMessageId && input.transcriptMessageIds
      ? input.transcriptMessageIds.indexOf(anchorMessageId)
      : -1
    const restore = resolveCodevalancheTranscriptScrollRestore({
      position,
      anchorRendered: Boolean(anchorElement),
      anchorTurnIndex: anchorIndex >= 0 ? anchorIndex : null,
      totalTurns,
      olderHistoryRemaining: input.olderHistoryRemaining,
    })
    if (restore.action === "follow-end") {
      pendingRestoreRef.current = null
      publishRestoreState(position
        ? `follow-end:saved(followingEnd=${position.followingEnd ? 1 : 0},anchor=${position.anchorMessageId ?? "none"},savedTurns=${position.totalTurns},nowTurns=${input.transcriptMessageIds?.length ?? input.conversationEntryCount},index=${anchorIndex})`
        : "follow-end:nothing-saved")
      return false
    }
    if (restore.action === "wait-for-history") {
      const pending = pendingRestoreRef.current
      pendingRestoreRef.current = pending?.conversationKey === conversationKey
        ? { conversationKey, attempts: pending.attempts + 1 }
        : { conversationKey, attempts: 1 }
      // Hold the current position rather than jumping: the reader sees the newest
      // page, and the restore completes when the older one arrives. History is
      // read on demand now, so the place the reader had already reached asks for
      // it, one page per attempt, within the same bounded attempts.
      publishRestoreState(`wait-for-history:${pendingRestoreRef.current.attempts}`)
      input.onRequestOlderHistory?.()
      return (pendingRestoreRef.current.attempts ?? 0) <= 40
    }
    if (restore.action === "restore-offset") {
      pendingRestoreRef.current = null
      scrollModeRef.current = "free-scrolling"
      markProgrammaticScroll()
      node.scrollTo({ top: restore.scrollTop, behavior: "auto" })
      setShowScrollToBottom(true)
      publishRestoreState("restored-offset")
      return true
    }
    if (restore.revealTurnIndex !== null && anchorMessageId) {
      // The thread has the message but the window does not show it. Asking the
      // transcript to open its window is the only way to restore against an
      // element that is not rendered yet; the window opening completes it, in
      // the layout observer below. Addressed by the key the transcript holds its
      // window under, the conversation id: this controller's workspace-qualified
      // key never matched it, so the window stayed shut and the restore waited
      // out its attempts.
      publishCodevalancheTranscriptRevealRequest({ conversationKey: input.conversationId, messageId: anchorMessageId })
      const pending = pendingRestoreRef.current
      pendingRestoreRef.current = pending?.conversationKey === conversationKey
        ? { conversationKey, attempts: pending.attempts + 1, revealing: true }
        : { conversationKey, attempts: 1, revealing: true }
      publishRestoreState(`revealing:${pendingRestoreRef.current.attempts}`)
      return (pendingRestoreRef.current.attempts ?? 0) <= 40
    }
    if (!anchorElement) {
      pendingRestoreRef.current = null
      publishRestoreState("anchor-missing")
      return false
    }
    pendingRestoreRef.current = null
    if (pendingSearch) {
      cancelSubmittedTurnAutoFollow()
      setAnchorSpacerHeight(0)
    }
    scrollModeRef.current = "free-scrolling"
    markProgrammaticScroll()
    const containerRect = node.getBoundingClientRect()
    const anchorRect = anchorElement.getBoundingClientRect()
    // Back where the message sat, not with its first line at the top inset.
    const anchorOffsetTop = position?.anchorOffsetTop ?? AGENT_CHAT_TIMELINE_TOP_INSET_PX
    node.scrollTo({
      top: Math.max(0, anchorRect.top - containerRect.top + node.scrollTop - anchorOffsetTop),
      behavior: "auto",
    })
    recordReaderAnchor()
    setShowScrollToBottom(true)
    publishRestoreState("restored-anchor")
    if (pendingSearch) {
      rememberCodevalancheTranscriptScrollPosition(scrollPositionsRef.current, conversationKey, {
        anchorMessageId,
        anchorOffsetTop: anchorElement.getBoundingClientRect().top - containerRect.top,
        scrollTop: node.scrollTop,
        distanceFromBottom: node.scrollHeight - node.scrollTop - node.clientHeight,
        totalTurns,
        followingEnd: false,
      })
      const keptPosition = readCodevalancheTranscriptScrollPosition(scrollPositionsRef.current, conversationKey)
      if (keptPosition) keepCodevalancheReadingPosition(conversationKey, keptPosition)
      pendingSearchRef.current = null
      stopObservingSearch()
      pinnedSearchRef.current = conversationKey
      pendingSearch.onLanded?.()
    }
    return true
  }

  function releaseSearchPin() {
    if (pinnedSearchRef.current !== conversationKey) return
    pinnedSearchRef.current = null
    publishCodevalancheTranscriptRevealRequest({ conversationKey: input.conversationId, messageId: "", intent: "release-search" })
  }

  function stopObservingSearch() {
    searchObserverRef.current?.disconnect()
    searchObserverRef.current = null
  }

  function jumpToSearchMessage(request: CodevalancheTranscriptSearchRequest) {
    const node = chatScrollRef.current
    const { messageId } = request
    if (!node || !input.transcriptMessageIds?.includes(messageId)
      || pendingSearchRef.current === request || request.isCurrent?.() === false) return
    stopObservingSearch()
    pendingSearchRef.current = request
    applyScrollRestore()
    if (pendingSearchRef.current === request && typeof MutationObserver === "function") {
      const observer = new MutationObserver(() => {
        if (!applyScrollRestoreRef.current()) stopObservingSearch()
      })
      observer.observe(node, { childList: true, subtree: true })
      searchObserverRef.current = observer
    }
  }

  const jumpToSearchMessageRef = useRef(jumpToSearchMessage)
  jumpToSearchMessageRef.current = jumpToSearchMessage
  useEffect(() => subscribeCodevalancheTranscriptRevealRequests((request) => {
    if (request.intent !== "search" || request.workspaceId !== input.workspaceId
      || request.conversationKey !== input.conversationId) return
    jumpToSearchMessageRef.current(request)
  }, true), [input.workspaceId, input.conversationId])
  useEffect(() => {
    const request = readCodevalancheTranscriptSearchRequest(input.workspaceId, input.conversationId)
    if (request) jumpToSearchMessageRef.current(request)
    else if (pendingSearchRef.current?.isCurrent?.() === false) applyScrollRestoreRef.current()
  })

  function handleChatScroll() {
    const node = chatScrollRef.current
    if (!node) return
    const distanceFromBottom = node.scrollHeight - node.scrollTop - node.clientHeight
    const previousSample = scrollSampleRef.current?.conversationKey === conversationKey ? scrollSampleRef.current : null
    scrollSampleRef.current = { conversationKey, scrollTop: node.scrollTop, scrollHeight: node.scrollHeight }
    // A switch commits the new thread before the effect below takes it over, and
    // the browser, clamping the previous thread's offset to the new thread's
    // height, can raise a scroll event in between. That is layout, not the
    // reader: read as theirs, it decided the mode from the wrong thread's offset
    // and saved that offset as the arriving thread's position, which the restore
    // then read back instead of the place the reader had left there.
    if (conversationKeyRef.current !== conversationKey) return
    if (programmaticScrollRef.current) {
      recordReaderAnchor()
      return
    }
    const anchorBeforeRead = anchorElementRef.current
    const anchorWasDetached = Boolean(anchorBeforeRead && !node.contains(anchorBeforeRead))
    const metrics = readAnchorMetrics()
    if (anchorWasDetached) {
      if (anchorElementRef.current && metrics) {
        applyDecision(decideAgentChatTimelineScroll({
          mode: scrollModeRef.current,
          event: "content",
          distanceFromBottom,
          anchorMetrics: metrics,
        }), metrics)
      }
      return
    }
    const target = lastAnchorTargetRef.current
    const decision = decideAgentChatTimelineScroll({
      mode: scrollModeRef.current,
      event: "reader-scroll",
      distanceFromBottom,
      anchorMetrics: metrics,
      anchorAligned:
        target !== null &&
        Math.abs(node.scrollTop - target) <= AGENT_CHAT_TIMELINE_ALIGNMENT_TOLERANCE_PX,
    })
    applyDecision(decision, metrics)
    // AFTER the decision, not before. A reader-driven scroll is the only thing
    // that defines "where the reader was" — a programmatic one is this
    // controller's own doing and returned above — but the mode this scroll
    // establishes is only known once the decision has been applied. Recording
    // first meant a reader who scrolled up out of "following-end" saved
    // `followingEnd: true`, and the restore then sent them back to the end of
    // the thread they had just scrolled away from. Measured in the Lot 3b
    // acceptance run: saved 4 915 px, restored 15 163 px, at the very bottom.
    rememberCurrentScrollPosition()
    recordReaderAnchor()
    requestOlderHistoryIfNearStart("scroll", previousSample)
  }

  // activeSubmittedThreadIdRef is deliberately NOT cleared by this effect. It
  // holds the thread the anchor was captured in, and keeping it is what makes
  // the resolution below refuse on a conversation change instead of latching
  // onto a same-id message in the thread now on screen. It is replaced when the
  // next turn is primed, and cleared by cancel and by jump-to-latest.
  useEffect(() => {
    conversationKeyRef.current = conversationKey
    if (pinnedSearchRef.current !== conversationKey) pinnedSearchRef.current = null
    awaitingNewTurnRef.current = false
    activeSubmittedPromptIdRef.current = null
    anchorElementRef.current = null
    // A switch states the jump control once for the thread now open: the chat
    // state rendered during the switch may still be a placeholder.
    shownScrollToBottomRef.current = null
    // The reader's own position in THIS thread wins over the default of jumping
    // to its end. When there is nothing to restore, or the position cannot be
    // resolved, the original decision runs unchanged.
    setAnchorSpacerHeight(0)
    if (applyScrollRestore()) return
    const metrics = readAnchorMetrics()
    applyDecision(decideAgentChatTimelineScroll({
      mode: scrollModeRef.current,
      event: "conversation-change",
      distanceFromBottom: 0,
      anchorMetrics: metrics,
    }), metrics)
  }, [input.workspaceId, input.conversationId])

  useEffect(() => {
    const node = chatScrollRef.current
    if (!node) return
    if (awaitingNewTurnRef.current) {
      const promptId = input.pendingPromptId
      const submittedUserMessage = readSubmittedUserMessage(promptId)
      const awaiting = resolveAgentChatAwaitingSubmittedTurn({
        pendingPromptId: promptId,
        submittedMessageRendered: Boolean(submittedUserMessage),
        isRunningAgent: input.isRunningAgent,
      })
      if (awaiting === "anchor" && promptId && submittedUserMessage) {
        awaitingNewTurnRef.current = false
        activeSubmittedPromptIdRef.current = promptId
        // Recorded WITH the prompt: from here on the anchor belongs to this
        // thread, and a later re-resolution in another one must fail rather
        // than find a same-id message there.
        activeSubmittedThreadIdRef.current = input.conversationId
        anchorElementRef.current = submittedUserMessage
        // A new turn starts at its natural height: the previous turn's hold is released.
        setAnchorSpacerHeight(0)
        const metrics = readAnchorMetrics()
        applyDecision(decideAgentChatTimelineScroll({
          mode: scrollModeRef.current,
          event: "new-user-turn",
          distanceFromBottom: node.scrollHeight - node.scrollTop - node.clientHeight,
          anchorMetrics: metrics,
        }), metrics)
        return
      }
      if (awaiting === "hold") {
        // Owner, 16 Nov 2026: waiting for the sent turn's own message must not
        // freeze a reader who is at the end. RETIRED HERE: returning without a
        // decision, so a send whose message never rendered under the id waited
        // for (a coordinator conversation, a message to a running agent) froze
        // the view for the whole run while new rows kept arriving below it.
        // A reader who had scrolled away keeps their place until the turn lands.
        if (scrollModeRef.current === "following-end") {
          const followMetrics = readAnchorMetrics()
          applyDecision(decideAgentChatTimelineScroll({
            mode: scrollModeRef.current,
            event: "content",
            distanceFromBottom: node.scrollHeight - node.scrollTop - node.clientHeight,
            anchorMetrics: followMetrics,
          }), followMetrics)
        }
        return
      }
      // Q61: nothing of this window's own is on its way; follow the content.
      awaitingNewTurnRef.current = false
    }
    // A restore still in flight completes here: the older page has arrived, or
    // the transcript has opened its window to the anchor.
    if (pendingRestoreRef.current?.conversationKey === conversationKey && applyScrollRestore()) return
    const metrics = readAnchorMetrics()
    applyDecision(decideAgentChatTimelineScroll({
      mode: scrollModeRef.current,
      event: "content",
      distanceFromBottom: node.scrollHeight - node.scrollTop - node.clientHeight,
      anchorMetrics: metrics,
    }), metrics)
  }, [
    input.conversationEntryCount,
    input.latestRunId,
    input.pendingPromptId,
    input.pendingPromptCreatedAt,
    input.streamingContentLength,
    input.noticeCount,
  ])

  // The place a reader scrolled to is saved under the ids on screen at that moment. A turn that
  // has just finished is still on screen under its live id, and the thread's own list does not
  // count it yet; once the thread lists it under its kept id, nothing scrolls, so nothing saved
  // the place again. After a restart the live id was gone and the reader was sent to the end
  // (drum-30 step 4 on 1.1.75.2, two runs in three: saved anchor desktop-assistant-cq_…,
  // savedTurns=0). The place is saved again, as the reader left it, when the list changes.
  useEffect(() => {
    if (scrollModeRef.current !== "free-scrolling" || conversationKeyRef.current !== conversationKey) return
    if (readRenderedConversationId() !== input.conversationId) return
    rememberCurrentScrollPosition()
  }, [input.transcriptMessageIds])

  // A deferred Markdown render, GFM load or timeline row can change the
  // transcript's height without changing any of the content-effect inputs.
  // Observe the inner column for child growth and the scroll container for
  // viewport height changes when the composer or terminal takes more room.
  // One frame coalesces bursty row updates
  // without adding work to composer keystrokes or taking over a reader's scroll.
  // The observer lives as long as the thread; the restore it completes must
  // read the thread as this render has it.
  function holdEndAgainstShrink(node: HTMLDivElement) {
    if (scrollModeRef.current !== "following-end"
      || pendingRestoreRef.current?.conversationKey === conversationKey) return
    const spacer = anchorSpacerRef.current
    if (!spacer) return
    const current = Number.parseFloat(spacer.style.height) || 0
    const hold = resolveAgentChatEndHold({
      heldTotal: endHoldTotalRef.current,
      scrollHeight: node.scrollHeight,
      spacer: current,
      viewport: { height: node.clientHeight, heldHeight: endHoldViewportRef.current },
    })
    endHoldTotalRef.current = hold.heldTotal
    endHoldViewportRef.current = node.clientHeight
    if (Math.round(hold.spacer) !== Math.round(current)) writeSpacerHeight(hold.spacer)
    if (node.scrollHeight - node.scrollTop - node.clientHeight > 1) {
      markProgrammaticScroll()
      node.scrollTo({ top: node.scrollHeight, behavior: "auto" })
    }
  }

  const applyScrollRestoreRef = useRef(applyScrollRestore)
  applyScrollRestoreRef.current = applyScrollRestore
  useEffect(() => {
    const node = chatScrollRef.current
    const content = node?.firstElementChild
    if (!node || !content || typeof ResizeObserver !== "function") return
    let frame: number | null = null
    let disposed = false
    const observer = new ResizeObserver(() => {
      if (disposed) return
      // The window opened onto a restore's message: put the reader on it before
      // the newest turns are painted.
      const pending = pendingRestoreRef.current
      if (chatScrollRef.current === node && pending?.conversationKey === conversationKey && pending.revealing) {
        applyScrollRestoreRef.current()
      }
      // Synchronously, before paint: older history landing above a reader who
      // is reading back must not move what they are reading (history on demand).
      if (chatScrollRef.current === node) holdReaderAnchor()
      // Also before paint: the end of a followed turn shrinking must not drop the view.
      if (chatScrollRef.current === node) holdEndAgainstShrink(node)
      if (frame !== null) return
      frame = window.requestAnimationFrame(() => {
        frame = null
        if (disposed || chatScrollRef.current !== node) return
        // A wait for a sent turn does not stop this: the reader at the end
        // follows growth while the turn is on its way (owner, 16 Nov 2026).
        if (scrollModeRef.current !== "following-end"
          || pendingRestoreRef.current?.conversationKey === conversationKey) return
        const shownConversationId = readRenderedConversationId()
        if (shownConversationId !== null && shownConversationId !== input.conversationId) return
        if (node.scrollHeight - node.scrollTop - node.clientHeight <= 1) return
        markProgrammaticScroll()
        node.scrollTo({ top: node.scrollHeight, behavior: "auto" })
      })
    })
    observer.observe(content)
    observer.observe(node)
    return () => {
      disposed = true
      observer.disconnect()
      if (frame !== null) window.cancelAnimationFrame(frame)
    }
  }, [input.workspaceId, input.conversationId])

  useEffect(() => {
    return () => {
      stopObservingSearch()
      if (scheduledFrameRef.current !== null) {
        window.cancelAnimationFrame(scheduledFrameRef.current)
      }
    }
  }, [])

  return {
    chatScrollRef,
    anchorSpacerRef,
    scrollChatToBottom,
    primeSubmittedTurnAutoFollow,
    cancelSubmittedTurnAutoFollow,
    handleChatScroll,
    handleChatWheel,
  }
}
