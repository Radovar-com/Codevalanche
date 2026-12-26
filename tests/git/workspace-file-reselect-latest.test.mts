import assert from "node:assert/strict"
import test from "node:test"
import { createAgentCopyEditorFixture } from "../_helpers/codevalancheAgentCopyEditorFixture.mts"

test("a click on the file already open keeps its latest text and reads it once more", async () => {
  const editor = createAgentCopyEditorFixture()
  editor.project[editor.path] = "changed outside"
  assert.equal((await editor.poll()).text, "changed outside")
  editor.requests.length = 0
  assert.deepEqual(await editor.click(), { text: "changed outside", dirty: false, conflict: null })
  assert.deepEqual(editor.requests, [{ method: "GET", copy: null, path: "files" }])
  editor.project[editor.path] = "changed since the last look"
  assert.equal((await editor.click()).text, "changed since the last look")
  editor.close()
})

test("the discard a click asks for goes back to the latest text, not to the one the file was opened with", async () => {
  const editor = createAgentCopyEditorFixture()
  editor.project[editor.path] = "changed outside"
  await editor.poll()
  editor.type("half a sentence")
  const waiting = editor.click()
  assert.equal(editor.look().text, "half a sentence", "nothing is lost before the answer")
  editor.show().discardConfirmation.onConfirm()
  await waiting
  assert.deepEqual(editor.look(), { text: "changed outside", dirty: false, conflict: null })
  assert.equal(editor.storage.size, 0)
  editor.close()
})
