/**
 * Structured quotes from an assistant response (V-182).
 *
 * The invariant under test is that a quote reference is self-consistent:
 * slicing the source message with the reference's own range reproduces the
 * reference's own text, truncated or not. A quote whose range and text
 * disagree is a quote that highlights the wrong words in the transcript.
 */
import assert from "node:assert/strict"
import test from "node:test"

import {
  buildStudioComposerQuoteReference,
  formatStudioComposerQuoteChipLabel,
  isStudioComposerQuoteStillAccurate,
  normalizeStudioComposerQuoteText,
  STUDIO_COMPOSER_QUOTE_MAX_CHARS,
  type StudioComposerQuoteSource,
} from "../../app/studio/_components/codevalancheStudioComposerQuoteModel.ts"
import {
  formatStudioComposerReference,
  parseStudioComposerReference,
} from "../../app/studio/_components/codevalancheStudioComposerReferenceModel.ts"

function message(text: string, overrides: Partial<StudioComposerQuoteSource> = {}): StudioComposerQuoteSource {
  return { messageId: "msg_1", role: "assistant", text, ...overrides }
}

const ANSWER = "The router picks the cheapest model that satisfies the request."

test("a selection becomes a typed quote reference, not a raw paste", () => {
  const built = buildStudioComposerQuoteReference(message(ANSWER), { start: 4, end: 16 })
  assert.equal(built.ok, true)
  if (!built.ok) return
  assert.deepEqual(built.reference, {
    kind: "quote",
    messageId: "msg_1",
    range: { start: 4, end: 16 },
    text: "router picks",
    truncated: false,
  })
})

test("range and text always agree - slicing the source with the range reproduces the text", () => {
  const cases: { start: number; end: number }[] = [
    { start: 0, end: 3 },
    { start: 4, end: 16 },
    { start: 10, end: ANSWER.length },
  ]
  for (const selection of cases) {
    const built = buildStudioComposerQuoteReference(message(ANSWER), selection)
    assert.equal(built.ok, true)
    if (!built.ok) continue
    assert.equal(
      ANSWER.slice(built.reference.range.start, built.reference.range.end),
      built.reference.text,
    )
  }
})

test("range and text agree on a CRLF message too - against the NORMALIZED source", () => {
  // The offsets this model records are offsets into the normalized body. A
  // reference whose text was normalized but whose range was not lands one
  // character early per preceding line break, which is the same invariant
  // above failing silently on every Windows-authored message.
  const crlf = "The router picks\r\nthe cheapest model\r\nfor the job."
  const normalized = normalizeStudioComposerQuoteText(crlf)
  for (const selection of [{ start: 0, end: 16 }, { start: 17, end: 35 }, { start: 0, end: normalized.length }]) {
    const built = buildStudioComposerQuoteReference(message(crlf), selection)
    assert.equal(built.ok, true)
    if (!built.ok) continue
    assert.equal(built.reference.text.includes("\r"), false)
    assert.equal(
      normalized.slice(built.reference.range.start, built.reference.range.end),
      built.reference.text,
    )
  }
})

test("a reversed selection is normalized rather than refused", () => {
  const built = buildStudioComposerQuoteReference(message(ANSWER), { start: 16, end: 4 })
  assert.equal(built.ok, true)
  if (!built.ok) return
  assert.equal(built.reference.text, "router picks")
})

test("offsets past the end of the message clamp to the message", () => {
  const built = buildStudioComposerQuoteReference(message("short"), { start: -20, end: 9000 })
  assert.equal(built.ok, true)
  if (!built.ok) return
  assert.deepEqual(built.reference.range, { start: 0, end: 5 })
  assert.equal(built.reference.text, "short")
})

test("an empty selection is refused, not turned into an invisible chip", () => {
  const built = buildStudioComposerQuoteReference(message(ANSWER), { start: 7, end: 7 })
  assert.equal(built.ok, false)
  if (built.ok) return
  assert.equal(built.reason, "empty-selection")
})

test("a whitespace-only selection is refused", () => {
  const built = buildStudioComposerQuoteReference(message("a   b"), { start: 1, end: 4 })
  assert.equal(built.ok, false)
  if (built.ok) return
  assert.equal(built.reason, "blank-selection")
})

test("a message with no id is refused - a quote with no provenance is a paste", () => {
  const built = buildStudioComposerQuoteReference(
    message(ANSWER, { messageId: "   " }),
    { start: 0, end: 5 },
  )
  assert.equal(built.ok, false)
  if (built.ok) return
  assert.equal(built.reason, "missing-message-id")
})

test("a selection longer than the bound is truncated and says so", () => {
  const long = "x".repeat(5000)
  const built = buildStudioComposerQuoteReference(message(long), { start: 0, end: 5000 })
  assert.equal(built.ok, true)
  if (!built.ok) return
  assert.equal(built.reference.truncated, true)
  assert.equal(built.reference.text.length, STUDIO_COMPOSER_QUOTE_MAX_CHARS)
  assert.deepEqual(built.reference.range, { start: 0, end: STUDIO_COMPOSER_QUOTE_MAX_CHARS })
  assert.equal(long.slice(0, STUDIO_COMPOSER_QUOTE_MAX_CHARS), built.reference.text)
})

test("a selection exactly at the bound is not marked truncated", () => {
  const long = "y".repeat(STUDIO_COMPOSER_QUOTE_MAX_CHARS)
  const built = buildStudioComposerQuoteReference(message(long), { start: 0, end: long.length })
  assert.equal(built.ok, true)
  if (!built.ok) return
  assert.equal(built.reference.truncated, false)
})

test("the bound is overridable and an invalid bound is refused", () => {
  const bounded = buildStudioComposerQuoteReference(message(ANSWER), { start: 0, end: 30 }, { maxChars: 5 })
  assert.equal(bounded.ok, true)
  if (bounded.ok) {
    assert.equal(bounded.reference.text, "The r")
    assert.equal(bounded.reference.truncated, true)
  }
  const invalid = buildStudioComposerQuoteReference(message(ANSWER), { start: 0, end: 30 }, { maxChars: 0 })
  assert.equal(invalid.ok, false)
  if (invalid.ok) return
  assert.equal(invalid.reason, "invalid-bound")
})

test("a quote reference round-trips through the unified reference spelling", () => {
  const source = "first line\nsecond line"
  const built = buildStudioComposerQuoteReference(message(source), { start: 0, end: source.length })
  assert.equal(built.ok, true)
  if (!built.ok) return
  const parsed = parseStudioComposerReference(formatStudioComposerReference(built.reference))
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.reference, built.reference)
})

test("the chip label is one line, bounded, and marks a truncated quote", () => {
  const source = "first line\nsecond line"
  const built = buildStudioComposerQuoteReference(message(source), { start: 0, end: source.length })
  assert.equal(built.ok, true)
  if (!built.ok) return
  assert.equal(formatStudioComposerQuoteChipLabel(built.reference), "first line second line")

  const truncated = buildStudioComposerQuoteReference(message(ANSWER), { start: 0, end: 40 }, { maxChars: 6 })
  assert.equal(truncated.ok, true)
  if (!truncated.ok) return
  assert.equal(formatStudioComposerQuoteChipLabel(truncated.reference), "The ro...")
})

test("a quote is accurate against the message it came from", () => {
  const source = message(ANSWER)
  const built = buildStudioComposerQuoteReference(source, { start: 4, end: 16 })
  assert.equal(built.ok, true)
  if (!built.ok) return
  assert.equal(isStudioComposerQuoteStillAccurate(built.reference, source), true)
})

test("a quote is stale once the message is edited under it", () => {
  const built = buildStudioComposerQuoteReference(message(ANSWER), { start: 4, end: 16 })
  assert.equal(built.ok, true)
  if (!built.ok) return
  assert.equal(
    isStudioComposerQuoteStillAccurate(built.reference, message("Something else entirely now.")),
    false,
  )
  assert.equal(
    isStudioComposerQuoteStillAccurate(built.reference, message(ANSWER, { messageId: "msg_2" })),
    false,
  )
  assert.equal(isStudioComposerQuoteStillAccurate(built.reference, message("tiny")), false)
})
