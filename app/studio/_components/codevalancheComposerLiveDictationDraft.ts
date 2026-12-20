/**
 * Where live dictation writes in the draft, and how it survives the user typing.
 *
 * THE REGION. Dictation owns one stretch of the draft, opened at the caret when
 * the microphone starts (owner, 11 Oct 2026: the words land in the composer,
 * at the caret, as they are heard). Each update rewrites that stretch and only
 * that stretch: settled words first, then the provisional ones. Text before and
 * after it is the user's and is never touched.
 *
 * THE USER CAN KEEP TYPING. Between two updates the draft may have changed by
 * hand. The change is located by the common prefix and suffix of the draft as
 * it was written and as it is now:
 *   - entirely before the region (or a plain insertion at its start): the
 *     region moves with it;
 *   - entirely after it: nothing to do;
 *   - inside it: the user edited the dictated words. They are the user's now
 *     (`settled`), and dictation continues in a fresh, empty region right after
 *     the edit. The session drops what it was showing, so the same words are
 *     never written twice.
 *
 * SPACING IS PER SCRIPT. Pieces are joined with one space, except around
 * scripts written without spaces (Chinese, Japanese, Thai, ...) and before
 * closing punctuation; the region also adds the one space that separates it
 * from the user's text on either side, and takes it away again when it empties.
 */

export type CodevalancheLiveDictationDraftState = {
  /** The draft exactly as the last update left it. */
  readonly value: string
  /** The region in `value`: `[start, end)`. */
  readonly start: number
  readonly end: number
}

export type CodevalancheLiveDictationDraftView = {
  readonly committed: readonly string[]
  readonly provisional: readonly string[]
}

export type CodevalancheLiveDictationDraftRender = {
  readonly state: CodevalancheLiveDictationDraftState
  readonly value: string
  /** The provisional words in `value`, for the muted overlay; empty when none. */
  readonly provisionalStart: number
  readonly provisionalEnd: number
  /** Where the caret goes, or `null` to leave it where the user put it. */
  readonly selection: { readonly start: number; readonly end: number } | null
  /** The user edited inside the region; the session must settle what it showed. */
  readonly settled: boolean
}

/** Opens an empty region at the caret, or at the end when there is none. */
export function beginCodevalancheLiveDictationDraft(value: string, caret: number | null): CodevalancheLiveDictationDraftState {
  const at = caret === null || !Number.isInteger(caret) || caret < 0 || caret > value.length ? value.length : caret
  return { value, start: at, end: at }
}

/** Finds the region in `current`, following any edit made since the last update. */
export function locateCodevalancheLiveDictationRegion(
  state: CodevalancheLiveDictationDraftState,
  current: string,
): { readonly start: number; readonly end: number; readonly settled: boolean } {
  const previous = state.value
  if (current === previous) return { start: state.start, end: state.end, settled: false }
  const shorter = Math.min(previous.length, current.length)
  let prefix = 0
  while (prefix < shorter && previous.charCodeAt(prefix) === current.charCodeAt(prefix)) prefix += 1
  let suffix = 0
  while (
    suffix < shorter - prefix
    && previous.charCodeAt(previous.length - 1 - suffix) === current.charCodeAt(current.length - 1 - suffix)
  ) suffix += 1
  const editEndBefore = previous.length - suffix
  const editEndAfter = current.length - suffix
  const delta = current.length - previous.length
  const pureInsertionAtStart = prefix === state.start && editEndBefore === state.start
  if (editEndBefore <= state.start && (prefix < state.start || pureInsertionAtStart)) {
    return { start: state.start + delta, end: state.end + delta, settled: false }
  }
  if (prefix >= state.end) return { start: state.start, end: state.end, settled: false }
  // An edit inside the dictated words: they are the user's now.
  const at = state.end >= editEndBefore ? state.end + delta : editEndAfter
  return { start: at, end: at, settled: true }
}

const UNSPACED = /[\u0E00-\u0EFF\u1000-\u109F\u1780-\u17FF\u3000-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/u
const CLOSING = /^[.,!?;:…)\]}»”’%、。，！？：；）」』]/u

function isTight(left: string, right: string): boolean {
  const last = [...left].at(-1) ?? ""
  const first = [...right][0] ?? ""
  return UNSPACED.test(last) || UNSPACED.test(first) || CLOSING.test(first)
}

/** Joins two pieces of dictated or typed text with the space their scripts want. */
export function joinCodevalancheLiveDictationText(left: string, right: string): string {
  if (!left) return right
  if (!right) return left
  if (/\s$/u.test(left) || /^\s/u.test(right) || isTight(left, right)) return `${left}${right}`
  return `${left} ${right}`
}

function joinPieces(pieces: readonly string[]): string {
  return pieces.reduce<string>((joined, piece) => joinCodevalancheLiveDictationText(joined, piece.trim()), "")
}

/**
 * Rewrites the region with the session's current words.
 *
 * `selection` is the textarea's selection read just before the write (`null`
 * when the draft is not the one on screen). A caret at or inside the region
 * follows the words to their end; a caret after the region shifts with it; one
 * before it stays.
 */
export function renderCodevalancheLiveDictationDraft(
  state: CodevalancheLiveDictationDraftState,
  current: string,
  view: CodevalancheLiveDictationDraftView,
  selection: { readonly start: number; readonly end: number } | null,
): CodevalancheLiveDictationDraftRender {
  const located = locateCodevalancheLiveDictationRegion(state, current)
  if (located.settled) {
    return {
      state: { value: current, start: located.start, end: located.end },
      value: current,
      provisionalStart: located.start,
      provisionalEnd: located.start,
      selection: null,
      settled: true,
    }
  }
  const before = current.slice(0, located.start)
  const after = current.slice(located.end)
  const committedText = joinPieces(view.committed)
  const provisionalText = joinPieces(view.provisional)
  const body = joinCodevalancheLiveDictationText(committedText, provisionalText)
  const lead = before && body && !/\s$/u.test(before) && !isTight(before, body) ? " " : ""
  const trail = after && body && !/^\s/u.test(after) && !isTight(body, after) ? " " : ""
  const region = `${lead}${body}${trail}`
  const value = `${before}${region}${after}`
  const bodyStart = before.length + lead.length
  const bodyEnd = bodyStart + body.length
  const provisionalStart = provisionalText ? bodyEnd - provisionalText.length : bodyEnd
  const nextState = { value, start: before.length, end: before.length + region.length }

  let nextSelection: { start: number; end: number } | null = null
  if (selection) {
    const shift = region.length - (located.end - located.start)
    if (selection.start === selection.end && selection.end >= located.start && selection.end <= located.end) {
      nextSelection = { start: bodyEnd, end: bodyEnd }
    } else if (selection.start >= located.end) {
      nextSelection = { start: selection.start + shift, end: selection.end + shift }
    } else if (selection.end > located.start) {
      // A selection reaching into the region: keep its start, end it with the words.
      nextSelection = { start: selection.start, end: Math.max(selection.start, bodyEnd) }
    }
  }
  return {
    state: nextState,
    value,
    provisionalStart,
    provisionalEnd: bodyEnd,
    selection: nextSelection,
    settled: false,
  }
}

/** ×: the dictated words leave the draft; everything the user typed stays. */
export function discardCodevalancheLiveDictationDraft(state: CodevalancheLiveDictationDraftState, current: string): string {
  const located = locateCodevalancheLiveDictationRegion(state, current)
  if (located.settled) return current
  return `${current.slice(0, located.start)}${current.slice(located.end)}`
}
