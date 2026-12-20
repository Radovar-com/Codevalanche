import test from "node:test"
import assert from "node:assert/strict"
import * as windowModel from "../../app/studio/_components/transcript/visibleWindow.ts"

test("a rich history starts with a viewport of formatted turns, simple history keeps the full window", () => {
  const ordinary = Array.from({ length: 3200 }, () => ({ body: "A short **answer**" }))
  const rich = ordinary.map((turn, index) => index % 2 ? { body: "Code\n\n~~~ts\nconst n=4\n~~~\n\n| key | value |\n| --- | --- |\n| a | b |" } : turn)
  const open = (turns: typeof ordinary) => windowModel.resolveCodevalancheTranscriptWindow({
    totalTurns: turns.length, extendedBy: 0, windowTurns: windowModel.initialTranscriptTurnBudget?.(turns),
  })
  const window = open(rich)
  assert.ok(window.renderedCount >= 12 && window.renderedCount <= 16, String(window.renderedCount))
  assert.equal(open(ordinary).renderedCount, 40)
  assert.equal(open(rich.slice(-45)).renderedCount, 45)
  const { collapsed, rendered } = windowModel.splitCodevalancheTranscriptTurns(rich, window)
  assert.deepEqual([...collapsed, ...rendered], rich)
  assert.equal(rendered.at(-1), rich.at(-1))
})
