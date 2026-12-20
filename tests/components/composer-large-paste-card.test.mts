/**
 * Collapsed large-paste cards (V-181).
 *
 * The decision itself (inline vs collapsed) already existed as
 * `detectStudioSmartLargePaste`. These tests pin the parts that did not: an
 * explicit threshold, a UTF-8 byte count, and the fact that the card carries a
 * HANDLE rather than the pasted body - if the card ever carried `fullText`,
 * every durable draft would hold the paste twice.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { normalizeStoredComposerDraftAttachment, serializeStoredAttachment } from "../../app/studio/_components/containers/studioComposerDraftAttachmentStorage.ts"
import type { StudioChatPendingAttachment } from "../../app/studio/_state/studioReducer.ts"

import {
  decideStudioComposerPaste,
  formatStudioComposerPasteCardSummary,
  readStudioComposerPastedAttachmentText,
  resolveStudioComposerPasteCardTitle,
  resolveStudioComposerPastedAttachmentInlineText,
  STUDIO_COMPOSER_PASTE_CARD_TITLE_MAX_CHARS,
  STUDIO_COMPOSER_PASTE_COLLAPSE_MIN_CHARS,
  STUDIO_COMPOSER_PASTE_PREVIEW_MAX_CHARS,
  STUDIO_COMPOSER_PASTE_PREVIEW_MAX_LINES,
} from "../../app/studio/_components/codevalancheStudioComposerPasteModel.ts"
import {
  buildStudioLargePasteFileIdentity,
  STUDIO_SMART_LARGE_PASTE_MIN_CHARS,
} from "../../app/studio/_components/smartLargePaste.ts"
import {
  formatStudioComposerReference,
  parseStudioComposerReference,
} from "../../app/studio/_components/codevalancheStudioComposerReferenceModel.ts"

test("a ready large paste keeps its card counts through saved-draft JSON and reload", () => {
  const attachment: StudioChatPendingAttachment = {
    localId: "paste-local", id: "paste-file", batchId: "paste-batch", fileName: "pasted.txt",
    mimeType: "text/plain", sizeBytes: 18000, kind: "document", previewUrl: null,
    previewText: "preview", status: "ready", error: null,
    largePaste: { charCount: 15000, lineCount: 300, byteCount: 18000 },
  }
  const stored = JSON.parse(JSON.stringify(serializeStoredAttachment(attachment)))
  const restored = normalizeStoredComposerDraftAttachment(stored, "workspace")
  assert.ok(restored)
  assert.equal(restored.status, "ready")
  assert.equal(restored.id, "paste-file")
  assert.deepEqual(restored.largePaste, { charCount: 15000, lineCount: 300, byteCount: 18000 })
})

test("malformed persisted large-paste counts do not become a restored paste card", () => {
  for (const counts of [{ charCount: -1, lineCount: 1, byteCount: 1 },
    { charCount: 10, lineCount: "1", byteCount: 10 }, { charCount: 10, lineCount: 1 }]) {
    const restored = normalizeStoredComposerDraftAttachment({
      localId: "local", id: "file", batchId: "batch", fileName: "paste.txt", mimeType: "text/plain", largePaste: counts,
    }, "workspace")
    assert.ok(restored)
    assert.equal(restored.largePaste, undefined)
  }
})

test("the threshold is the shipped one, not a second drifting constant", () => {
  assert.equal(STUDIO_COMPOSER_PASTE_COLLAPSE_MIN_CHARS, STUDIO_SMART_LARGE_PASTE_MIN_CHARS)
})

test("a small paste stays inline and is returned byte-for-byte", () => {
  const decision = decideStudioComposerPaste({ text: "just a line\r\n", handle: "paste_1" })
  assert.equal(decision.kind, "inline")
  if (decision.kind !== "inline") return
  assert.equal(decision.text, "just a line\r\n")
})

test("a paste at the threshold collapses; one character below it does not", () => {
  const atThreshold = decideStudioComposerPaste({
    text: "x".repeat(STUDIO_COMPOSER_PASTE_COLLAPSE_MIN_CHARS),
    handle: "paste_1",
  })
  assert.equal(atThreshold.kind, "collapsed-card")

  const belowThreshold = decideStudioComposerPaste({
    text: "x".repeat(STUDIO_COMPOSER_PASTE_COLLAPSE_MIN_CHARS - 1),
    handle: "paste_1",
  })
  assert.equal(belowThreshold.kind, "inline")
})

test("the threshold is overridable per call", () => {
  const decision = decideStudioComposerPaste({ text: "abcdef", handle: "paste_1", thresholdChars: 4 })
  assert.equal(decision.kind, "collapsed-card")
  assert.equal(
    decideStudioComposerPaste({ text: "abc", handle: "paste_1", thresholdChars: 4 }).kind,
    "inline",
  )
})

test("a nonsense threshold falls back to the shipped one instead of collapsing everything", () => {
  assert.equal(
    decideStudioComposerPaste({ text: "abc", handle: "p", thresholdChars: Number.NaN }).kind,
    "inline",
  )
  assert.equal(
    decideStudioComposerPaste({ text: "abc", handle: "p", thresholdChars: -100 }).kind,
    "collapsed-card",
    "a negative threshold clamps to 0, which collapses - the caller asked for that explicitly",
  )
})

test("the card carries counts and a handle, never the pasted body", () => {
  const body = ["alpha", "beta", "gamma"].join("\n").padEnd(6000, "!")
  const decision = decideStudioComposerPaste({ text: body, handle: "paste_42", fileName: "log.txt" })
  assert.equal(decision.kind, "collapsed-card")
  if (decision.kind !== "collapsed-card") return

  assert.equal(decision.card.handle, "paste_42")
  assert.equal(decision.card.charCount, body.trim().length)
  assert.equal(decision.card.lineCount, 3)
  assert.equal(decision.card.byteCount, Buffer.byteLength(body.trim(), "utf8"))
  assert.equal(decision.fullText, body.trim())
  assert.equal(
    Object.prototype.hasOwnProperty.call(decision.card, "fullText"),
    false,
    "the card must not hold the pasted body - state would carry it twice",
  )
})

test("byte count is UTF-8, not character count", () => {
  const body = "e".repeat(10) + "é".repeat(6000)
  const decision = decideStudioComposerPaste({ text: body, handle: "p" })
  assert.equal(decision.kind, "collapsed-card")
  if (decision.kind !== "collapsed-card") return
  assert.equal(decision.card.byteCount, Buffer.byteLength(body, "utf8"))
  assert.notEqual(decision.card.byteCount, decision.card.charCount)
})

test("CRLF is normalized before counting, so line counts match what the editor shows", () => {
  const body = Array.from({ length: 400 }, (_, index) => `line ${index} ${"-".repeat(20)}`).join("\r\n")
  const decision = decideStudioComposerPaste({ text: body, handle: "p" })
  assert.equal(decision.kind, "collapsed-card")
  if (decision.kind !== "collapsed-card") return
  assert.equal(decision.card.lineCount, 400)
  assert.equal(decision.fullText, body)
})

test("the preview is bounded by lines and by characters, and says when it was cut", () => {
  const body = Array.from({ length: 500 }, (_, index) => `line ${index} ${"-".repeat(20)}`).join("\n")
  const decision = decideStudioComposerPaste({ text: body, handle: "p" })
  assert.equal(decision.kind, "collapsed-card")
  if (decision.kind !== "collapsed-card") return
  assert.equal(decision.card.preview.split("\n").length, STUDIO_COMPOSER_PASTE_PREVIEW_MAX_LINES)
  assert.equal(decision.card.preview.length <= STUDIO_COMPOSER_PASTE_PREVIEW_MAX_CHARS, true)
  assert.equal(decision.card.previewTruncated, true)
})

test("a long single-line paste is cut at the character bound", () => {
  const decision = decideStudioComposerPaste({ text: "z".repeat(9000), handle: "p" })
  assert.equal(decision.kind, "collapsed-card")
  if (decision.kind !== "collapsed-card") return
  assert.equal(decision.card.preview.length, STUDIO_COMPOSER_PASTE_PREVIEW_MAX_CHARS)
  assert.equal(decision.card.previewTruncated, true)
})

test("the card becomes a referenced attachment on the unified reference model", () => {
  const decision = decideStudioComposerPaste({
    text: "q".repeat(6000),
    handle: "paste_9",
    fileName: "pasted stack trace.txt",
  })
  assert.equal(decision.kind, "collapsed-card")
  if (decision.kind !== "collapsed-card") return
  assert.deepEqual(decision.card.reference, {
    kind: "attachment",
    attachmentId: "paste_9",
    fileName: "pasted stack trace.txt",
  })
  const parsed = parseStudioComposerReference(formatStudioComposerReference(decision.card.reference))
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.reference, decision.card.reference)
})

test("the card summary names all three counts", () => {
  const decision = decideStudioComposerPaste({ text: "w".repeat(6000), handle: "p" })
  assert.equal(decision.kind, "collapsed-card")
  if (decision.kind !== "collapsed-card") return
  const summary = formatStudioComposerPasteCardSummary(decision.card)
  assert.match(summary, /6,000 chars/)
  assert.match(summary, /1 line\b/)
  assert.match(summary, /KB|B\b/)
})

test("the decision is pure - the same input twice gives the same card", () => {
  const input = { text: "r".repeat(6000), handle: "p", fileName: "a.txt" }
  assert.deepEqual(decideStudioComposerPaste(input), decideStudioComposerPaste(input))
})

/**
 * DROP AND PASTE ARE THE SAME DECISION (V-176 gap 2).
 *
 * The composer routes both through one ingest function, so the model must have
 * nothing paste-specific in it: a dropped 5000-line log has to produce the
 * byte-identical card a pasted one does, including the file identity.
 */
test("drop and paste retain their original bytes with equivalent line presentation", () => {
  const log = Array.from({ length: 5000 }, (_, index) => `2026-08-07T09:00:00Z line ${index}`).join("\n")
  const at = new Date("2026-08-07T09:00:00.000Z")

  const pastedIdentity = buildStudioLargePasteFileIdentity(log, at)
  const droppedIdentity = buildStudioLargePasteFileIdentity(log.replace(/\n/g, "\r\n"), at)
  assert.deepEqual(droppedIdentity, pastedIdentity, "CRLF from a drop must not change the file identity")

  const pasted = decideStudioComposerPaste({ text: log, handle: "h", fileName: pastedIdentity.fileName })
  const dropped = decideStudioComposerPaste({
    text: log.replace(/\n/g, "\r\n"),
    handle: "h",
    fileName: droppedIdentity.fileName,
  })
  assert.equal(pasted.kind, "collapsed-card")
  if (dropped.kind !== "collapsed-card" || pasted.kind !== "collapsed-card") return
  assert.equal(pasted.fullText, log)
  assert.equal(dropped.fullText, log.replace(/\n/g, "\r\n"))
  assert.equal(dropped.card.preview, pasted.card.preview)
  assert.deepEqual(dropped.card.reference, pasted.card.reference)
  assert.equal(dropped.card.charCount, dropped.fullText.length)
  assert.equal(dropped.card.byteCount, Buffer.byteLength(dropped.fullText, "utf8"))
  assert.equal(dropped.card.lineCount, 5000)
})

// ------------------------------------------- the card and "Show in text field" (owner, 17 Oct 2026)

test("the card title is the paste's first words, else the file name", () => {
  assert.equal(resolveStudioComposerPasteCardTitle({ fileName: "pasted-context-1.md", previewText: "\n\n  Fix   the\tbuild\nthen ship" }), "Fix the build then ship")
  assert.equal(resolveStudioComposerPasteCardTitle({ fileName: "pasted-context-1.md", previewText: "   \n" }), "pasted-context-1.md")
  assert.equal(resolveStudioComposerPasteCardTitle({ fileName: "pasted-context-1.md" }), "pasted-context-1.md")
  const long = resolveStudioComposerPasteCardTitle({ fileName: "f", previewText: "word ".repeat(200) })
  assert.ok(long.length <= STUDIO_COMPOSER_PASTE_CARD_TITLE_MAX_CHARS)
})

test("Show in text field returns the paste EXACTLY: indentation, CRLF and trailing blank lines included", async () => {
  const pasted = "    indented first line\r\n" + "x".repeat(STUDIO_COMPOSER_PASTE_COLLAPSE_MIN_CHARS) + "\r\n\r\n  "
  const decision = decideStudioComposerPaste({ text: pasted, handle: "p" })
  assert.equal(decision.kind, "collapsed-card")
  if (decision.kind !== "collapsed-card") return
  const counts = { charCount: decision.card.charCount, lineCount: decision.card.lineCount, byteCount: decision.card.byteCount }
  // The chip's preview text is the stored file's text; when it holds all of it no request is made.
  const attachment = { id: "cwaa_1", previewText: pasted, largePaste: counts }
  assert.equal(resolveStudioComposerPastedAttachmentInlineText(attachment), pasted)
  let requests = 0
  const noFetch = (async () => { requests += 1; throw new Error("no request expected") }) as unknown as typeof fetch
  assert.equal(await readStudioComposerPastedAttachmentText({ attachment, workspaceId: "ws", fetchImpl: noFetch }), pasted)
  assert.equal(requests, 0)
})

test("a paste longer than the preview is read from its stored file, and only when the file is the whole paste", async () => {
  const pasted = "ș".repeat(20_000) + "\n"
  const counts = { charCount: pasted.length, lineCount: 2, byteCount: 40_001 }
  const attachment = { id: "cwaa_9", previewText: pasted.slice(0, 12_000), largePaste: counts }
  assert.equal(resolveStudioComposerPastedAttachmentInlineText(attachment), null, "a cut preview is never passed off as the paste")
  const urls: string[] = []
  const stored = (async (url: string) => { urls.push(url); return new Response(pasted, { status: 200 }) }) as unknown as typeof fetch
  assert.equal(await readStudioComposerPastedAttachmentText({ attachment, workspaceId: "ws 1", fetchImpl: stored }), pasted)
  assert.deepEqual(urls, ["/api/codevalanche/workspaces/ws%201/chat-attachments?attachmentId=cwaa_9"])
  const truncated = (async () => new Response(pasted.slice(0, 100), { status: 200 })) as unknown as typeof fetch
  assert.equal(await readStudioComposerPastedAttachmentText({ attachment, workspaceId: "ws", fetchImpl: truncated }), null)
  const failing = (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch
  assert.equal(await readStudioComposerPastedAttachmentText({ attachment, workspaceId: "ws", fetchImpl: failing }), null)
  // Still uploading: no server id and no complete preview, so nothing to read yet.
  assert.equal(await readStudioComposerPastedAttachmentText({ attachment: { ...attachment, id: null }, workspaceId: "ws", fetchImpl: stored }), null)
})
