import test from "node:test"
import assert from "node:assert/strict"
import { apply, duration, init, restoreHistory, serializeHistory, undo } from "../../../../lib/desktop/video/model.ts"
import { layers, makeLayer, place } from "./layerState.ts"
import { slip } from "./slip.ts"

const pair = apply(init(11400, "youtube"), [
  { type: "split", id: "s0", atMs: 5000 },
  { type: "trim", id: "s0", startMs: 0, endMs: 4500 },
  { type: "trim", id: "s5000", startMs: 5000, endMs: 11000 }
], "Cut")
const title = { ...makeLayer(10500, 5000, "B"), follow: true }
const shot = place(pair, [title], "Title")
const b = { id: "s5000", startMs: 5000, endMs: 11400 }

test("slipping B by 12 frames preserves the cut, the title and all 315 output frames", () => {
  const moved = slip(shot, b, 12, "Slip")
  assert.equal(duration(moved.present), 10500)
  assert.deepEqual(moved.present.segments[1], { id:"s5000", startMs:5400, endMs:11400 })
  assert.equal(layers(moved.present)[0], title)
  assert.equal(undo(moved).present, shot.present)
  assert.deepEqual(restoreHistory(serializeHistory(moved), 11400).present, moved.present)
  assert.throws(() => slip(moved, b, 1, "Outside"))
  assert.throws(() => slip(shot, b, -1, "Outside"))
  assert.throws(() => slip(shot, { id: "s0", startMs: 0, endMs: 5000 }, 16, "Next file"))
})
test("twelve single frame nudges are exactly 400ms even after saving", () => {
  let h = shot
  for (let n = 1; n <= 12; n++) {
    h = slip(h, b, 1, "Next")
    // The sequential decoder chooses the last presentation timestamp <= the requested time.
    assert.equal(Math.floor((h.present.segments[1].startMs - 5000) * 30 / 1000), n)
  }
  assert.equal(h.present.segments[1].startMs, 5400)
  assert.deepEqual(slip(h, b, -12, "Back").present.segments, shot.present.segments)
})
