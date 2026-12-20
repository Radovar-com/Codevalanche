/**
 * Where the reader was in a transcript, per conversation key (Lot 3, step 6).
 *
 * Draft and selection already survive a switch (`studioConversationChatState`);
 * scroll did not. Coming back to a thread put the reader at the end of it, which
 * for a long conversation means losing the place they were reading.
 *
 * THE HARD CASE, and the reason this is a decision rather than a `scrollTop`
 * assignment. The conversation resource answers with a BOUNDED first page and the
 * rest of the thread follows behind it. So a position taken at 2 000 turns is read
 * back at a moment when only the newest 120 have arrived, and the turn it names
 * does not exist yet. Assigning the saved pixel offset then lands somewhere
 * arbitrary, and the reader is thrown a second time when the history arrives. So
 * the anchor is a MESSAGE, the decision can say "wait", and the caller re-asks
 * when the thread grows.
 *
 * The pixel offset is kept only as the fallback for a thread that has not changed
 * at all, because pixels are not stable across a re-render: a code block that
 * highlights, an image that loads or a window that opens all move them.
 *
 * Pure: no DOM, no React. The caller measures and applies.
 */

export type CodevalancheTranscriptScrollPosition = {
  scrollTop: number
  /** Kept so a thread that grew at the end can still be recognised as "at the end". */
  distanceFromBottom: number
  /** The message at the top of the viewport: the anchor that survives a re-render. */
  anchorMessageId: string | null
  /**
   * Where that message's top sat below the viewport's top (negative once it
   * has scrolled past it). The restore puts it back there: a reader halfway
   * down a long answer returns halfway down it, not to its first line.
   */
  anchorOffsetTop?: number
  /**
   * The anchor's place in the WHOLE thread, counted from its first message (older history not
   * yet read + its index among the loaded ones). The loaded page is the newest part of a thread
   * that only grows at its end, so this index stays true while new turns arrive, and it is what
   * tells "the message is in history not read yet" from "the message is gone" (6 Dec 2026).
   */
  anchorThreadIndex?: number
  /** How many turns the thread had when this position was taken. */
  totalTurns: number
  /** The reader was following the end, so there is nothing to restore. */
  followingEnd: boolean
}

/**
 * Enough for the fifty rapid switches the plan's acceptance runs, plus the
 * threads around them. Positions are a few numbers each; the bound is here so
 * the map cannot grow for the life of the tab.
 */
export const CODEVALANCHE_TRANSCRIPT_SCROLL_POSITION_MAX_ENTRIES = 48

export type CodevalancheTranscriptScrollPositionStore = {
  /** Insertion-ordered, so the first key is the least recently written. */
  entries: Map<string, CodevalancheTranscriptScrollPosition>
  maxEntries: number
}

export function createCodevalancheTranscriptScrollPositionStore(
  options: { maxEntries?: number } = {},
): CodevalancheTranscriptScrollPositionStore {
  return {
    entries: new Map(),
    maxEntries: Math.max(1, options.maxEntries ?? CODEVALANCHE_TRANSCRIPT_SCROLL_POSITION_MAX_ENTRIES),
  }
}

export function rememberCodevalancheTranscriptScrollPosition(
  store: CodevalancheTranscriptScrollPositionStore,
  conversationKey: string,
  position: CodevalancheTranscriptScrollPosition,
): void {
  // A measurement taken while the container was detached or mid-layout is not a
  // position; remembering it would restore the reader to nowhere.
  if (!Number.isFinite(position.scrollTop) || !Number.isFinite(position.distanceFromBottom)) return
  if (!Number.isFinite(position.totalTurns)) return
  store.entries.delete(conversationKey)
  store.entries.set(conversationKey, position)
  while (store.entries.size > store.maxEntries) {
    const oldest = store.entries.keys().next().value
    if (oldest === undefined) break
    store.entries.delete(oldest)
  }
}

export function readCodevalancheTranscriptScrollPosition(
  store: CodevalancheTranscriptScrollPositionStore,
  conversationKey: string,
): CodevalancheTranscriptScrollPosition | null {
  return store.entries.get(conversationKey) ?? null
}

/** Drops the positions of a project whose conversations are no longer reachable. */
export function forgetCodevalancheTranscriptScrollPositions(
  store: CodevalancheTranscriptScrollPositionStore,
  matches: (conversationKey: string) => boolean,
): void {
  for (const key of [...store.entries.keys()]) {
    if (matches(key)) store.entries.delete(key)
  }
}

export type CodevalancheTranscriptScrollRestore =
  | { action: "follow-end"; revealTurnIndex: null; scrollTop: null }
  | { action: "restore-anchor"; revealTurnIndex: number | null; scrollTop: null }
  | { action: "restore-offset"; revealTurnIndex: null; scrollTop: number }
  | { action: "wait-for-history"; revealTurnIndex: null; scrollTop: null }

export function resolveCodevalancheTranscriptScrollRestore(input: {
  position: CodevalancheTranscriptScrollPosition | null
  /** The anchor message is in the DOM right now. */
  anchorRendered: boolean
  /** Its index in the full turn list, or null when the thread does not contain it. */
  anchorTurnIndex: number | null
  /** How many turns the thread currently has. */
  totalTurns: number
  /**
   * How many older messages the thread holds that are not loaded yet; omitted when the host
   * does not know. With it, a page that has the same length but moved on is not mistaken for
   * the whole thread.
   */
  olderHistoryRemaining?: number
}): CodevalancheTranscriptScrollRestore {
  const followEnd: CodevalancheTranscriptScrollRestore = { action: "follow-end", revealTurnIndex: null, scrollTop: null }
  const position = input.position
  if (!position) return followEnd
  if (position.followingEnd) return followEnd

  if (position.anchorMessageId) {
    if (input.anchorRendered) return { action: "restore-anchor", revealTurnIndex: null, scrollTop: null }
    if (input.anchorTurnIndex !== null && Number.isFinite(input.anchorTurnIndex)) {
      // The thread has the message but the window does not show it: open the
      // window to it, then restore against the element.
      return { action: "restore-anchor", revealTurnIndex: Math.floor(input.anchorTurnIndex), scrollTop: null }
    }
    // The thread does not contain it. The anchor sits in older history that has not been read
    // yet: the newest page moved on while the reader was away (an agent kept writing), so the
    // page has the same number of turns but other messages. Comparing the two lengths read that
    // as "the message is gone" and sent the reader to the end (Maintainer, 6 Dec 2026, 1.1.80).
    const olderRemaining = input.olderHistoryRemaining
    const anchorThreadIndex = position.anchorThreadIndex
    if (typeof olderRemaining === "number" && olderRemaining > 0
      && typeof anchorThreadIndex === "number" && Number.isFinite(anchorThreadIndex)
      && anchorThreadIndex < olderRemaining) {
      return { action: "wait-for-history", revealTurnIndex: null, scrollTop: null }
    }
    // While the thread is still SHORTER than it
    // was when the position was taken, the older page simply has not arrived;
    // waiting is what stops the reader being thrown somewhere arbitrary and then
    // thrown again. Once the thread is as long as it was, the message is really
    // gone and holding the transcript unscrolled would be worse.
    return input.totalTurns < position.totalTurns
      ? { action: "wait-for-history", revealTurnIndex: null, scrollTop: null }
      : followEnd
  }

  // No anchor was captured (an empty or still-loading transcript). Pixels are
  // only meaningful while nothing about the thread has changed.
  return input.totalTurns === position.totalTurns
    ? { action: "restore-offset", revealTurnIndex: null, scrollTop: position.scrollTop }
    : followEnd
}
