import test from "node:test"
import assert from "node:assert/strict"
import { apply, init, restoreHistory, serializeHistory, undo } from "../../../../lib/desktop/video/model.ts"
import { affected, continuityBrief, direction, emptyDirection, readContinuity, setScene } from "./direction.ts"
import { inherit, pack, place, unpack } from "./layerState.ts"

function sequence() {
  const h = apply(init(75000, "youtube"), [0, 1, 2, 3].map(i => ({
    type: "split" as const, id: "s" + (15000 * i), atMs: 15000 * (i + 1),
  })), "Scenes")
  const m = h.present
  let data = setScene(m, emptyDirection, { id: "s0", text: "Blue jacket", links: ["s30000"] })
  data = setScene(m, data, { id: "s30000", text: "Bridge", links: ["s45000"] })
  data = setScene(m, data, { id: "s45000", text: "Reverse", links: ["s0"] })
  const next = place(h, [], "Story")
  direction.set(next.present, data)
  return next
}

test("the affected time includes only the connected footage, once per scene even through a cycle", () => {
  const h = sequence(), m = h.present, data = direction.get(m)!
  const impact = affected(m, data, "s0")
  assert.deepEqual(impact.shots.map(s => s.id), ["s0", "s30000", "s45000"])
  assert.equal(impact.ms, 45000)
  const revised = setScene(m, data, { id: "s0", text: "White jacket", links: ["s30000", "s60000"] })
  assert.equal(affected(m, revised, "s0").ms, 60000)
  assert.equal(affected(m, revised, "s15000").ms, 15000)
  assert.equal(data.notes[0].text, "Blue jacket")
})

test("notes survive a move, save and undo, removed links stay out of new cuts", () => {
  const h = sequence()
  const moved = apply(h, [{ type: "move", id: "s30000", toIndex: 0 }], "Move")
  inherit(h.present, moved.present)
  const copy = restoreHistory(serializeHistory(moved), h.sourceDurationMs)
  unpack(copy, structuredClone(pack(moved)))
  const data = direction.get(copy.present)!
  assert.deepEqual(data, direction.get(h.present))
  assert.deepEqual(direction.get(undo(copy).present), data)
  assert.equal(direction.get(undo(undo(copy)).present), undefined)
  const cut = apply(copy, [{ type: "remove", id: "s30000" }], "Cut")
  inherit(copy.present, cut.present)
  const short = direction.get(cut.present)!
  assert.equal(short.notes.length, 2)
  assert.equal(affected(cut.present, short, "s0").ms, 15000)
  assert.deepEqual(short.notes.find(n => n.id === "s0")!.links, [])
})

test("the project draft only includes notes, timing and display numbers", () => {
  const m = sequence().present
  const prompt = continuityBrief(m, direction.get(m)!, "s0")
  assert.doesNotMatch(prompt, /s30000|fileName|captions/i)
  assert.deepEqual(JSON.parse(prompt).scenes[0], { scene: 1, ms: 15000, note: "Blue jacket", linked: [3] })
  assert.deepEqual([...readContinuity('{"reviews":[{"scene":5,"reason":"Reflection"}]}', m, "s0")], [["s60000", "Reflection"]])
  for (const text of ['{"reviews":[{"scene":6,"reason":"Outside"}]}', '{"reviews":[],"edits":[]}', 'invalid',
    '{"reviews":[{"scene":1,"reason":"A"},{"scene":1,"reason":"B"}]}', '{"reviews":[{"scene":3,"reason":""}]}']) {
    assert.throws(() => readContinuity(text, m, "s0"))
  }
})

test("a project saved with a rate opens without it", () => {
  const h = sequence(), saved = structuredClone(pack(h))!
  for (const story of saved.stories!) if (story) Object.assign(story, { rate: .09 })
  const copy = structuredClone(h)
  unpack(copy, saved)
  assert.deepEqual(direction.get(copy.present), direction.get(h.present))
})

test("reject invalid links and damaged sidecars without altering history", () => {
  const h = sequence(), m = h.present, data = direction.get(m)!
  for (const links of [["s0"], ["s89"], ["s15000", "s15000"]]) {
    assert.throws(() => setScene(m, data, { id: "s0", text: "A", links }))
  }
  assert.throws(() => unpack(h, { ...pack(h), stories: [] }))
  assert.equal(direction.get(m), data)
})
