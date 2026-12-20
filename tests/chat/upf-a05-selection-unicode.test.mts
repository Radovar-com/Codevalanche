import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheDesktopPtyChatSelection as selection } from "../../lib/desktop/chat/codevalancheDesktopPtyChatSelection.ts"

test("E-12: truncating valid terminal text never sends half an astral character to chat", () => {
  const value = selection({ sessionId: "synthetic-pty", title: "Terminal", selectedText: "x".repeat(1999) + "😀" })!
  assert.equal(value.text.isWellFormed(), true)
  assert.equal(value.prompt.isWellFormed(), true)
  assert.equal(value.text, "x".repeat(1999))
  assert.equal(value.truncated, true)
  assert.match(value.prompt, /Selection truncated/)
})

test("E-12 controls: exact boundary preserves the astral character and ASCII keeps its limit", () => {
  const astral = selection({ sessionId: "synthetic-pty", title: "Terminal", selectedText: "x".repeat(1998) + "😀" })!
  assert.equal(astral.text, "x".repeat(1998) + "😀")
  assert.equal(astral.truncated, false)
  const ascii = selection({ sessionId: "synthetic-pty", title: "Terminal", selectedText: "x".repeat(2001) })!
  assert.equal(ascii.text, "x".repeat(2000))
  assert.equal(ascii.truncated, true)
})

test("E-12 controls: redaction still precedes the limit and blank identity cannot create a selection", () => {
  const value = selection({ sessionId: "synthetic-pty", title: "Terminal", selectedText: "API_KEY=synthetic-only\n" + "x".repeat(2001) })!
  assert.match(value.text, /^API_KEY=<redacted>/)
  assert.equal(value.prompt.includes("synthetic-only"), false)
  assert.equal(selection({ sessionId: "", title: "Terminal", selectedText: "visible" }), null)
})
