import { codevalancheSafeUtf16End } from "../../../lib/codevalanche/text/codevalancheTextBoundary.ts"
/**
 * Selecting text in an assistant message produces a typed quote reference, not
 * a raw paste.
 *
 * A raw paste loses the provenance (which message, which characters) and the
 * bound (a user can select a 40k-character answer and blow the next turn's
 * context). This model turns (message, selection) into a
 * `StudioComposerQuoteReference` the composer can hold as a chip and the
 * reference projection can render verbatim.
 *
 * INVARIANT, asserted by the tests: for every reference this builder returns,
 * `normalizeStudioComposerQuoteText(message.text).slice(reference.range.start, reference.range.end) === reference.text`.
 * The range is narrowed together with the text, so a truncated quote still
 * addresses exactly the characters it carries. `truncated` records that the
 * user's selection reached further than the bound.
 *
 * The normalizer in that sentence is load-bearing, not decoration: every offset
 * this model reads or writes is an offset into the NORMALIZED body. See
 * `normalizeStudioComposerQuoteText` for the defect that ordering prevents.
 */

import type { StudioComposerQuoteReference } from "./codevalancheStudioComposerReferenceModel.ts"
import { STUDIO_COMPOSER_REFERENCE_TRUNCATION_MARKER } from "./codevalancheStudioComposerReferenceModel.ts"

export const STUDIO_COMPOSER_QUOTE_MAX_CHARS = 2000

/**
 * A Windows-authored assistant message arrives with CRLF line endings, and a
 * quote taken from it used to carry them onward.
 *
 * THE DEFECTS THIS PREVENTS. The carried `\r` is a real character: it counts
 * against the 2000-char bound the user never spent it on, it reaches the
 * provider as a stray blank line, and — the one that corrupts rather than
 * annoys — it makes the SAME selection measure two different lengths depending
 * on which side of the wire counted it, so a range recorded on one side stops
 * addressing the text on the other.
 *
 * The normalization happens at INGESTION, deliberately, and every reader in
 * this file normalizes before it measures. Normalizing the extracted text while
 * leaving the range against the raw body is the tempting half-fix and it is
 * strictly worse than doing nothing: the range would then be short by one
 * character per preceding line break, so `slice(range) === text` — the whole
 * point of a quote reference — would quietly stop holding.
 *
 * A lone `\r` is normalized too. It is the same stray-blank-line defect with a
 * rarer cause, and leaving it in would mean this function has to be called
 * twice to be trusted.
 */
export function normalizeStudioComposerQuoteText(value: string): string {
  if (typeof value !== "string") return ""
  return value.replace(/\r\n?/g, "\n")
}

export type StudioComposerQuoteSource = {
  messageId: string
  role: "assistant" | "user"
  text: string
}

export type StudioComposerTextSelection = {
  start: number
  end: number
}

type StudioComposerQuoteRefusalReason =
  | "missing-message-id"
  | "empty-selection"
  | "blank-selection"
  | "invalid-bound"

export type StudioComposerQuoteBuild =
  | { ok: true; reference: StudioComposerQuoteReference }
  | { ok: false; reason: StudioComposerQuoteRefusalReason }

/**
 * Pure: (message, selection) -> quote reference.
 *
 * Selection handling is deliberately forgiving about *shape* (reversed
 * selections and out-of-bounds offsets are normalized, because that is what
 * DOM selection APIs hand you) and deliberately strict about *substance* (an
 * empty or whitespace-only selection is refused, never turned into an empty
 * chip the user cannot see).
 *
 * `selection` is measured against the NORMALIZED body.
 * `resolveStudioComposerQuoteSelectionOffsets` is the sanctioned way to obtain
 * one, because it normalizes on the same rule; offsets measured against a raw
 * CRLF body and handed here directly land one character early per preceding
 * line break.
 */
export function buildStudioComposerQuoteReference(
  message: StudioComposerQuoteSource,
  selection: StudioComposerTextSelection,
  options: { maxChars?: number } = {},
): StudioComposerQuoteBuild {
  const messageId = message.messageId.trim()
  if (messageId.length === 0) return { ok: false, reason: "missing-message-id" }

  const maxChars = options.maxChars ?? STUDIO_COMPOSER_QUOTE_MAX_CHARS
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
    return { ok: false, reason: "invalid-bound" }
  }

  const source = normalizeStudioComposerQuoteText(message.text)
  const normalized = normalizeSelection(selection, source.length)
  if (normalized.end <= normalized.start) return { ok: false, reason: "empty-selection" }

  const selected = source.slice(normalized.start, normalized.end)
  if (selected.trim().length === 0) return { ok: false, reason: "blank-selection" }

  const truncated = selected.length > maxChars
  const end = codevalancheSafeUtf16End(source, truncated ? normalized.start + maxChars : normalized.end)
  const text = source.slice(normalized.start, end)

  return {
    ok: true,
    reference: {
      kind: "quote",
      messageId,
      range: { start: normalized.start, end },
      text,
      truncated,
    },
  }
}

/**
 * What the chip shows. Single line, whitespace collapsed, bounded, and it
 * carries the truncation marker so a cut quote never looks complete.
 */
export function formatStudioComposerQuoteChipLabel(
  reference: StudioComposerQuoteReference,
  maxChars = 48,
): string {
  const collapsed = reference.text.replace(/\s+/g, " ").trim()
  if (collapsed.length <= maxChars) {
    return reference.truncated
      ? `${collapsed}${STUDIO_COMPOSER_REFERENCE_TRUNCATION_MARKER}`
      : collapsed
  }
  const room = Math.max(0, maxChars - STUDIO_COMPOSER_REFERENCE_TRUNCATION_MARKER.length)
  return `${collapsed.slice(0, room).trimEnd()}${STUDIO_COMPOSER_REFERENCE_TRUNCATION_MARKER}`
}

/**
 * Re-reading a quote against its message. Returns false when the message has
 * changed under the reference (edited, re-streamed, or a different message
 * entirely) so the composer can drop the chip loudly instead of quoting text
 * that is no longer there.
 *
 * It re-reads through the SAME normalizer the builder wrote through. Comparing
 * a normalized quote against a raw CRLF body would report every quote taken
 * from a Windows-authored message as stale the instant it was taken.
 */
export function isStudioComposerQuoteStillAccurate(
  reference: StudioComposerQuoteReference,
  message: StudioComposerQuoteSource,
): boolean {
  if (message.messageId.trim() !== reference.messageId) return false
  const source = normalizeStudioComposerQuoteText(message.text)
  if (reference.range.end > source.length) return false
  return source.slice(reference.range.start, reference.range.end) === reference.text
}

/**
 * DOM selections come back as text, not as offsets into the message body the
 * transcript was rendered from (markdown syntax sits between the two). This
 * locates the selected text inside the source body so the quote reference can
 * address real characters.
 *
 * FAIL-CLOSED: text that does not occur verbatim in the body, or occurs more
 * than once with no hint to disambiguate, returns null. A guessed offset is a
 * quote that re-validates against the wrong characters later.
 *
 * BOTH sides are normalized before the search, and the offsets returned are
 * offsets into the normalized body — the units `buildStudioComposerQuoteReference`
 * measures in. Normalizing only one side is worse than normalizing neither: a
 * CRLF body and an LF selection simply fail to match, so a multi-line selection
 * on Windows would silently produce no quote at all.
 */
export function resolveStudioComposerQuoteSelectionOffsets(
  rawBody: string,
  rawSelectedText: string,
  options: { hintIndex?: number } = {},
): StudioComposerTextSelection | null {
  if (typeof rawBody !== "string" || typeof rawSelectedText !== "string") return null
  const body = normalizeStudioComposerQuoteText(rawBody)
  const selectedText = normalizeStudioComposerQuoteText(rawSelectedText)
  if (selectedText.length === 0 || selectedText.trim().length === 0) return null
  const first = body.indexOf(selectedText)
  if (first === -1) return null
  const second = body.indexOf(selectedText, first + 1)
  if (second === -1) return { start: first, end: first + selectedText.length }

  const hint = options.hintIndex
  if (hint === undefined || !Number.isFinite(hint)) return null
  let best: number | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  let index = first
  while (index !== -1) {
    const distance = Math.abs(index - hint)
    if (distance < bestDistance) {
      bestDistance = distance
      best = index
    }
    index = body.indexOf(selectedText, index + 1)
  }
  if (best === null) return null
  return { start: best, end: best + selectedText.length }
}

/**
 * Re-reads every quote chip against the messages currently in the transcript.
 * A message that re-streamed, was edited, or vanished invalidates its quotes,
 * and the caller gets them back separately so it can say so instead of sending
 * a quote that no longer matches its source.
 */
export function revalidateStudioComposerQuoteReferences<
  T extends { kind: string },
>(
  references: readonly T[],
  messages: readonly StudioComposerQuoteSource[],
): { kept: T[]; stale: T[] } {
  const byId = new Map<string, StudioComposerQuoteSource>()
  for (const message of messages) byId.set(message.messageId.trim(), message)
  const kept: T[] = []
  const stale: T[] = []
  for (const reference of references) {
    if (reference.kind !== "quote") {
      kept.push(reference)
      continue
    }
    const quote = reference as unknown as StudioComposerQuoteReference
    const message = byId.get(quote.messageId)
    // A message that is not in the window at all is not evidence of a change:
    // only a message we CAN read and that disagrees invalidates its quote.
    if (!message) {
      kept.push(reference)
      continue
    }
    if (isStudioComposerQuoteStillAccurate(quote, message)) kept.push(reference)
    else stale.push(reference)
  }
  return { kept, stale }
}

// ------------------------------------------- reversible prompt block framing

/**
 * A quote in the prompt is a framed block, and the frame is REVERSIBLE.
 *
 * THE DEFECT THIS FORMAT PREVENTS. A block that is terminated by a sentinel
 * alone is not reversible, and the counter-example is not exotic: the moment
 * the quoted text itself contains the terminator — an assistant explaining this
 * format, a user quoting a previous prompt, a code sample — a sentinel-SCANNING
 * reader stops at the first hit. It hands back a truncated quote and spills the
 * remainder of the text into the prompt body as if the user had typed it. The
 * text is not lost loudly; it is misfiled silently, which is worse.
 *
 * So the header carries the payload LENGTH and the reader takes exactly that
 * many UTF-16 code units without looking at what is inside them. The closing
 * sentinel is then only a consistency check at a position already computed from
 * the count, never a search target. `chars` is in the same units as
 * `String.prototype.slice`, which is what makes astral characters survive too.
 *
 * The identity is percent-encoded, so the header is exactly one line and can
 * carry no `]]`, no space and no newline of its own.
 */
export const STUDIO_COMPOSER_QUOTE_BLOCK_OPEN = "[[quote "
export const STUDIO_COMPOSER_QUOTE_BLOCK_CLOSE = "[[/quote]]"
const STUDIO_COMPOSER_QUOTE_BLOCK_SEPARATOR = "\n\n"
const STUDIO_COMPOSER_QUOTE_BLOCK_HEADER =
  /^\[\[quote message=([^\s\]]*) range=(\d+)-(\d+) chars=(\d+) truncated=([01])\]\]$/

type StudioComposerQuoteBlockRefusalReason =
  | "missing-message-id"
  | "empty-text"
  | "unnormalized-text"
  | "inconsistent-range"

type StudioComposerQuoteBlockFormat =
  | { ok: true; block: string }
  | { ok: false; reason: StudioComposerQuoteBlockRefusalReason }

type StudioComposerQuoteAppend =
  | { ok: true; prompt: string }
  | { ok: false; reason: StudioComposerQuoteBlockRefusalReason }

type StudioComposerQuoteExtraction = {
  body: string
  quotes: StudioComposerQuoteReference[]
}

/**
 * The single writer of the frame. It refuses rather than emitting a block it
 * could not read back: an empty text has no closing position to check, and a
 * range whose span disagrees with the text length is a reference that already
 * lost its own invariant somewhere upstream — writing it into a prompt would
 * launder the corruption into something that parses.
 *
 * `\r` is refused rather than normalized here on purpose. Normalizing at this
 * door would silently change a range that was recorded against unnormalized
 * text; ingestion is the only place where text and offsets can be normalized
 * together.
 */
export function formatStudioComposerQuoteBlock(
  reference: StudioComposerQuoteReference,
): StudioComposerQuoteBlockFormat {
  const messageId = typeof reference.messageId === "string" ? reference.messageId.trim() : ""
  if (messageId.length === 0) return { ok: false, reason: "missing-message-id" }

  const text = typeof reference.text === "string" ? reference.text : ""
  if (text.length === 0) return { ok: false, reason: "empty-text" }
  if (text.includes("\r")) return { ok: false, reason: "unnormalized-text" }

  const start = reference.range?.start
  const end = reference.range?.end
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
    return { ok: false, reason: "inconsistent-range" }
  }
  if (start < 0 || end - start !== text.length) return { ok: false, reason: "inconsistent-range" }

  const header = `${STUDIO_COMPOSER_QUOTE_BLOCK_OPEN}message=${encodeURIComponent(messageId)}`
    + ` range=${start}-${end} chars=${text.length} truncated=${reference.truncated ? 1 : 0}]]`
  return { ok: true, block: `${header}\n${text}\n${STUDIO_COMPOSER_QUOTE_BLOCK_CLOSE}` }
}

/**
 * `append` half of the round trip. The separator is part of the frame's
 * grammar, not cosmetics — `extract` removes exactly the separator `append`
 * inserted, which is what lets the user's own trailing newlines survive the
 * trip untouched.
 */
export function appendStudioComposerQuoteToPrompt(
  prompt: string,
  reference: StudioComposerQuoteReference,
): StudioComposerQuoteAppend {
  const formatted = formatStudioComposerQuoteBlock(reference)
  if (!formatted.ok) return { ok: false, reason: formatted.reason }
  const head = typeof prompt === "string" ? prompt : ""
  if (head.length === 0) return { ok: true, prompt: formatted.block }
  return { ok: true, prompt: `${head}${STUDIO_COMPOSER_QUOTE_BLOCK_SEPARATOR}${formatted.block}` }
}

/**
 * `extract` half. Left-to-right, and each frame's payload is consumed by count,
 * so a frame nested inside a quote's own text is never rescanned as a frame of
 * its own.
 *
 * LOSS-FREE BY CONSTRUCTION: every character of `prompt` ends up either in
 * `body` or inside a returned quote. An opener that does not frame a readable
 * block stays verbatim in `body` — the composer shows the user what they typed
 * instead of deleting a line that merely looked like syntax.
 */
export function extractStudioComposerQuotesFromPrompt(
  prompt: string,
): StudioComposerQuoteExtraction {
  const source = typeof prompt === "string" ? prompt : ""
  const quotes: StudioComposerQuoteReference[] = []
  const bodyParts: string[] = []
  let cursor = 0
  let search = 0

  while (search < source.length) {
    const open = source.indexOf(STUDIO_COMPOSER_QUOTE_BLOCK_OPEN, search)
    if (open === -1) break
    // A block owns whole lines. An opener mid-line is prose, and consuming it
    // would eat the sentence it sits in.
    const framed = open === 0 || source[open - 1] === "\n"
    const frame = framed ? readStudioComposerQuoteBlock(source, open) : null
    if (!frame) {
      search = open + STUDIO_COMPOSER_QUOTE_BLOCK_OPEN.length
      continue
    }
    const separatorStart = open - STUDIO_COMPOSER_QUOTE_BLOCK_SEPARATOR.length
    const hasSeparator = separatorStart >= cursor
      && source.slice(separatorStart, open) === STUDIO_COMPOSER_QUOTE_BLOCK_SEPARATOR
    bodyParts.push(source.slice(cursor, hasSeparator ? separatorStart : open))
    quotes.push(frame.reference)
    cursor = frame.end
    search = frame.end
  }

  bodyParts.push(source.slice(cursor))
  return { body: bodyParts.join(""), quotes }
}

function readStudioComposerQuoteBlock(
  source: string,
  open: number,
): { reference: StudioComposerQuoteReference; end: number } | null {
  const headerEnd = source.indexOf("\n", open)
  if (headerEnd === -1) return null
  const match = STUDIO_COMPOSER_QUOTE_BLOCK_HEADER.exec(source.slice(open, headerEnd))
  if (!match) return null

  const messageId = decodeQuoteBlockComponent(match[1])
  if (messageId === null || messageId.length === 0) return null

  const start = Number(match[2])
  const end = Number(match[3])
  const chars = Number(match[4])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(chars)) {
    return null
  }
  if (chars < 1 || end - start !== chars) return null

  const textStart = headerEnd + 1
  const textEnd = textStart + chars
  const closeEnd = textEnd + 1 + STUDIO_COMPOSER_QUOTE_BLOCK_CLOSE.length
  if (closeEnd > source.length) return null
  // The count is the authority. The sentinel is checked only WHERE the count
  // says it has to be, because SEARCHING for the sentinel is exactly what makes
  // a quote that contains the sentinel unreadable.
  if (source.slice(textEnd, closeEnd) !== `\n${STUDIO_COMPOSER_QUOTE_BLOCK_CLOSE}`) return null
  // A closer with prose glued to its tail did not close anything.
  if (closeEnd < source.length && source[closeEnd] !== "\n") return null

  return {
    reference: {
      kind: "quote",
      messageId,
      range: { start, end },
      text: source.slice(textStart, textEnd),
      truncated: match[5] === "1",
    },
    end: closeEnd,
  }
}

function decodeQuoteBlockComponent(spelling: string): string | null {
  try {
    return decodeURIComponent(spelling)
  } catch {
    return null
  }
}

function normalizeSelection(
  selection: StudioComposerTextSelection,
  length: number,
): { start: number; end: number } {
  const rawStart = toOffset(selection.start)
  const rawEnd = toOffset(selection.end)
  const low = Math.min(rawStart, rawEnd)
  const high = Math.max(rawStart, rawEnd)
  return {
    start: clamp(low, 0, length),
    end: clamp(high, 0, length),
  }
}

function toOffset(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.trunc(value)
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value))
}

/**
 * Audit UI-01 (26 Sep 2026): A QUOTE AS TEXT IN THE DRAFT.
 *
 * No harness declares delivery of a composer reference
 * (`harnessDeclaresNativeComposerReferenceDelivery`), so a quote chip disabled
 * Send and "Quote selection" could never lead anywhere. Until one does, the
 * quote is written into the draft as a Markdown blockquote, which every harness
 * reads as part of the message: appended to what is typed, a blank line after.
 */
export function appendStudioComposerQuoteAsText(
  draft: string,
  quote: Pick<StudioComposerQuoteReference, "text" | "truncated">,
): string {
  const lines = quote.text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n")
  const quoted = lines.map((line) => (line.length > 0 ? `> ${line}` : ">")).join("\n")
    + (quote.truncated ? "\n> …" : "")
  const separator = draft.length === 0 || draft.endsWith("\n\n") ? "" : draft.endsWith("\n") ? "\n" : "\n\n"
  return `${draft}${separator}${quoted}\n\n`
}
