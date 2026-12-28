import assert from "node:assert/strict"
import test from "node:test"
import { init } from "../../../../lib/desktop/video/model.ts"
import { parseArrangement, perform } from "./arrangement.ts"
import { layers, levelAt, makeLayer, place, type Layer } from "./layerState.ts"

const bed: Layer = { ...makeLayer(8000, 0, ""), kind: "audio", file: new File(["x"], "bed.wav"),
  sound: true, length: 8000, limit: 8000 }

test("a repeated 30% instruction keeps the selected interval at 30% without adding layers", () => {
  let history = place(init(8000, "youtube"), [bed], "Bed")
  const sheet = JSON.stringify({ edits: [
    { type: "level", track: "A2", from: 2000, to: 4000, volume: 30, reason: "Space for narration" }
  ] })
  for (let count = 1; count <= 2; count++) {
    history = perform(history, parseArrangement(sheet, history, false))
    const stack = layers(history.present)
    const levels = [1000, 3000, 5000].map(t => Math.round(100 * levelAt(stack, bed.id, t)))
    assert.deepEqual(levels, [100, 30, 100])
    assert.equal(stack.length, 2)
  }
})

test("legacy relative gains still multiply, a new value overrides them only over its interval", () => {
  const old: Layer = { ...makeLayer(8000, 0, ""), kind: "level", target: bed.id, gain: 50, length: 6000 }
  const history = place(init(8000, "youtube"), [bed, old, { ...old, id: crypto.randomUUID() }], "Legacy")
  const sheet = JSON.stringify({ edits: [
    { type: "level", track: "A2", from: 2000, to: 4000, volume: 30, reason: "Lift the bed" }
  ] })
  const stack = layers(perform(history, parseArrangement(sheet, history, false)).present)
  assert.deepEqual([1999, 3000, 4000].map(t => Math.round(100 * levelAt(stack, bed.id, t))), [25, 30, 25])
})
