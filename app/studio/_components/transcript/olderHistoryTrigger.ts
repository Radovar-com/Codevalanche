/**
 * WHEN THE READER IS ASKING FOR OLDER HISTORY, AND HOW THEIR PLACE IS KEPT WHILE
 * IT ARRIVES (history on demand, owner decision 9 Oct 2026).
 *
 * Older pages of a conversation are read only when the reader climbs to the
 * start of what is on screen — Claude does the same — so the question
 * "is this the reader climbing?" has to be answered from the scroll container
 * alone, and answered NO for everything that is not the reader:
 *
 * - opening a conversation: the scroll owner puts the reader at the newest end,
 *   which is never near the start of a page worth paging from;
 * - a programmatic scroll (follow the end, restore a position): the owner marks
 *   those and never asks;
 * - a layout clamp: swapping a long thread for a short one pulls `scrollTop`
 *   toward 0 and fires the same `scroll` event a reader's would. The content
 *   changed size under it, which a reader's scroll never does, so a scroll whose
 *   `scrollHeight` moved is not counted;
 * - loaded turns that are only COLLAPSED (the visible window): opening those
 *   comes first and costs no read.
 *
 * A wheel turned upward is unambiguous intent, and the only signal left once the
 * reader is already at the very top (no scroll event fires at 0) or the thread
 * is too short to scroll.
 *
 * Pure: no DOM, no React. The scroll owner measures and asks.
 */

/**
 * How close to the start, in CSS pixels, a reader's climb has to come before the
 * next older page is asked for. About a screen of lead, so the page is usually
 * there before the reader reaches the top.
 */
export const CODEVALANCHE_TRANSCRIPT_OLDER_HISTORY_THRESHOLD_PX = 600

export type CodevalancheTranscriptScrollSample = { scrollTop: number; scrollHeight: number }

export function shouldRequestOlderTranscriptHistory(input: {
  /** A `scroll` event the owner did not cause, or a wheel turned upward. */
  cause: "scroll" | "wheel-up"
  scrollTop: number
  scrollHeight: number
  /** The previous scroll event's measurement in the same conversation. */
  previous: CodevalancheTranscriptScrollSample | null
  /** Turns already loaded but collapsed out of the visible window. */
  collapsedTurns: number
  /** The transcript on screen is the conversation this owner scrolls. */
  showingThisConversation: boolean
  thresholdPx?: number
}): boolean {
  if (!input.showingThisConversation) return false
  if (input.collapsedTurns > 0) return false
  const threshold = input.thresholdPx ?? CODEVALANCHE_TRANSCRIPT_OLDER_HISTORY_THRESHOLD_PX
  if (!(input.scrollTop <= threshold)) return false
  if (input.cause === "wheel-up") return true
  const previous = input.previous
  if (!previous) return false
  if (previous.scrollHeight !== input.scrollHeight) return false
  return input.scrollTop < previous.scrollTop
}

/**
 * Where the reader is: the message at the top of the viewport and its offset
 * from the container's top edge, taken at a known `scrollTop`.
 */
export type CodevalancheTranscriptReaderAnchor = {
  conversationKey: string
  messageId: string
  offsetTop: number
  scrollTop: number
}

/**
 * The scroll correction that puts the reader's message back where it was after
 * content changed ABOVE it, or 0.
 *
 * Only when nothing has scrolled since the anchor was taken: if `scrollTop`
 * moved, the browser's own scroll anchoring (or the reader, or the owner) has
 * already decided the position, and correcting on top of it would move the
 * reader twice. The browser does not anchor at `scrollTop` 0, nor when the first
 * visible box is the history strip above the inserted turns — those are the
 * cases this answers.
 */
export function resolveCodevalancheTranscriptAnchorCorrection(input: {
  anchor: CodevalancheTranscriptReaderAnchor | null
  conversationKey: string
  scrollTop: number
  /** The anchor message's offset from the container's top edge now, or null when it is gone. */
  currentOffsetTop: number | null
}): number {
  const anchor = input.anchor
  if (!anchor || anchor.conversationKey !== input.conversationKey) return 0
  if (input.scrollTop !== anchor.scrollTop) return 0
  if (input.currentOffsetTop === null || !Number.isFinite(input.currentOffsetTop)) return 0
  const delta = input.currentOffsetTop - anchor.offsetTop
  return Math.abs(delta) >= 1 ? delta : 0
}
