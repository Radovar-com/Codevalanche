import assert from "node:assert/strict"
import test from "node:test"
import { apply, duration, init, undo } from "../../../../lib/desktop/video/model.ts"
import { inherit, layers, makeLayer, pack, place, unpack, type Layer } from "./layerState.ts"

const voice: Layer = { ...makeLayer(11000, 3000, ""), sound: true, length: 5000, limit: 5000,
  file: new File(["voice"], "v.wav"), kind: "audio", protected: true }
const title: Layer = { ...makeLayer(11000, 5500, "B"), follow: true }
const base = place(apply(init(11000, "youtube"), [{type: "split", id: "s0", atMs: 5000}], "A+B"), [title,voice], "Tracks")

test("a title follows B at 5s after trimming A, while voice stays at 3–8s", () => {
  const shot = apply(base, [{ type: "trim", id: "s0", startMs: 0, endMs: 4500 }], "Trim")
  inherit(base.present, shot.present)
  assert.equal(duration(shot.present), 10500)
  assert.equal(layers(shot.present)[0].start, 5000)
  assert.equal(layers(shot.present)[1], voice)
  assert.equal(layers(undo(shot).present)[0].start, 5500)
  const copy = structuredClone(shot)
  unpack(copy, pack(shot))
  const moved = apply(copy, [{type:"move", id:"s5000", toIndex:0}], "Move")
  inherit(copy.present, moved.present)
  assert.equal(layers(moved.present)[0].start, 500)
  assert.equal(layers(moved.present)[1].start, 3000)
})

test("removing the linked shot never paints its title over unrelated footage", () => {
  const removed = apply(base, [{type:"remove", id:"s5000"}], "Remove")
  inherit(base.present, removed.present)
  assert.equal(layers(removed.present)[0].hidden, true)
  assert.equal(layers(undo(removed).present)[0], title)
})
