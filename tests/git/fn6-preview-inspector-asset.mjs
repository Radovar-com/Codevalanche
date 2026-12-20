// Build-time conservation check. No Node runtime is needed by native previews.
import assert from "node:assert/strict"
import { readFile, writeFile } from "node:fs/promises"
import {
  buildCodevalanchePreviewInspectorDetailsScript,
  buildCodevalanchePreviewInspectorOverlayScript,
} from "../../lib/codevalanche/workspace/workspacePreviewInspector.ts"
import { buildCodevalanchePreviewInspectorCaptureScript } from "../../lib/codevalanche/workspace/workspacePreviewInspectorCapture.ts"
import { buildCodevalanchePreviewInspectorDiagnosticsScript } from "../../lib/codevalanche/workspace/workspacePreviewInspectorDiagnostics.ts"

const directory = new URL("../../desktop/native/rust/codevalanche-workspace-preview/src/", import.meta.url)
const header = "// Conserved page-side inspector from workspacePreviewInspector.ts; regenerate with tests/git/fn6-preview-inspector-asset.mjs --write.\n"
async function conserve(file, source) {
  const target = new URL(file, directory)
  if (process.argv.includes("--write")) await writeFile(target, source)
  else assert.equal((await readFile(target, "utf8")).replace(/\r\n/gu, "\n"), source, file)
}

let native = buildCodevalanchePreviewInspectorOverlayScript()
for (const [part, source] of [
  ["capture", buildCodevalanchePreviewInspectorCaptureScript()],
  ["details", buildCodevalanchePreviewInspectorDetailsScript()],
]) {
  assert.equal(native.split(source).length, 2, `the inspector inserts ${part} once`)
  native = native.replace(source, `/* @preview-${part} */`)
  await conserve(`inspector_${part}.js`, source)
}
const runtime = buildCodevalanchePreviewInspectorDiagnosticsScript()
assert.equal(native.split(runtime).length, 2, "the inspector inserts the shared diagnostics runtime once")
native = native.replace(runtime, "\n  /* @preview-diagnostics-runtime */\n")
await conserve("inspector.js", header + native + "\n")
