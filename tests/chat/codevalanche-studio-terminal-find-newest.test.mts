import assert from "node:assert/strict"
import test from "node:test"
import { findCodevalancheStudioTerminalMatches, stepCodevalancheStudioTerminalMatch } from "../../app/studio/_components/codevalancheStudioTerminalFind.ts"

/** The find row selects the LAST match first ("the most recent match"), so the newest output must be among them. */
test("a word printed more than a thousand times is still found in the newest output, with its real count", () => {
  const rows = Array.from({ length: 5_000 }, (_, index) => ({ text: `[${index}] error: build failed`, wrapped: false }))
  const matches = findCodevalancheStudioTerminalMatches(rows, "Error")
  assert.equal(matches.length, 5_000)
  assert.equal(matches[stepCodevalancheStudioTerminalMatch(matches.length, null, -1)!]!.row, 4_999)
})

test("few matches, wrapped rows and an empty query are read as before", () => {
  const rows = [{ text: "one er", wrapped: false }, { text: "ror two", wrapped: true }, { text: "Error", wrapped: false }]
  assert.deepEqual(findCodevalancheStudioTerminalMatches(rows, "error"), [{ row: 0, col: 4, length: 5 }, { row: 2, col: 0, length: 5 }])
  assert.deepEqual(findCodevalancheStudioTerminalMatches(rows, ""), [])
})

test("the largest scrollback with a one-letter query answers fast enough to type in", () => {
  const rows = Array.from({ length: 50_000 }, () => ({ text: "the quick brown fox jumps over the lazy dog, every single time here".padEnd(120), wrapped: false }))
  const started = performance.now()
  const matches = findCodevalancheStudioTerminalMatches(rows, "e")
  assert.equal(matches.length, 50_000 * 9)
  assert.ok(performance.now() - started < 2_000)
})
