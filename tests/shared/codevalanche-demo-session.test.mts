import assert from "node:assert/strict"
import test from "node:test"
import { projectStore } from "../../app/studio/_components/video/storage.ts"
import { recordedHistory } from "../../lib/desktop/video/demo.ts"
import { apply, init, redo, restoreHistory, serializeHistory, undo } from "../../lib/desktop/video/model.ts"

const ms = 300_000
const clicks = Array.from({ length: 3000 }, (_, i) => ({
  timeMs: i * 100, x: (i % 1177) / 1177, y: (i % 817) / 817,
}))
const demo = { title: "Demonstrație", zoom: true, clicks, post: "Pașii mei" }
const captions = Array.from({ length: 300 }, (_, i) => {
  const startMs = 1000 * i
  const words = ["Pașii", "pentru", "un", "proiect", String(i)].map((text, j) => ({
    startMs: startMs + 200 * j, endMs: startMs + 200 * (j + 1), text,
  }))
  return { startMs, endMs: startMs + 1000, text: words.map(w => w.text).join(" "), words }
})

test("five-minute demo shares 3000 clicks and timed cues across 100 edits, undo and redo", () => {
  let h = recordedHistory(ms, { status: "ready", approximate: false, captions, demo }, [], "Prepare")
  h = apply(h, [{ type: "cut", startMs: 2000, endMs: 4000 }], "Cut")
  h = apply(h, [{ type: "move", id: "s4000", toIndex: 0 }], "Move")
  h = apply(h, [{ type: "demo", demo: { ...demo, title: "Titlul", zoom: false } }], "Title")
  h = apply(h, [{ type: "captions", captions: captions.slice(1) }], "Captions")
  for (let i = 0; i < 95; i++) {
    h = apply(h, [{ type: "sound", sound: { gain: i / 100, fadeInMs: 150, fadeOutMs: 300 } }], "Gain " + i)
  }
  h = undo(undo(h))
  assert.equal(h.past.length + h.future.length, 100)
  const serialized = serializeHistory(h)
  const saved = JSON.parse(serialized)
  assert.equal(saved.version, 2)
  assert.equal(saved.clickSets.length, 1)
  assert.equal(saved.cues.length, 300)
  assert.ok(serialized.length < 600_000)
  const restored = restoreHistory(serialized, ms)
  assert.deepEqual(restored, h)
  assert.notEqual(restored.source, h.source)
  assert.equal(restored.present.demo?.clicks, restored.past[1].demo?.clicks)
  assert.equal(restored.present.captions?.[0], restored.past[1].captions?.[1])
  assert.deepEqual(redo(restored).present, redo(h).present)
  assert.deepEqual(undo(restored).present, undo(h).present)
  assert.equal(serializeHistory(restored), serialized)
})

test("v1 stays unchanged without demos, legacy demos and future-only demos reopen", () => {
  const h = apply(init(ms, "youtube"), [{ type: "captions", captions }], "Words")
  const legacy = (history: typeof h) => JSON.stringify({ version: 1, ...history, source: undefined })
  assert.equal(serializeHistory(h), legacy(h))
  const old = apply(h, [{ type: "demo", demo }], "Record")
  assert.deepEqual(restoreHistory(legacy(old), ms), old)
  const encoded = serializeHistory(undo(old))
  assert.equal(JSON.parse(encoded).version, 2)
  assert.deepEqual(redo(restoreHistory(encoded, ms)).present, old.present)
  assert.equal(serializeHistory(h), legacy(h))
})

test("v2 rejects invalid references, overlaps, corrupt clicks and invalid word timing", () => {
  const h = recordedHistory(ms, { status: "ready", approximate: false, captions, demo }, [], "Record")
  const encoded = serializeHistory(h)
  for (const change of [
    { present: { ...JSON.parse(encoded).present, demo: { ...demo, clicks: 1 } } },
    { present: { ...JSON.parse(encoded).present, captions: [0, 0] } },
    { present: { ...JSON.parse(encoded).present, captions: ["0"] } },
    { clickSets: [[{ timeMs: 0, x: 2, y: 0 }]] },
    { cues: [{ ...captions[0], words: [] }, ...captions.slice(1)] },
    { version: 3 },
  ]) assert.throws(() => restoreHistory(JSON.stringify({ ...JSON.parse(encoded), ...change }), ms))
})

test("oversized histories fail before being saved", () => {
  let h = init(ms, "youtube")
  for (let i = 0; i < 32; i++) {
    const changed = [{ ...clicks[0], x: i / 32 }, ...clicks.slice(1)]
    h = apply(h, [{ type: "demo", demo: { ...demo, clicks: changed } }], "Click")
  }
  assert.throws(() => serializeHistory(h), /video_history_too_large/)
  assert.equal(h.past.length, 32)
})

test("new project identity uses a UUID without scanning the source before storage", async t => {
  const file = new File([new Uint8Array(1024 * 1024)], "demo.mp4", { type: "video/mp4" })
  const reads = (["slice", "arrayBuffer", "bytes", "stream", "text"] as const).map(method => t.mock.method(file, method))
  const uuid = t.mock.method(crypto, "randomUUID")
  // Stop at the IDB boundary. A real save can hand a Blob to IDB without reading its bytes.
  const previous = Object.getOwnPropertyDescriptor(globalThis, "indexedDB")
  const boundary = new Error("reached IndexedDB")
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, get() { throw boundary } })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "indexedDB", previous)
    else Reflect.deleteProperty(globalThis, "indexedDB")
  })
  const store = projectStore("studio")
  const input = { file, history: init(ms, "youtube"), marker: 0, activePlatform: "youtube" as const }
  await assert.rejects(store.save(input, AbortSignal.abort()), { name: "AbortError" })
  assert.equal(uuid.mock.callCount(), 0)
  await assert.rejects(store.save(input), error => error === boundary)
  assert.equal(uuid.mock.callCount(), 1)
  for (const read of reads) assert.equal(read.mock.callCount(), 0)
})
