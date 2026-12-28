import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { readCodevalancheStudioProjectSetup, writeCodevalancheStudioProjectSetup } =
  await import("../../app/studio/_components/codevalancheStudioProjectKind.ts")
const { isStudioDurableRendererPreferenceKey } = await import("../../lib/codevalanche/studio/studioUiStateDocument.ts")

const KEY = "codevalanche-studio:project-kinds:v1"

function openWindow(saved?: string) {
  const rows = new Map(saved === undefined ? [] : [[KEY, saved]])
  const localStorage = { getItem: (key: string) => rows.get(key) ?? null, setItem: (key: string, value: string) => { rows.set(key, value) } }
  Object.defineProperty(globalThis, "window", { configurable: true, value: Object.assign(new EventTarget(), { localStorage }) })
  return rows
}

test("a project made before the choice existed has no kind", t => {
  t.after(() => { Reflect.deleteProperty(globalThis, "window") })
  openWindow()
  assert.equal(readCodevalancheStudioProjectSetup("old"), null)
  assert.equal(readCodevalancheStudioProjectSetup(null), null)
})

test("a kind and its tools are kept for that project only", t => {
  t.after(() => { Reflect.deleteProperty(globalThis, "window") })
  openWindow()
  assert.equal(writeCodevalancheStudioProjectSetup("a", { kind: "empty", tools: ["files", "video"] }), true)
  assert.deepEqual(readCodevalancheStudioProjectSetup("a"), { kind: "empty", tools: ["files", "video"] })
  assert.equal(readCodevalancheStudioProjectSetup("b"), null)
  assert.equal(isStudioDurableRendererPreferenceKey(KEY), true, "the app keeps it for the next start")
})

test("a kind from a newer version is ignored here and survives a write", t => {
  t.after(() => { Reflect.deleteProperty(globalThis, "window") })
  const rows = openWindow(JSON.stringify({ later: { kind: "music", tools: ["mixer"] }, game: { kind: "game", tools: ["game", "mixer"] }, plain: { kind: "code" } }))
  assert.equal(readCodevalancheStudioProjectSetup("later"), null)
  assert.deepEqual(readCodevalancheStudioProjectSetup("game"), { kind: "game", tools: ["game"] })
  assert.deepEqual(readCodevalancheStudioProjectSetup("plain")?.tools, ["files", "changes", "terminal", "browser"])
  writeCodevalancheStudioProjectSetup("new", { kind: "video", tools: ["files", "video"] })
  assert.deepEqual(JSON.parse(rows.get(KEY) ?? "{}").later, { kind: "music", tools: ["mixer"] })
})
