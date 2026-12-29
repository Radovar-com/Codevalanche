import test from "node:test"
import assert from "node:assert/strict"
import { apply, init, redo, undo, type MixHistory } from "../../../../lib/desktop/video/model.ts"
import { cutLayer, inherit, layers, levelAt, makeLayer, opacityAt, pack, place, unpack, type Layer } from "./layerState.ts"
import { parseArrangement, perform } from "./arrangement.ts"
import { agentReview, agentReviews } from "./agentReview.ts"
import { direction } from "./direction.ts"
import { reviewSteps } from "./layerState.ts"

const voice: Layer = { ...makeLayer(8000, 0, ""), sound: true, length: 8000, limit: 8000,
  file: new File(["voice"], "voice.wav"), kind: "audio", protected: true }
const music: Layer = { ...voice, protected: false, id: crypto.randomUUID(), file: new File(["bed"], "bed.wav") }
const original = place(init(8000, "youtube"), [voice, music], "Two tracks")
const edit = { type: "level", track: "A3", from: 2000, to: 4000, volume: 30, reason: "Music" }
const actions = parseArrangement(JSON.stringify({ edits: [
  { type: "fx", style: "warm", from: 2000, to: 4000, reason: "Light" }, edit
] }), original, false)

function retitle(history: MixHistory) {
  const next = apply(history, [{ type: "captions", captions: [
    { startMs: 2000, endMs: 4000, text: "Farul" }
  ] }], "Caption")
  inherit(history.present, next.present)
  return next
}

test("the color correction includes frame 60 and ends before frame 120", () => {
  const warm = layers(perform(original, actions).present).find(a => a.kind === "effect")!
  const changed = Array.from({ length: 240 }, (_, n) => n).filter(n => opacityAt(warm, n * 1000 / 30) > 0)
  assert.deepEqual(changed, Array.from({ length: 60 }, (_, i) => i + 60))
})

test("one request, one Undo, protected voice, no stale or retargeted proposals", () => {
  const next = perform(original, actions)
  assert.equal(undo(next).present, original.present)
  assert.equal(redo(undo(next)).present, next.present)
  assert.equal(layers(next.present)[0], voice)
  assert.throws(() => perform(retitle(original), actions))
  for (const action of [{ ...edit, track: "A2" }, { type: "adjust", track: "A2", rate: 50, reason: "Voice" }])
    assert.throws(() => parseArrangement(JSON.stringify({ edits: [action] }), original, false))
})

test("selective removal survives a save and keeps later captions, even after Undo and Redo", () => {
  const next = retitle(perform(original, actions))
  const copy = structuredClone(next)
  unpack(copy, pack(next))
  const review = agentReview(copy)!
  assert.ok(review)
  assert.equal(review.conflicts.length, 0)
  const restored = review.remove("Remove")
  assert.equal(agentReview(restored), undefined)
  assert.deepEqual(restored.present.captions, next.present.captions)
  assert.deepEqual(layers(restored.present), [voice, music])
  assert.equal(levelAt(layers(undo(restored).present), music.id, 3000).toFixed(2), "0.30")
  assert.ok(agentReview(undo(restored)))
  assert.equal(agentReview(redo(undo(restored))), undefined)
})

test("the same fader changed by a person requires a decision before removing a batch", () => {
  const next = retitle(perform(original, actions))
  const manual = place(next, layers(next.present).map(a => a.kind === "level" ? { ...a, gain: 63 } : a), "My level")
  const review = agentReview(manual)!
  assert.equal(review.conflicts.length, 1)
  assert.throws(() => review.remove("Remove"))
  const kept = review.remove("Keep", "mine")
  assert.equal(layers(kept.present).length, 3)
  assert.equal(levelAt(layers(kept.present), music.id, 3000), .63)
  assert.equal(kept.present.captions?.[0].text, "Farul")
  assert.deepEqual(layers(review.remove("Original", "original").present), [voice, music])
})

function cutMusic(h: MixHistory, at: number) {
  const stack = layers(h.present)
  const bed = stack.find(a => a.file === music.file && a.start < at && at < a.start + a.length)!
  return place(h, cutLayer(stack, bed, at).list, "Split")
}

test("withdrawing AI gain follows both halves of a cut bed after save, Undo and Redo", () => {
  const first = cutMusic(perform(original, [actions[1]]), 3000)
  const again = cutMusic(first, 3500)
  for (const cut of [first, again, cutMusic(first, 1500)]) {
    const saved = structuredClone(cut)
    unpack(saved, pack(cut))
    const review = agentReview(saved)!
    assert.deepEqual(review.conflicts, [])
    const remaining = review.remove("Remove")
    const tracks = layers(saved.present).filter(a => a.kind === "audio")
    assert.deepEqual(layers(remaining.present), tracks)
    assert.equal(agentReview(remaining), undefined)
    const back = undo(remaining)
    for (const ms of [2500, 3200, 3700]) {
      const target = tracks.find(a => !a.protected && a.start <= ms && ms < a.start + a.length)!
      assert.equal(levelAt(layers(back.present), target.id, ms).toFixed(2), "0.30")
      assert.equal(levelAt(layers(remaining.present), target.id, ms), 1)
    }
    assert.deepEqual(layers(redo(back).present), tracks)
  }
})

test("manually edited gain on the right half requires a choice and an independent copy stays", () => {
  const cut = cutMusic(perform(original, [actions[1]]), 3000)
  const stack = layers(cut.present)
  const right = stack.findLast(a => a.kind === "level")!
  const clone = { ...right, id: crypto.randomUUID(), start: 5000 }
  const copied = place(cut, [...stack, clone], "Copy")
  const adjusted = place(copied, layers(copied.present).map(a => a.id === right.id ? { ...a, gain: 63 } : a), "Volume")
  const review = agentReview(adjusted)!
  assert.deepEqual(review.conflicts.map(a => a.id), [right.id])
  assert.throws(() => review.remove("Remove"))
  const kept = layers(review.remove("Keep", "mine").present)
  assert.equal(levelAt(kept, music.id, 2500), 1)
  assert.equal(levelAt(kept, right.target!, 3500), .63)
  assert.deepEqual(layers(review.remove("Original", "original").present).filter(a => a.kind === "level"), [clone])
})

test("reverting an adjustment restores just its fields and keeps a later independent manual edit", () => {
  const proposal = parseArrangement(JSON.stringify({ edits: [
    { type: "adjust", track: "A3", fadeIn: 100, reason: "Fade" }
  ] }), original, false)
  const next = perform(original, proposal)
  const manual = place(next, layers(next.present).map(a => a.id === music.id ? { ...a, gain: 71 } : a), "Gain")
  const review = agentReview(manual)!
  assert.equal(review.conflicts.length, 0)
  assert.deepEqual(layers(review.remove("Remove").present)[1], { ...music, gain: 71 })
})

test("withdraw an older batch, preserving another agent request and a later caption", () => {
  const first = perform(original, actions)
  const second = perform(first, parseArrangement(JSON.stringify({ edits: [
    { type: "title", text: "Later", from: 4500, to: 6800, reason: "Label" }
  ] }), first, false))
  const reviews = agentReviews(retitle(second))
  assert.equal(reviews.length, 2)
  const remaining = reviews[1].remove("Earlier")
  assert.deepEqual(layers(remaining.present).map(a => a.kind), ["audio", "audio", "title"])
  assert.equal(remaining.present.captions![0].text, "Farul")
  assert.deepEqual(agentReviews(remaining).map(r => r.id), [reviews[0].id])
  assert.equal(agentReviews(undo(remaining)).length, 2)
})

test("dependent edits on the same track must be withdrawn newest first", () => {
  function move(h: MixHistory, value: number) {
    return perform(h, parseArrangement(JSON.stringify({ edits: [
      { type: "adjust", track: "A3", fadeIn: value, reason: "Fade" }
    ] }), h, false))
  }
  const first = move(original, 100), second = move(first, 200)
  assert.equal(agentReviews(second).length, 1)
  const remaining = agentReview(second)!.remove("Second")
  assert.equal(layers(remaining.present)[1].fadeIn, 100)
  assert.equal(layers(agentReview(remaining)!.remove("First").present)[1].fadeIn, 0)
})

test("withdraw a suggested link after rewriting a note, retaining manually attached scenes", () => {
  const cut = apply(init(8000, "youtube"), [{type:"split", id:"s0", atMs:2000},
    {type:"split", id:"s2000", atMs:4000}], "Shots")
  const first = place(cut, [], "Note")
  direction.set(first.present, {notes:[{id:"s0",text:"A",links:[]}]})
  const proposal = place(first, [], "Agent")
  direction.set(proposal.present, {notes:[{id:"s0",text:"A",links:["s2000"]}]})
  reviewSteps.set(proposal.present, {id:crypto.randomUUID(), kind:"apply"})
  const manual = place(proposal, [], "Change")
  direction.set(manual.present, {notes:[{id:"s0",text:"New",links:["s2000","s4000"]}]})
  const copy = structuredClone(manual)
  unpack(copy, structuredClone(pack(manual)))
  const without = agentReview(copy)!.remove("Remove")
  assert.deepEqual(direction.get(without.present), {notes:[{id:"s0",text:"New",links:["s4000"]}]})
  assert.equal(agentReview(without), undefined)
  assert.deepEqual(direction.get(undo(without).present), direction.get(manual.present))
})
