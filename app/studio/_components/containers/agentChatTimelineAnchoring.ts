export type AgentChatTimelineScrollMode =
  | "following-end"
  | "anchoring-new-turn"
  | "free-scrolling"

type AgentChatTimelineScrollAction =
  | "scroll-end"
  | "scroll-anchor"
  | "hold"

export type AgentChatTimelineAnchorMetrics = {
  targetScrollTop: number
  turnHeight: number
  usableViewportHeight: number
  overflowsUsableViewport: boolean
}

export type AgentChatTimelineScrollDecision = {
  mode: AgentChatTimelineScrollMode
  action: AgentChatTimelineScrollAction
  showScrollToBottom: boolean
}

export const AGENT_CHAT_FOLLOW_DISTANCE_PX = 160
const AGENT_CHAT_SCROLL_BUTTON_DISTANCE_PX = 96
export const AGENT_CHAT_TIMELINE_TOP_INSET_PX = 20
export const AGENT_CHAT_TIMELINE_ALIGNMENT_TOLERANCE_PX = 2

export function buildAgentChatSubmittedUserMessageIds(
  promptId: string | null,
): string[] {
  const normalizedPromptId = promptId?.trim() || ""
  if (!normalizedPromptId) return []
  return [
    `agent-loop-user-${normalizedPromptId}`,
    `desktop-user-${normalizedPromptId}`,
  ]
}

export function buildAgentChatSubmittedAssistantMessageIds(
  promptId: string | null,
): string[] {
  const normalizedPromptId = promptId?.trim() || ""
  return normalizedPromptId
    ? [
        `agent-loop-assistant-${normalizedPromptId}`,
        `desktop-assistant-${normalizedPromptId}`,
      ]
    : []
}

export function buildAgentChatTimelineAnchorMetrics(input: {
  anchorContentTop: number
  turnContentBottom?: number
  clientHeight: number
  scrollHeight: number
  topInset?: number
}): AgentChatTimelineAnchorMetrics | null {
  const topInset = input.topInset ?? AGENT_CHAT_TIMELINE_TOP_INSET_PX
  const turnContentBottom = input.turnContentBottom ?? input.scrollHeight
  const values = [
    input.anchorContentTop,
    turnContentBottom,
    input.clientHeight,
    input.scrollHeight,
    topInset,
  ]
  if (values.some((value) => !Number.isFinite(value) || value < 0)) {
    return null
  }
  if (
    input.clientHeight === 0 ||
    input.anchorContentTop > input.scrollHeight ||
    turnContentBottom < input.anchorContentTop
  ) {
    return null
  }

  const targetScrollTop = Math.max(0, input.anchorContentTop - topInset)
  const turnHeight = Math.max(
    0,
    Math.min(turnContentBottom, input.scrollHeight) - input.anchorContentTop,
  )
  const usableViewportHeight = Math.max(0, input.clientHeight - topInset)
  return {
    targetScrollTop,
    turnHeight,
    usableViewportHeight,
    overflowsUsableViewport: turnHeight > usableViewportHeight,
  }
}

/**
 * Headroom reserved below the transcript so a freshly anchored short turn can
 * actually reach its top inset: without it the anchor target can exceed the
 * container's maximum scroll offset and the turn sticks mid-viewport. The
 * reservation shrinks as the streamed response grows and disappears once the
 * turn overflows the usable viewport.
 */
export function buildAgentChatTimelineAnchorSpacerHeight(
  metrics: AgentChatTimelineAnchorMetrics | null,
): number {
  if (!metrics) return 0
  return Math.max(0, metrics.usableViewportHeight - metrics.turnHeight)
}

export function decideAgentChatTimelineScroll(input: {
  mode: AgentChatTimelineScrollMode
  event:
    | "new-user-turn"
    | "content"
    | "reader-scroll"
    | "jump-to-end"
    | "conversation-change"
  distanceFromBottom: number
  anchorMetrics: AgentChatTimelineAnchorMetrics | null
  anchorAligned?: boolean
}): AgentChatTimelineScrollDecision {
  if (input.event === "jump-to-end" || input.event === "conversation-change") {
    return {
      mode: "following-end",
      action: "scroll-end",
      showScrollToBottom: false,
    }
  }

  // A sent message used to be pinned to the top of the viewport with a spacer
  // reserved under it, and the timeline jumped to the end only once the
  // answer outgrew the viewport. The owner read that as the message "going
  // to the top" and the view "jumping down" at the end (2026-09-02). The
  // timeline now behaves like an ordinary chat: the sent message lands at the
  // end, the answer streams under it, and the view follows the end until the
  // reader scrolls away.
  if (input.event === "new-user-turn") {
    return {
      mode: "following-end",
      action: "scroll-end",
      showScrollToBottom: false,
    }
  }

  if (input.event === "reader-scroll") {
    // Scrolling back to (near) the end resumes following; scrolling away
    // hands control to the reader and offers the jump button.
    if (input.distanceFromBottom <= AGENT_CHAT_FOLLOW_DISTANCE_PX) {
      return {
        mode: "following-end",
        action: "hold",
        showScrollToBottom: false,
      }
    }
    return {
      mode: "free-scrolling",
      action: "hold",
      showScrollToBottom:
        input.distanceFromBottom > AGENT_CHAT_SCROLL_BUTTON_DISTANCE_PX,
    }
  }

  if (input.mode === "following-end") {
    return {
      mode: "following-end",
      action: "scroll-end",
      showScrollToBottom: false,
    }
  }
  if (input.mode === "free-scrolling") {
    return {
      mode: "free-scrolling",
      action: "hold",
      showScrollToBottom:
        input.distanceFromBottom > AGENT_CHAT_SCROLL_BUTTON_DISTANCE_PX,
    }
  }
  // Content arriving in the (now unreachable) anchoring mode follows the end.
  return {
    mode: "following-end",
    action: "scroll-end",
    showScrollToBottom: false,
  }
}

/**
 * What the transcript does with content while it WAITS for a turn this window
 * just sent (the send primed it to land on that turn's message).
 *
 *   "anchor"       the turn's message is on screen: land on it.
 *   "hold"         the turn is on its way (its prompt is pending, or the run it
 *                  starts is still starting): do not move before it renders.
 *   "stop-waiting" nothing of this window's own is on its way any more: follow
 *                  the content like any other.
 *
 * Q61 (lane MB, 24 Sep 2026): the wait used to end ONLY when this window's own
 * pending prompt rendered. A send that went to the queue or to the running
 * agent, or that failed, never produced one, so every later content change —
 * the queued row's run starting, its answer — was ignored and the view stopped
 * following the end while the person sat at the bottom.
 */
export function resolveAgentChatAwaitingSubmittedTurn(input: {
  pendingPromptId: string | null
  submittedMessageRendered: boolean
  isRunningAgent: boolean
}): "anchor" | "hold" | "stop-waiting" {
  if (input.pendingPromptId && input.submittedMessageRendered) return "anchor"
  if (input.pendingPromptId || input.isRunningAgent) return "hold"
  return "stop-waiting"
}

/** Most blank room the end hold keeps under the last message. */
export const AGENT_CHAT_END_HOLD_MAX_PX = AGENT_CHAT_FOLLOW_DISTANCE_PX

/**
 * The end hold (1.1.73.10, owner 23 Nov 2026: "a sent message must not jump").
 *
 * While the reader follows the end, the bottom of a turn can SHRINK: the
 * "Working" row leaves as the answer's footer arrives, a preview row is swapped
 * for the shorter final one. The browser then clamps the scroll offset and the
 * whole transcript drops by that much in one frame, which reads as the sent
 * message jumping down. Measured in the installed app: 30 px on every turn.
 *
 * The hold keeps the transcript at least as tall as it last was by reserving
 * the lost height under it, so the view stays where it is. New content uses
 * that room first; the reservation is released when the next turn is sent, the
 * conversation changes or the reader jumps to the end, and it never exceeds
 * `cap`, so a large card leaving still lets the view move.
 *
 * Only content can shrink. The column always fills the viewport, so a viewport
 * that gets shorter (an approval card opening above the composer) lowers the
 * scroll height of a short conversation too; held as lost content, that pushed
 * the sent message off a mostly empty screen (23 Dec 2026). A viewport change
 * reserves nothing new, and a transcript that then fits needs no room at all.
 */
export function resolveAgentChatEndHold(input: {
  heldTotal: number | null
  scrollHeight: number
  spacer: number
  cap?: number
  viewport?: { height: number; heldHeight: number | null }
}): { spacer: number; heldTotal: number } {
  const cap = input.cap ?? AGENT_CHAT_END_HOLD_MAX_PX
  const natural = Math.max(0, input.scrollHeight - Math.max(0, input.spacer))
  const { height, heldHeight } = input.viewport ?? { height: 0, heldHeight: null }
  if (heldHeight !== null && heldHeight !== height) {
    const kept = natural <= height ? 0 : Math.min(cap, Math.max(0, input.spacer))
    return { spacer: kept, heldTotal: natural + kept }
  }
  const spacer = input.heldTotal === null
    ? 0
    : Math.min(cap, Math.max(0, input.heldTotal - natural))
  return { spacer, heldTotal: natural + spacer }
}
