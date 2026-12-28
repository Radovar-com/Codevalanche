import assert from "node:assert/strict"
import test from "node:test"
import { apply, duration, init, redo, undo } from "../../lib/desktop/video/model.ts"
import { parseArrangement, perform, readSheet } from "../../app/studio/_components/video/arrangement.ts"
import { adjustSpeed, inherit, layers, levelAt, makeLayer, opacityAt, pack, place, transition, unpack, type Layer } from "../../app/studio/_components/video/layerState.ts"
import { completedMixTurn } from "../../app/studio/_components/video/modelChoice.ts"
import { recall } from "../../app/studio/_components/video/recall.ts"

const sound = (id: number, start: number, length: number): Layer => ({
  ...makeLayer(10_000, start, ""), id: `00000000-0000-4000-8000-00000000000${id}`, kind: "audio", sound: true, start, length, limit: length,
  file: new File(["x"], `bed-${id}.wav`),
})

test("layers follow every step of the history, and a cut keeps them", () => {
  const base = init(10_000, "youtube")
  const titled = place(base, [makeLayer(10_000, 1000, "Hello")], "Title")
  assert.equal(layers(titled.present).length, 1)
  assert.equal(layers(undo(titled).present).length, 0)
  assert.equal(layers(redo(undo(titled)).present)[0].text, "Hello")

  const cut = apply(titled, [{ type: "split", id: "s0", atMs: 4000 }], "Split")
  inherit(titled.present, cut.present)
  assert.equal(layers(cut.present)[0].text, "Hello")
  assert.equal(duration(cut.present), 10_000)
})

test("a saved history restores the layers of each step, and a history without layers stores nothing", () => {
  const base = init(10_000, "youtube")
  assert.equal(pack(base), undefined)
  const one = place(base, [sound(1, 0, 5000)], "Sound")
  const two = place(one, [sound(1, 0, 5000), sound(2, 4000, 5000)], "Second")
  const data = pack(two)
  assert.equal(data?.files.length, 3)

  const copy = structuredClone({ present: two.present, past: two.past, future: two.future })
  const reopened = { ...two, ...copy }
  unpack(reopened, data)
  assert.deepEqual([reopened.past[0], reopened.past[1], reopened.present].map(m => layers(m).length), [0, 1, 2])
  assert.throws(() => unpack(reopened, { ...data, states: data?.states.slice(1) }), { code: "layer_invalid" })
})

test("the seventeenth layer is refused before the history changes", () => {
  const base = init(10_000, "youtube")
  const many = Array.from({ length: 17 }, () => makeLayer(10_000, 0, "T"))
  assert.throws(() => place(base, many, "Many"), { code: "layer_invalid" })
  assert.equal(layers(place(base, many.slice(1), "Many").present).length, 16)
})

test("fades, speed and transitions stay inside the montage", () => {
  const bed = { ...sound(1, 1000, 4000), fadeIn: 1000, fadeOut: 2000 }
  assert.deepEqual([999, 1500, 2500, 4000, 5000].map(t => opacityAt(bed, t)), [0, .5, 1, .5, 0])
  assert.equal(adjustSpeed(bed, 200, 10_000).length, 2000)
  assert.equal(adjustSpeed({ ...bed, start: 8000, length: 2000 }, 50, 10_000).length, 2000)
  for (const point of [0, 10, 5000, 9990, 10_000]) {
    const a = transition(10_000, point, "black", "")
    assert.ok(a.start >= 0 && a.length >= 34 && a.start + a.length <= 10_000, String(point))
  }
  const level: Layer = { ...makeLayer(10_000, 2000, ""), kind: "level", target: "base", gain: 40, length: 1000 }
  assert.ok(Math.abs(levelAt([level], "base", 2500) - .4) < 1e-9)
  assert.equal(levelAt([level], "base", 3500), 1)
  assert.equal(levelAt([{ ...level, muted: true }], "base", 2500), 1)
})

test("a project answer becomes edits only when the whole list is valid", () => {
  const h = place(init(10_000, "youtube"), [sound(1, 0, 5000), sound(2, 4000, 5000)], "Sounds")
  const sheet = readSheet("2–4s · Title · First look\n2–4s · A1 · 30%\nA2 ↔ A3 · Crossfade")
  assert.ok(sheet)
  const actions = parseArrangement(sheet, h, true)
  const next = perform(h, actions)
  assert.equal(layers(next.present).length, 4)
  assert.equal(layers(next.present)[0].fadeOut, 1000)
  assert.equal(layers(h.present).length, 2)

  assert.equal(readSheet("I would cut the first two seconds."), null)
  const reason = "r"
  for (const edit of [
    { type: "adjust", track: "A9", start: 0, reason },
    { type: "adjust", track: "A2", start: 9000, reason },
    { type: "title", text: "T", from: 0, to: 20_000, reason },
    { type: "level", track: "A1", volume: 900, from: 0, to: 1000, reason },
    { type: "title", text: "T", from: 0, to: 1000, path: "x", reason },
  ]) assert.throws(() => parseArrangement(JSON.stringify({ edits: [edit] }), h, true), { code: "arrangement_invalid" }, edit.type)
})

test("restoring an older step keeps the later ones reachable", () => {
  let h = init(10_000, "youtube")
  for (const at of [2000, 4000, 6000]) h = place(h, [makeLayer(10_000, at, String(at))], String(at))
  const old = recall(h, 1, "Restore")
  assert.equal(layers(old.present)[0].text, "2000")
  assert.equal(layers(undo(old).present)[0].text, "6000")

  const back = undo(undo(h))
  const kept = recall(back, 0, "Restore")
  assert.equal(layers(kept.present).length, 0)
  assert.deepEqual(kept.past.map(m => layers(m)[0]?.text), [undefined, "2000", "4000", "6000", "2000"])
  assert.equal(layers(recall(back, 3, "Restore").present)[0].text, "6000")
  assert.equal(recall(h, 3, "Restore"), h)
  assert.equal(recall(h, 99, "Restore"), h)
})

test("only a finished answer to its own question reaches the montage", () => {
  const ask = { kind: "user", relatedId: "r1", body: "Q" }
  const answer = { kind: "agent", relatedId: "r1", body: "A", status: "success" }
  assert.deepEqual(completedMixTurn([ask, answer]), { id: "r1", question: "Q", answer: "A" })
  assert.equal(completedMixTurn([ask, { ...answer, status: "running" }]), undefined)
  assert.equal(completedMixTurn([ask, answer, { ...ask, relatedId: "r2" }]), undefined)
  assert.equal(completedMixTurn([answer]), undefined)
  assert.equal(completedMixTurn(), undefined)
})
