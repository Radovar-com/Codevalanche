import assert from "node:assert/strict"
import test from "node:test"
import {
  init, defaultVariant, apply, undo, redo, duration,
  applyProposals, buildPrompt, parsePlan, serializeHistory, restoreHistory,
  type MixHistory, type Operation, type MontageRequest,
} from "../../lib/desktop/video/model.ts"
import { isPauseAvailable } from "../../lib/desktop/video/plan.ts"

const input: MontageRequest = {
  markerMs: 18000,
  pauses: [{ startMs: 10000, endMs: 16000 }],
  request: "Elimină pauzele și fă o variantă pentru ecran lat.",
}
const opening = { type: "cut", startMs: 0, endMs: 4000, reason: "Scurtez introducerea." }
const silence = { type: "cut", ...input.pauses[0], reason: "Pauză înainte de fază." }
const wide = { type: "variant", ...defaultVariant("youtube"), reason: "Arată tot terenul." }
const reply = (...operations: unknown[]) => JSON.stringify({ operations })
const fresh = () => init(30000, "tiktok")
test("the assistant sees the actual fitted fades after a trim", () => {
  const a = apply(fresh(), [
    { type:"sound", sound:{gain:1,fadeInMs:2000,fadeOutMs:2000} },
    { type:"trim", id:"s0", startMs:0, endMs:1000 },
  ], "Trim")
  const req = {request:"Shorten the fade-out",markerMs:500,pauses:[]}
  const payload = JSON.parse(buildPrompt(a,req).split("\n").at(-1)!)
  assert.deepEqual(payload.sound,{gain:1,fadeInMs:500,fadeOutMs:500})
  const plan = parsePlan(reply({type:"sound",...payload.sound,fadeOutMs:300,reason:"Shorter"}),a,req)
  assert.deepEqual(applyProposals(a,plan).history.present.sound,{gain:1,fadeInMs:500,fadeOutMs:300})
})
const split = (h: MixHistory) => apply(h, [{ type: "split", id: "s0", atMs: 20000 }], "Split")
const move = { type: "move", id: "s20000", toIndex: 0, reason: "Încep cu reacția." } as const

test("one timeline, independent framing, manual order, shared undo and redo", () => {
  const h = fresh()
  const plan = parsePlan(reply(opening, silence, wide), h, input)
  const { history: first, skipped } = applyProposals(h, plan)
  assert.equal(skipped, 0)
  assert.equal(duration(first.present), 20000)
  assert.deepEqual(first.present.variants, [defaultVariant("tiktok"), defaultVariant("youtube")])
  assert.deepEqual(first.present.segments, [
    { id: "s0", startMs: 4000, endMs: 10000 },
    { id: "s16000", startMs: 16000, endMs: 30000 },
  ])
  const second = apply(first, [{ type: "move", id: "s16000", toIndex: 0 }], "Move")
  assert.equal(second.present.segments[0].startMs, 16000)
  assert.equal(undo(second).present, first.present)
  assert.equal(undo(undo(second)).present, h.present)
  assert.equal(redo(redo(undo(undo(second)))).present, second.present)
  assert.deepEqual(second.pastLabels, ["Agent", "Move"])
  assert.equal(applyProposals(h, [plan[0]]).history.present.variants.length, 1)
  assert.equal(duration(applyProposals(h, [plan[0]]).history.present), 26000)
  assert.equal(undo(h), h)
  assert.equal(redo(h), h)
})

test("manual splits, trims, removal and framing preserve source and invalidate redo only after a real change", () => {
  const h = split(fresh())
  const trimmed = apply(h, [{ type: "trim", id: "s0", startMs: 1200, endMs: 19000 }], "Trim")
  assert.equal(duration(trimmed.present), 27800)
  const removed = apply(trimmed, [{ type: "remove", id: "s0" }], "Remove")
  assert.equal(duration(removed.present), 10000)
  const back = undo(removed)
  const noop = apply(back, [{ type: "move", id: "s0", toIndex: 0 }], "No-op")
  assert.equal(noop, back)
  assert.equal(redo(noop).present, removed.present)
  const variant = { ...defaultVariant("tiktok"), position: 0.73 }
  const changed = apply(back, [{ type: "variant", variant }], "Frame")
  variant.position = 0.42
  assert.equal(changed.present.variants[0].position, 0.73)
  assert.equal(changed.present.variants.length, 1)
  assert.equal(h.present.variants[0].position, 0.5)
  assert.equal(redo(changed), changed)
  assert.equal(changed.sourceDurationMs, 30000)
  assert.equal(defaultVariant("shorts").mode, "fit")
})

test("40 pauses form one step and a bad final operation cannot partially commit", () => {
  const h = fresh()
  const pauses = Array.from({ length: 40 }, (_, i) => ({ startMs: 100 + 300 * i, endMs: 200 + 300 * i }))
  const plan = parsePlan(reply(...pauses.map(p => ({ type: "cut", ...p, reason: "Pauză." }))), h, { ...input, pauses })
  const before = serializeHistory(h)
  const { history } = applyProposals(h, plan)
  assert.equal(history.past.length, 1)
  assert.equal(history.present.segments.length, 41)
  assert.equal(duration(history.present), 26000)
  assert.equal(undo(history).present, h.present)
  assert.throws(() => apply(h, [...plan.map(p => p.op), { type: "cut", startMs: 100, endMs: 200 }], "Invalid"))
  assert.equal(serializeHistory(h), before)
})

test("invalid time, target, type, range and framing never corrupt the list or empty a clip", () => {
  assert.equal(init(300000, "youtube").sourceDurationMs, 300000)
  for (const ms of [0, -1, 300001, 0.1, NaN, Infinity]) assert.throws(() => init(ms, "youtube"))
  assert.throws(() => init(500, "unsupported" as never))
  const h = fresh()
  for (const op of [
    { type: "remove", id: "s0" }, { type: "remove", id: "absent" },
    { type: "split", id: "s0", atMs: 0 }, { type: "split", id: "s0", atMs: 100.5 },
    { type: "split", id: "s0", atMs: 30000 }, { type: "split", id: "missing", atMs: 300 },
    { type: "trim", id: "s0", startMs: 0, endMs: 30001 },
    { type: "cut", startMs: 0, endMs: 30000 }, { type: "cut", startMs: 7, endMs: 7 },
    { type: "move", id: "s0", toIndex: 1 }, { type: "move", id: "s0", toIndex: -1 },
    { type: "variant", variant: { ...defaultVariant("tiktok"), position: NaN } },
    { type: "variant", variant: { ...defaultVariant("youtube"), mode: "stretch" } },
    { type: "variant", variant: { ...defaultVariant("shorts"), position: -0.02 } },
    { type: "unknown", id: "s0" },
  ]) assert.throws(() => apply(h, [op as Operation], "Invalid"))
  assert.deepEqual(h, fresh())
})

test("local and agent suggestions keep a pause across a split, but never across a gap or protected marker", () => {
  const h = apply(fresh(), [{ type: "split", id: "s0", atMs: 12000 }], "Split")
  const moved = apply(h, [{ type: "move", id: "s12000", toIndex: 0 }], "Move")
  const trimmed = apply(h, [{ type: "trim", id: "s0", startMs: 0, endMs: 11999 }], "Trim")
  for (const [history, markerMs, available] of [
    [h, input.markerMs, true], [moved, 16000, true], [trimmed, input.markerMs, false],
    [h, 10000, false], [h, 12000, false],
  ] as const) {
    const local = input.pauses.filter(p => isPauseAvailable(history.present, markerMs, p))
    const data = { ...input, markerMs }
    assert.deepEqual(local, available ? input.pauses : [])
    assert.deepEqual(JSON.parse(buildPrompt(history, data).split("\n").at(-1)!).pauses, local)
    if (!available) {
      assert.throws(() => parsePlan(reply(silence), history, data))
      continue
    }
    const plan = parsePlan(reply(silence), history, data)
    const edited = applyProposals(history, plan).history
    assert.equal(duration(edited.present), 24000)
    assert.equal(undo(edited).present, history.present)
  }
})

test("proposal rebases by source times across manual movements and splits, skips trims and unrelated imports", () => {
  const h = split(fresh())
  const plan = parsePlan(reply(opening, silence, wide), h, input)
  const moved = apply(h, [move], "Move")
  const splitInside = apply(moved, [{ type: "split", id: "s0", atMs: 12000 }], "Split")
  const result = applyProposals(splitInside, plan)
  assert.equal(result.skipped, 0)
  assert.equal(result.history.present.segments[0].id, "s20000")
  assert.equal(duration(result.history.present), 20000)
  assert.equal(undo(result.history).present, splitInside.present)
  const trimmed = apply(h, [{ type: "trim", id: "s0", startMs: 2000, endMs: 19500 }], "Trim")
  const partial = applyProposals(trimmed, plan)
  assert.equal(partial.skipped, 1)
  assert.equal(duration(partial.history.present), 21500)
  assert.equal(undo(partial.history).present, trimmed.present)
  const other = fresh()
  assert.deepEqual(applyProposals(other, plan), { history: other, skipped: 3 })
})

test("variant-only and move-only plans work, without overriding newer manual choices", () => {
  const h = split(fresh())
  const plan = parsePlan(reply(wide), h, input)
  const wideOnly = applyProposals(h, plan).history
  assert.equal(wideOnly.present.segments, h.present.segments)
  assert.equal(wideOnly.present.variants.length, 2)
  const manual = apply(h, [{ type: "variant", variant: { ...defaultVariant("youtube"), mode: "fill" } }], "Frame")
  assert.deepEqual(applyProposals(manual, plan), { history: manual, skipped: 1 })
  const first = parsePlan(reply(move), h, input)
  const moved = applyProposals(h, first).history
  assert.equal(moved.present.segments[0].id, move.id)
  assert.deepEqual(applyProposals(moved, first), { history: moved, skipped: 1 })
  const changed = apply(h, [{ type: "trim", id: move.id, startMs: 20100, endMs: 30000 }], "Trim")
  assert.equal(applyProposals(changed, first).skipped, 1)
  assert.throws(() => parsePlan(reply(move, { ...opening, startMs: 29000, endMs: 30000 }), h, input))
})

test("sound, framing and cuts share one agent undo while later manual sound changes take precedence", () => {
  const sound = { gain: 0.6, fadeInMs: 200, fadeOutMs: 1300 }
  const change = { type: "sound", ...sound, reason: "Scad volumul și atenuez finalul." }
  const h = fresh()
  const plan = parsePlan(reply(silence, change, wide), h, input)
  assert.deepEqual(plan[1].op, { type: "sound", sound })
  const { history, skipped } = applyProposals(h, plan)
  assert.equal(skipped, 0)
  assert.deepEqual(history.present.sound, sound)
  assert.equal(duration(history.present), 24000)
  assert.equal(history.present.variants.length, 2)
  assert.equal(undo(history).present, h.present)
  assert.deepEqual(redo(undo(history)).present.sound, sound)
  const partial = applyProposals(split(h), [plan[1]])
  assert.equal(partial.skipped, 0)
  assert.deepEqual(partial.history.present.sound, sound)
  assert.equal(duration(partial.history.present), 30000)
  const manual = apply(h, [{ type: "sound", sound: { ...sound, gain: 0 } }], "Mute")
  const rebased = applyProposals(manual, plan)
  assert.equal(rebased.skipped, 1)
  assert.equal(duration(rebased.history.present), 24000)
  assert.equal(rebased.history.present.sound?.gain, 0)
  assert.equal(undo(rebased.history).present, manual.present)
  assert.deepEqual(applyProposals(manual, [plan[1]]), { history: manual, skipped: 1 })

  const unmute = parsePlan(reply(change), manual, input)
  const otherFade = apply(manual, [{ type: "sound", sound: { ...sound, gain: 0, fadeOutMs: 500 } }], "Fade")
  assert.equal(applyProposals(otherFade, unmute).skipped, 1)
  assert.equal(applyProposals(undo(otherFade), unmute).skipped, 0)
})

test("restored snapshots keep sound proposals across unrelated undo and redo only", () => {
  const sound = { gain: 1.2, fadeInMs: 150, fadeOutMs: 750 }
  const h = split(apply(fresh(), [{ type: "sound", sound }], "Volume"))
  const reopened = restoreHistory(serializeHistory(h), h.sourceDurationMs)
  const request = reply({ type: "sound", ...sound, gain: 0.6, reason: "Scad volumul." })
  for (const history of [h, reopened]) {
    const beforeSplit = undo(history)
    const proposed = parsePlan(request, history, input)
    const afterUndo = applyProposals(beforeSplit, proposed)
    assert.equal(afterUndo.skipped, 0)
    assert.equal(afterUndo.history.present.sound?.gain, 0.6)
    const afterRedo = applyProposals(redo(beforeSplit), parsePlan(request, beforeSplit, input))
    assert.equal(afterRedo.skipped, 0)
    assert.equal(applyProposals(undo(beforeSplit), proposed).skipped, 1)
    for (const field of ["gain", "fadeInMs", "fadeOutMs"] as const) {
      const manual = apply(beforeSplit, [{ type: "sound", sound: { ...sound, [field]: 0 } }], "Manual")
      assert.deepEqual(applyProposals(manual, proposed), { history: manual, skipped: 1 })
    }
  }
  assert.equal(applyProposals(reopened, parsePlan(request, h, input)).skipped, 1)
})

test("sound plan rejects malformed duplicates and out-of-range values before applying any edit", () => {
  const h = fresh()
  const sound = { type: "sound", gain: 2, fadeInMs: 5000, fadeOutMs: 0, reason: "Reglaj cerut." }
  const mute = { ...sound, gain: 0, fadeInMs: 0, fadeOutMs: 5000 }
  for (const valid of [sound, mute]) assert.equal(parsePlan(reply(valid), h, input).length, 1)
  for (const bad of [
    reply(sound, mute), reply({ ...sound, gain: -0.01 }), reply({ ...sound, gain: 2.01 }),
    reply({ ...sound, fadeOutMs: 0.1 }), reply({ ...sound, fadeInMs: -1 }), reply({ ...sound, fadeOutMs: 5001 }),
    reply({ ...sound, gain: "0" }), reply({ ...sound, fadeInMs: null }), reply({ ...sound, file: "unused" }),
    reply({ ...sound, fadeOutMs: undefined }), reply({ ...sound, reason: " " }),
    reply(opening, sound).replace('"gain":2', '"gain":1,"gain":2'),
    reply({ ...sound, gain: 1, fadeInMs: 0 }),
  ]) assert.throws(() => parsePlan(bad, h, input))
  assert.deepEqual(h, fresh())
})

test("prompt shares numeric sound settings only, including the original defaults", () => {
  const sound = { gain: 1.4, fadeInMs: 300, fadeOutMs: 900 }
  const before = JSON.parse(buildPrompt(fresh(), input).split("\n").at(-1)!)
  assert.deepEqual(before.sound, { gain: 1, fadeInMs: 0, fadeOutMs: 0 })
  const h = apply(fresh(), [{ type: "sound", sound }], "HiddenLabel")
  Object.assign(h.present.sound!, { samples: "HiddenSamples", file: "HiddenPath" })
  const prompt = buildPrompt(h, input)
  assert.ok(!prompt.includes("Hidden"))
  assert.deepEqual(JSON.parse(prompt.split("\n").at(-1)!).sound, sound)
})

test("prompt contains only whitelisted text and measured ranges, never source metadata or editing history", () => {
  const h = apply(fresh(), [{ type: "split", id: "s0", atMs: 20000 }], "HiddenLabel")
  Object.assign(h.present.segments[0], { path: "HiddenFile.mp4" })
  Object.assign(h.present.variants[0], { thumbnail: "HiddenImage" })
  const data = { ...input, personal: "HiddenField", pauses: [
    { ...input.pauses[0], path: "HiddenPath" }, { startMs: 16000, endMs: 19000 },
  ] }
  const prompt = buildPrompt(h, data)
  assert.ok(!prompt.includes("Hidden"))
  const sent = JSON.parse(prompt.split("\n").at(-1)!)
  assert.deepEqual(sent.pauses, input.pauses)
  assert.equal(sent.request, input.request)
  assert.equal(sent.markerMs, input.markerMs)
  for (const markerMs of [-1, 30000, 18000.1]) assert.throws(() => buildPrompt(h, { ...input, markerMs }))
})

test("strict reply contract protects the marker and rejects invented cuts, overlapping actions and unsupported fields", () => {
  const h = split(fresh())
  assert.deepEqual(parsePlan(reply(), h, input), [])
  assert.equal(parsePlan(reply({ ...opening, reason: 'Pauză: "gata", la 00:01' }), h, input).length, 1)
  for (const bad of [
    '{"operations":[],"operations":[]}',
    '{"operations":[{"type":"cut","startMs":5,"startMs":0,"endMs":4000,"reason":"Pauză"}]}',
    "not-json", "[]", "null", "{}", "~~~json" + reply(), JSON.stringify({ operations: [], path: "extra" }),
    reply({ ...opening, extra: true }), reply({ ...silence, startMs: 9000 }), reply({ ...opening, endMs: 18001 }),
    reply({ ...opening, endMs: "4000" }), reply({ ...opening, reason: " " }), reply({ ...opening, reason: "<script>" }),
    reply(opening, { ...opening, endMs: 2000 }), reply(opening, { type: "export", reason: "Unexpected." }),
    reply({ ...wide, position: 1.01 }), reply(wide, wide), reply({ ...move, toIndex: 1 }), reply({ ...move, id: "unknown" }),
    reply({ type: "remove", id: "s0", reason: "Unexpected." }), reply(null),
  ]) assert.throws(() => parsePlan(bad, h, input))
  assert.equal(parsePlan(reply({ ...opening, endMs: 18000 }), h, input).length, 1)
})

test("session round-trips both stacks, never persists agent text and validates every stored snapshot", () => {
  const h = split(fresh())
  const plan = parsePlan(reply(opening, silence, wide), h, input)
  const changed = applyProposals(h, plan).history
  const back = undo(changed)
  const serialized = serializeHistory(back)
  assert.ok(!serialized.includes(input.request))
  assert.ok(!serialized.includes(opening.reason))
  const restored = restoreHistory(serialized, 30000)
  assert.deepEqual(restored, back)
  assert.notEqual(restored.source, back.source)
  assert.equal(applyProposals(restored, plan).skipped, plan.length)
  assert.deepEqual(redo(restored).present, changed.present)
  assert.deepEqual(undo(restored).present, fresh().present)
  assert.throws(() => restoreHistory(serialized, 29999))
  assert.throws(() => restoreHistory("null", 30000))
  for (const mutate of [
    (s: MixHistory) => { s.present.segments[1].id = "s0" },
    (s: MixHistory) => { s.past[0].segments[0].endMs += 1 },
    (s: MixHistory) => { s.future[0].variants[0].position = Infinity },
    (s: MixHistory) => { s.futureLabels = [] },
    (s: MixHistory) => { s.present.variants.push(s.present.variants[0]) },
    (s: MixHistory) => { s.present.segments.reverse()[1].endMs = 20100 },
    (s: MixHistory) => { Object.assign(s.present, { path: "unexpected" }) },
  ]) {
    const saved = JSON.parse(serialized)
    mutate(saved)
    assert.throws(() => restoreHistory(JSON.stringify(saved), 30000))
  }
})
