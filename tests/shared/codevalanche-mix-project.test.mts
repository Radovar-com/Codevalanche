import assert from "node:assert/strict"
import test from "node:test"
import { importLegacyProject } from "../../app/studio/_components/video/projectCodec.ts"
import { projectStore } from "../../app/studio/_components/video/storage.ts"
import { decodeEdit, encodeEdit } from "../../app/studio/_components/video/projectCodec.ts"
import { apply, init, redo, serializeHistory, undo } from "../../lib/desktop/video/model.ts"

const file = new File(["sample"], "sample.mp4", { type: "video/mp4" })
const history = apply(init(6000, "youtube"), [{ type: "split", id: "s0", atMs: 2000 }], "Split")
const input = { file, history, marker: 0, activePlatform: "youtube" as const }

test("Mix V2 preserves demo styling and cursor paths across saved Undo and Redo", () => {
  const demo = {
    title: "Test", zoom: true, background: "Iris" as const, preset: "Tech Bold" as const,
    clicks: [{ timeMs: 100, x: 0.4, y: 0.2, path: [{ dt: 200, x: 0.1, y: 0.3 }] }],
  }
  const styled = apply(history, [{ type: "demo", demo }], "Style")
  const changed = apply(styled, [{ type: "demo", demo: { ...demo, background: "Slate" } }], "Backdrop")
  const saved = undo(changed)
  const edit = encodeEdit({ ...input, history: saved })
  const wire = JSON.parse(edit.history)
  assert.equal(wire.version, 2)
  assert.deepEqual(wire.clickSets, [demo.clicks])
  const restored = decodeEdit(edit, 6000).history
  assert.deepEqual(restored.present.demo, demo)
  assert.deepEqual(redo(restored).present.demo, changed.present.demo)
  assert.deepEqual(undo(restored).present, history.present)
  assert.deepEqual(redo(undo(restored)).present.demo, demo)
  wire.clickSets[0][0].path[0].dt = 7000
  assert.throws(() => decodeEdit({ ...edit, history: JSON.stringify(wire) }, 6000))
})

test("legacy import is explicit, detached, and never opens a database or reads the source", () => {
  const raw = JSON.stringify({ history: serializeHistory(history) })
  const recovered = importLegacyProject(raw, file, 6000)
  assert.equal(recovered.id, undefined)
  assert.deepEqual(recovered, input)
  assert.notEqual(recovered.history.source, history.source)
  assert.throws(() => importLegacyProject(raw, file, 5000))
  assert.throws(() => importLegacyProject(JSON.stringify({ history: "{}", version: 3 }), file, 6000))
})

test("invalid inputs and cancellation reject before touching storage", async () => {
  assert.throws(() => projectStore(" "), /mix_project_scope/)
  const store = projectStore("one")
  const id = crypto.randomUUID()
  const signal = AbortSignal.abort()
  for (const operation of [
    store.list(signal), store.save(input, signal), store.open(id, signal),
    store.rename(id, 1, "new", signal), store.remove(id, 1, signal),
  ]) await assert.rejects(operation, { name: "AbortError" })
  await assert.rejects(store.open("bad"), /mix_project_corrupt/)
  await assert.rejects(store.save({ ...input, marker: 6000 }), /mix_project_corrupt/)
  await assert.rejects(store.save({ ...input, activePlatform: "tiktok" }), /mix_project_corrupt/)
  await assert.rejects(store.save({ ...input, name: " " }), /mix_project_name/)
  await assert.rejects(store.save({ ...input, file: new File([], "empty") }), /mix_project_source/)
})
