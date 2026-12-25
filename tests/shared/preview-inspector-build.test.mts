import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { createContext, runInContext } from "node:vm"
import {
  buildCodevalanchePreviewInspectorOverlayScript,
  CODEVALANCHE_PREVIEW_INSPECTOR_RECEIVE_KEY,
} from "../../lib/codevalanche/workspace/workspacePreviewInspector.ts"

const dir = new URL("../../desktop/native/rust/codevalanche-workspace-preview/", import.meta.url)
const read = (file: string) => readFileSync(new URL("src/" + file, dir), "utf8").replaceAll("\r\n", "\n")
const nativeTag = execFileSync(process.execPath, [fileURLToPath(new URL("inspector.mjs", dir))], { encoding: "utf8" })
const open = "<script data-codevalanchev2-preview-inspector>"
const close = "</script>"

test("the compiled preview tag matches the original proxy bytes and Studio", () => {
  const diagnostics = read("diagnostic_runtime.cjs").trimEnd().slice("module.exports = String.raw`".length, -2)
  const legacy = read("inspector.js")
    .replace("/* @preview-capture */", () => read("inspector_capture.js"))
    .replace("/* @preview-details */", () => read("inspector_details.js"))
    .replace("/* @preview-diagnostics-runtime */", () => `const installConsoleDiagnostics = (${diagnostics})(post, sanitizeText);`)
  assert.equal(nativeTag, open + legacy.replaceAll("</script", "<\\/script") + close)
  assert.equal(nativeTag.slice(nativeTag.indexOf("\n") + 1, -close.length - 1), buildCodevalanchePreviewInspectorOverlayScript())
})

test("one installation, parent-only activation, Escape and native relay", () => {
  for (const native of [true, false]) {
    const frames: string[] = []
    const post = (frame: {type: string}) => frames.push(frame.type)
    const listeners = new Map<string, Array<(event: object) => void>>()
    const parent = { postMessage: native ? () => frames.push("wrong transport") : post }
    const window = {
      parent,
      __codevalancheInspector: native ? { post } : undefined,
      addEventListener(type: string, handler: (event: object) => void) {
        listeners.set(type, [...(listeners.get(type) ?? []), handler])
      },
    }
    const context = createContext({ window, console: {}, document: { documentElement: {} } })
    const script = native ? nativeTag.slice(open.length, -close.length) : buildCodevalanchePreviewInspectorOverlayScript()
    runInContext(script, context)
    runInContext(script, context)
    const emit = (key: string, event: object) => listeners.get(key)?.forEach(listener => listener(event))
    const data = { __codevalanchev2PreviewInspector: true, type: "set_enabled", enabled: true }
    emit("message", { source: {}, data })
    emit("keydown", { key: "Escape" })
    assert.deepEqual(frames, ["ready"])
    if (native) Reflect.get(window, CODEVALANCHE_PREVIEW_INSPECTOR_RECEIVE_KEY)(data)
    else emit("message", { source: parent, data })
    emit("keydown", { key: "Escape" })
    assert.deepEqual(frames, ["ready", "selection_cleared"])
  }
})
