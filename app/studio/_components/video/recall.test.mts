import assert from "node:assert/strict"
import test from "node:test"
import { init, redo, restoreHistory, serializeHistory, undo, type MixHistory } from "../../../../lib/desktop/video/model.ts"
import { maxSteps } from "../../../../lib/desktop/video/timeline.ts"
import { agentReview } from "./agentReview.ts"
import { parseArrangement, perform } from "./arrangement.ts"
import { direction } from "./direction.ts"
import { layers, makeLayer, pack, place, reviewSteps, unpack } from "./layerState.ts"
import { recall } from "./recall.ts"

function saveAndOpen(h: MixHistory) {
  const reopened = restoreHistory(serializeHistory(h), h.sourceDurationMs)
  unpack(reopened, pack(h))
  return reopened
}

function example() {
  const title = { ...makeLayer(10000, 0, "Manual"), follow: true }
  const first = place(init(10000, "youtube"), [title], "Title")
  const story = { notes: [{ id: "s0", text: "On the bridge", links: [] }], rate: 3 }
  direction.set(first.present, story)
  const request = JSON.stringify({ edits: [{ type: "adjust", track: "V2", x: 42, reason: "Move" }] })
  const applied = perform(first, parseArrangement(request, first, false))
  const renamed = place(applied, layers(applied.present).map(a => ({ ...a, text: "My new title" })), "Rename")
  return { story, applied, renamed }
}

test("recalling an agent snapshot preserves direction and layers without duplicating a decision", () => {
  const { story, applied, renamed } = example()
  const restored = saveAndOpen(recall(renamed, 2, "Recall"))
  assert.equal(reviewSteps.get(restored.present), undefined)
  assert.equal(reviewSteps.get(restored.past[2])?.kind, "apply")
  assert.equal(agentReview(restored)?.label, applied.pastLabels.at(-1))
  assert.deepEqual(direction.get(restored.present), story)
  assert.equal(layers(restored.present)[0].follow, true)
  assert.equal(layers(restored.present)[0].text, "Manual")
  assert.equal(layers(undo(restored).present)[0].text, "My new title")
  assert.equal(layers(redo(undo(restored)).present)[0].x, 42)
})

test("after the first decision expires, a restored snapshot cannot claim a later manual edit", () => {
  const { renamed } = example()
  let h = recall(renamed, 2, "Recall")
  for (let i = 0; i < maxSteps - 1; i++) {
    h = place(h, layers(h.present).map(a => ({ ...a, y: 10 + i % 50 })), "Move")
  }
  const copy = saveAndOpen(h)
  assert.equal(copy.past.length, maxSteps)
  assert.equal(copy.pastLabels[0], "Recall")
  assert.equal(layers(copy.past[0])[0].text, "My new title")
  assert.equal(layers(copy.present)[0].text, "Manual")
  assert.equal(agentReview(copy), undefined)
})

test("restoring with a redo stack marks neither the fallback nor the restored snapshot as a new decision", () => {
  const { story, applied, renamed } = example()
  const back = undo(renamed)
  const restored = saveAndOpen(recall(back, 0, "Recall"))
  const prior = undo(restored)
  assert.equal(layers(restored.present).length, 0)
  assert.equal(reviewSteps.get(prior.present), undefined)
  assert.deepEqual(direction.get(prior.present), story)
  assert.equal(layers(prior.present)[0].x, 42)
  assert.equal(layers(undo(prior).present)[0].text, "My new title")
  assert.equal(recall(undo(applied), 2, "Forward").present, applied.present)
})

test("revisiting a removal does not create another removal", () => {
  const { applied } = example()
  const removed = agentReview(applied)!.remove("Remove")
  const changed = place(removed, layers(removed.present).map(a => ({ ...a, y: 20 })), "Move")
  const copy = saveAndOpen(recall(changed, 3, "Recall"))
  assert.equal(reviewSteps.get(copy.past[3])?.kind, "remove")
  assert.equal(reviewSteps.get(copy.present), undefined)
  assert.equal(agentReview(copy), undefined)
})
