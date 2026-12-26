import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheDesktopLocalAiImportRequestBody,
  validateCodevalancheDesktopLocalAiImportPath,
} from "../../app/studio/settings/_components/codevalancheDesktopLocalAiSectionHelpers.ts"

test("a model path pasted from Windows' Copy as path is imported, quotes and all", () => {
  const pasted = ' "C:\\Models\\My model (1).gguf" '
  assert.deepEqual(validateCodevalancheDesktopLocalAiImportPath(pasted), { ok: true, sourcePath: "C:\\Models\\My model (1).gguf" })
  assert.equal(buildCodevalancheDesktopLocalAiImportRequestBody(pasted).sourcePath, "C:\\Models\\My model (1).gguf")
  assert.equal(validateCodevalancheDesktopLocalAiImportPath("C:\\Models\\plain.gguf").ok, true)
  assert.equal(validateCodevalancheDesktopLocalAiImportPath('"C:\\Models\\notes.txt"').ok, false)
  assert.equal(validateCodevalancheDesktopLocalAiImportPath('""').ok, false)
})
