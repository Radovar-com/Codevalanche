/**
 * Which turns of a transcript are RENDERED, and which are collapsed behind the
 * accessible history region (Lot 3, step 7).
 *
 * Measured before this existed, on the reference profile copy, with the silent
 * eighty-entry truncation lifted so the whole thread actually reached the
 * client: a 2 000-entry conversation took 5.2 s from click to settled, 2.2 s of
 * it inside the transcript's own render spans, across 1 000 Markdown subtrees,
 * ending at 500 581 DOM nodes and a 111 MB heap. A 500-entry conversation: 3.0 s,
 * 944 ms, 290 subtrees, 125 478 nodes, 44 MB.
 *
 * THREE PROPERTIES THE WINDOW MUST HAVE, and this module is where they live.
 *
 * 1. The END of the thread is always rendered. "Scroll to bottom on stream" and
 *    the anchoring of a submitted turn both address the last message; a window
 *    that could exclude it would break both, silently.
 * 2. A short thread is not windowed at all. Below the threshold the window would
 *    only add a collapsed region that holds nothing and a branch that never runs.
 * 3. Nothing is thrown away. The collapsed turns are handed back in order so the
 *    caller can render them as text — copy, find-in-page, selection and the
 *    accessibility tree keep the whole conversation. A window that hid history
 *    would be the same defect as `entries.slice(-80)`, one layer up.
 *
 * Pure: no React, no DOM, no measurement. The caller owns the state and resets
 * it on the conversation key.
 */

/**
 * Below this many turns nothing is windowed.
 *
 * Chosen from the measurement: a 38-turn real conversation renders in 67 ms of
 * transcript spans, which is already inside the frame budget. The threshold sits
 * above that so no conversation on the reference profile changes shape.
 */
export const CODEVALANCHE_TRANSCRIPT_WINDOW_THRESHOLD_TURNS = 60

/** How many of the newest turns a windowed transcript renders to begin with. */
export const CODEVALANCHE_TRANSCRIPT_WINDOW_TURNS = 40

/**
 * Charge extra for multi-line block markup, which mounts tables, highlighted
 * fences or media instead of a single paragraph. Inspect only the newest
 * window and keep enough rows for a viewport even for very large blocks.
 */
export function initialTranscriptTurnBudget(turns: readonly { body: string }[]): number {
  const max = CODEVALANCHE_TRANSCRIPT_WINDOW_TURNS
  let cost = 0
  for (let count = 0; count < max && count < turns.length; count++) {
    const body = turns[turns.length - 1 - count]!.body
    cost += body.length > 2000 || /(?:^|\n) {0,3}(?:`{3}|~{3}|\||!\[)/u.test(body) ? 5 : 1
    if (cost >= max) return Math.max(12, count + 1)
  }
  return max
}

/** How much further back one "show earlier messages" step opens the window. */
export const CODEVALANCHE_TRANSCRIPT_WINDOW_EXTENSION_TURNS = 40

export type CodevalancheTranscriptWindow = {
  /** True only while turns are actually collapsed. */
  windowed: boolean
  /** Index of the first rendered turn within the full, ordered list. */
  renderedFrom: number
  renderedCount: number
  collapsedCount: number
  totalTurns: number
}

function normalizeCount(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value <= 0) return 0
  return Math.floor(value)
}

export function resolveCodevalancheTranscriptWindow(input: {
  totalTurns: number
  /** Turns the reader has asked to see beyond the base window. */
  extendedBy: number
  /** The reader asked for the whole thread: one decision, not a walk. */
  showAll?: boolean
  thresholdTurns?: number
  windowTurns?: number
}): CodevalancheTranscriptWindow {
  const totalTurns = normalizeCount(input.totalTurns)
  const thresholdTurns = input.thresholdTurns ?? CODEVALANCHE_TRANSCRIPT_WINDOW_THRESHOLD_TURNS
  const windowTurns = Math.max(1, input.windowTurns ?? CODEVALANCHE_TRANSCRIPT_WINDOW_TURNS)
  const whole: CodevalancheTranscriptWindow = {
    windowed: false,
    renderedFrom: 0,
    renderedCount: totalTurns,
    collapsedCount: 0,
    totalTurns,
  }
  if (input.showAll === true) return whole
  if (totalTurns <= thresholdTurns) return whole
  const renderedCount = Math.min(totalTurns, windowTurns + normalizeCount(input.extendedBy))
  if (renderedCount >= totalTurns) return whole
  return {
    windowed: true,
    renderedFrom: totalTurns - renderedCount,
    renderedCount,
    collapsedCount: totalTurns - renderedCount,
    totalTurns,
  }
}

/** One "show earlier messages" step. */
export function extendCodevalancheTranscriptWindow(
  extendedBy: number,
  step: number = CODEVALANCHE_TRANSCRIPT_WINDOW_EXTENSION_TURNS,
): number {
  return normalizeCount(extendedBy) + Math.max(1, normalizeCount(step) || 1)
}

/**
 * The extension needed to bring one turn INTO the window.
 *
 * Used by the restored scroll position and by a deep link into an old message:
 * the window opens far enough to include the turn being addressed and no
 * further, so reaching one old turn never costs the whole thread. An index
 * outside the thread — a position saved before entries were pruned, a link to a
 * message that no longer exists — changes nothing.
 */
export function resolveCodevalancheTranscriptWindowExtensionForTurnIndex(input: {
  totalTurns: number
  turnIndex: number
  extendedBy: number
  windowTurns?: number
}): number {
  const totalTurns = normalizeCount(input.totalTurns)
  const extendedBy = normalizeCount(input.extendedBy)
  if (!Number.isFinite(input.turnIndex)) return extendedBy
  const turnIndex = Math.floor(input.turnIndex)
  if (turnIndex < 0 || turnIndex >= totalTurns) return extendedBy
  const windowTurns = Math.max(1, input.windowTurns ?? CODEVALANCHE_TRANSCRIPT_WINDOW_TURNS)
  const needed = totalTurns - turnIndex
  return Math.max(extendedBy, needed - windowTurns)
}

/**
 * The extension that keeps every rendered turn rendered when OLDER turns arrive
 * in front of them (history on demand, 9 Oct 2026).
 *
 * The window counts from the newest end, so turns that arrive at the oldest end
 * normally change nothing on screen. The exception is the threshold: a 50-turn
 * thread is rendered whole, and the page the reader's climb brings makes it a
 * 170-turn thread — which, left alone, the window would cut back to its newest
 * forty, un-rendering the very turns the reader is looking at. So when the
 * thread grew at its OLDEST end (its first turn is now further down the list),
 * the window opens just far enough to keep the turn that was rendered first.
 * Growth at the newest end — a live run — is not a prepend and changes nothing.
 */
export function resolveCodevalancheTranscriptWindowExtensionAfterPrepend(input: {
  previous: { firstTurnId: string | null; firstRenderedTurnId: string | null } | null
  turnIds: readonly (string | null)[]
  extendedBy: number
  windowTurns?: number
}): number {
  const extendedBy = normalizeCount(input.extendedBy)
  const previous = input.previous
  if (!previous?.firstTurnId || !previous.firstRenderedTurnId) return extendedBy
  if (input.turnIds[0] === previous.firstTurnId) return extendedBy
  // Not found, or found first: the list was replaced or shortened, not prepended.
  if (input.turnIds.indexOf(previous.firstTurnId) <= 0) return extendedBy
  const firstRenderedIndex = input.turnIds.indexOf(previous.firstRenderedTurnId)
  if (firstRenderedIndex < 0) return extendedBy
  const windowTurns = Math.max(1, input.windowTurns ?? CODEVALANCHE_TRANSCRIPT_WINDOW_TURNS)
  return Math.max(extendedBy, input.turnIds.length - firstRenderedIndex - windowTurns)
}

/** Splits an ordered turn list into the collapsed head and the rendered tail. */
export function splitCodevalancheTranscriptTurns<Turn>(
  turns: readonly Turn[],
  window: CodevalancheTranscriptWindow,
): { collapsed: Turn[]; rendered: Turn[] } {
  if (!window.windowed) return { collapsed: [], rendered: [...turns] }
  const from = Math.max(0, Math.min(turns.length, window.renderedFrom))
  return { collapsed: turns.slice(0, from), rendered: turns.slice(from) }
}
