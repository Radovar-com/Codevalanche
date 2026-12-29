import assert from "node:assert/strict"
import test from "node:test"
import {
  apply, applyProposals, buildPrompt, defaultVariant, init, parsePlan, redo, restoreHistory, serializeHistory, undo,
  type MixHistory, type Operation,
} from "../../lib/desktop/video/model.ts"
import { mountedCaptions, parseSrt, type Caption } from "../../lib/desktop/video/captions.ts"

const cue = (startMs: number, endMs: number, text = "Bună!") => ({ startMs, endMs, text })
const fresh = () => init(10_000, "youtube")
const put = (h: MixHistory, ...captions: Caption[]) => apply(h, [{ type: "captions", captions }], "Captions")
const view = (h: MixHistory) => mountedCaptions(h.present)

test("sound survives captions, framing, cuts, undo and restoration of both stacks", () => {
  const sound = { gain: 1.25, fadeInMs: 120, fadeOutMs: 5000 }
  const snapshot = { ...sound }
  const audio = apply(fresh(), [{ type: "sound", sound }], "Sound")
  sound.gain = 0
  assert.deepEqual(audio.present.sound, snapshot)
  assert.equal(apply(audio, [{ type: "sound", sound: snapshot }], "Same"), audio)
  const h = put(audio, cue(400, 900))
  const cut = apply(h, [
    { type: "variant", variant: defaultVariant("shorts") },
    { type: "cut", startMs: 0, endMs: 200 },
  ], "Edit")
  const muted = apply(cut, [{ type: "sound", sound }], "Mute")
  const json = serializeHistory(undo(muted))
  const restored = restoreHistory(json, 10_000)
  assert.deepEqual(view(restored), [cue(200, 700)])
  assert.deepEqual(restored.present.sound, snapshot)
  assert.deepEqual(undo(restored).present.sound, snapshot)
  assert.equal(redo(restored).present.sound?.gain, 0)
  assert.equal(undo(audio).present.sound, undefined)
  for (const select of [(x: MixHistory) => x.present, (x: MixHistory) => x.past[1], (x: MixHistory) => x.future[0]]) {
    const saved = JSON.parse(json)
    select(saved).sound!.fadeInMs = -1
    assert.throws(() => restoreHistory(JSON.stringify(saved), 10_000))
  }
})

test("sound accepts linear gain 0 to 2 and independent integer fades up to five seconds", () => {
  const sound = { gain: 2, fadeInMs: 5000, fadeOutMs: 0 }
  assert.deepEqual(apply(fresh(), [{ type: "sound", sound }], "Sound").present.sound, sound)
  for (const invalid of [{ gain: -0.01 }, { gain: 2.01 }, { gain: NaN }, { gain: Infinity }, { gain: "1" },
    { fadeInMs: 5001 }, { fadeInMs: 0.1 }, { fadeOutMs: -1 }, { fadeOutMs: NaN }, { extra: true }]) {
    assert.throws(() => apply(fresh(), [{ type: "sound", sound: { ...sound, ...invalid } } as Operation], "Invalid"))
  }
})

test("captions follow original footage across splits, reordered fragments, trims, removal and undo", () => {
  const late = cue(7000, 9000, "Fin")
  const h = put(fresh(), late, cue(500, 3000))
  late.text = "Changed outside history"
  const original = [cue(500, 3000), cue(7000, 9000, "Fin")]
  assert.deepEqual(h.present.captions, original)
  const split = apply(h, [
    { type: "split", id: "s0", atMs: 510 },
    { type: "split", id: "s510", atMs: 2000 },
    { type: "split", id: "s2000", atMs: 5000 },
  ], "Split")
  assert.deepEqual(view(split), original)
  const moved = apply(split, [{ type: "move", id: "s5000", toIndex: 2 }], "Move")
  assert.deepEqual(view(moved), [cue(500, 2000), cue(4000, 6000, "Fin"), cue(7000, 8000)])
  const trimmed = apply(moved, [{ type: "trim", id: "s5000", startMs: 7700, endMs: 8700 }], "Trim")
  assert.deepEqual(view(trimmed), [cue(500, 2000), cue(2000, 3000, "Fin"), cue(3000, 4000)])
  const removed = apply(trimmed, [{ type: "remove", id: "s5000" }], "Remove")
  assert.deepEqual(view(removed), [cue(500, 3000)])
  assert.deepEqual(removed.present.captions, original)
  assert.deepEqual(view(undo(removed)), view(trimmed))
  assert.deepEqual(view(redo(undo(removed))), view(removed))
})

test("a proposal made before captioning cuts and reframes without leaking or overwriting the text", () => {
  const h = fresh()
  const input = { markerMs: 6000, pauses: [{ startMs: 1000, endMs: 2500 }], request: "Cut" }
  const plan = parsePlan(JSON.stringify({ operations: [
    { type: "cut", ...input.pauses[0], reason: "Pause" },
    { type: "variant", ...defaultVariant("shorts"), reason: "Fit" },
  ] }), h, input)
  const withText = put(h, cue(990, 2540, "Only on this machine"))
  assert.ok(!buildPrompt(withText, input).includes("Only on this machine"))
  const { history, skipped } = applyProposals(withText, plan)
  assert.equal(skipped, 0)
  assert.deepEqual(view(history), [cue(990, 1040, "Only on this machine")])
  assert.equal(history.present.captions, withText.present.captions)
  assert.equal(undo(history).present, withText.present)
})

test("one undo per import, edit or deletion, no step for unchanged text, both stacks persist", () => {
  const h = fresh()
  assert.deepEqual(view(restoreHistory(serializeHistory(h), 10_000)), [])
  assert.equal(put(h), h)
  const added = put(h, cue(0, 50), cue(50, 100))
  assert.deepEqual(view(added), [cue(0, 50), cue(50, 100)])
  const edited = put(added, cue(0, 50, "A"), cue(50, 100))
  const cleared = put(edited)
  assert.equal(cleared.past.length, 3)
  assert.deepEqual(view(cleared), [])
  const back = undo(cleared)
  assert.equal(put(back, cue(50, 100), cue(0, 50, "A")), back)
  const json = serializeHistory(back)
  const restored = restoreHistory(json, 10_000)
  assert.deepEqual(restored, back)
  assert.deepEqual(view(undo(restored)), view(added))
  assert.deepEqual(view(redo(restored)), [])
  for (const select of [(x: MixHistory) => x.present, (x: MixHistory) => x.past[1], (x: MixHistory) => x.future[0]]) {
    const saved = JSON.parse(json)
    select(saved).captions = [cue(0, 10_001)]
    assert.throws(() => restoreHistory(JSON.stringify(saved), 10_000))
  }
  const trimmed = JSON.parse(json)
  trimmed.present.segments[0].startMs = 30
  assert.throws(() => restoreHistory(JSON.stringify(trimmed), 10_000))
})

test("validate source time, plain Unicode text, structure and overlaps before committing", () => {
  const h = fresh()
  const valid = cue(0, 34, "🎬".repeat(120))
  assert.deepEqual(view(put(h, valid)), [valid])
  for (const captions of [
    null, {}, [null], [cue(0, 33)], [cue(-1, 50)], [cue(1.5, 50)], [cue(NaN, 50)],
    [cue(0, Infinity)], [cue(0, 10001)], [cue(0, 90), cue(89, 200)], [{ ...valid, extra: true }],
    ...["", " ", "a\tb", "a\nb", "\u0000", "\u0085", "\u202e", "\ud800", "A".repeat(121)].map(t => [cue(0, 100, t)]),
  ]) assert.throws(() => apply(h, [{ type: "captions", captions } as Operation], "Invalid"))
  assert.deepEqual(h, fresh())
})

test("a full history of 128 maximum-length captions still restores after 100 edits", () => {
  const captions = Array.from({ length: 128 }, (_, i) => cue(i * 70, i * 70 + 70, "🎬".repeat(120)))
  let h = put(fresh(), ...captions)
  for (let i = 0; i < 100; i++) {
    h = apply(h, [{ type: "sound", sound: { gain: i / 100, fadeInMs: 0, fadeOutMs: 0 } }], "Sound")
  }
  const restored = restoreHistory(serializeHistory(h), 10_000)
  assert.equal(restored.past.length, 100)
  assert.deepEqual(restored.past[0].captions, captions)
  assert.deepEqual(view(restored), captions)
})

test("short surviving fragments and the 513th mounted cue reject an entire edit without truncation", () => {
  const h = put(init(300000,"youtube"), cue(0, 100))
  assert.throws(() => apply(h, [{ type: "cut", startMs: 33, endMs: 100 }], "Cut"), /short_video_caption/)
  assert.deepEqual(view(apply(h, [{ type: "cut", startMs: 34, endMs: 100 }], "Cut")), [cue(0, 34)])
  const full = Array.from({ length: 512 }, (_, i) => cue(i * 70, i * 70 + 70, String(i)))
  assert.throws(() => put(h, ...full, cue(37000, 37100)))
  const split = apply(put(h, ...full), [{ type: "split", id: "s0", atMs: 35 }], "Split")
  const before = serializeHistory(split)
  assert.throws(() => apply(split, [
    { type: "variant", variant: defaultVariant("tiktok") },
    { type: "move", id: "s35", toIndex: 0 },
  ], "Move"), /too_many_video_captions/)
  assert.equal(serializeHistory(split), before)
  assert.deepEqual(view(split), full)
})

test("SRT handles BOM, CRLF and multiple lines, rejects invalid imports as a whole", () => {
  const block = "1\r\n00:00:01,000 --> 00:00:02,100\r\nSalut,\r\nAna!"
  const srt = "\ufeff" + block + "\r\n\r\n2\r\n00:00:02,100 --> 00:00:03,000\r\nPa!"
  const cues = parseSrt(srt)
  assert.deepEqual(cues, [cue(1000, 2100, "Salut, Ana!"), cue(2100, 3000, "Pa!")])
  const cut = apply(fresh(), [{ type: "cut", startMs: 0, endMs: 1500 }], "Cut")
  assert.deepEqual(view(put(cut, ...cues)), [cue(0, 600, "Salut, Ana!"), cue(600, 1500, "Pa!")])
  for (const bad of ["", "abc", block + "\n\n" + block, block + "\n" + block, srt + "\n\n3",
    srt.replace("03,000", "60,000"), srt.replace("03,000", "02,101"), srt.replace("Pa!", "a".repeat(121)),
  ]) assert.throws(() => parseSrt(bad))
})
