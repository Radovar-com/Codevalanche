import assert from "node:assert/strict"
import test from "node:test"
import { createAgentCopyEditorFixture } from "../_helpers/codevalancheAgentCopyEditorFixture.mts"

test("the editor follows the copy its file was read from, and only that one", async () => {
  const editor = createAgentCopyEditorFixture()
  editor.open("agent")
  editor.requests.length = 0
  editor.project[editor.path] = "changed in the project"
  editor.copies.second![editor.path] = "changed by another agent"
  assert.equal((await editor.poll()).text, "same")
  assert.deepEqual(editor.requests, [{ method: "GET", copy: "agent", path: "files/status" }], "another folder's change reads nothing again")
  editor.copies.agent![editor.path] = "changed by the agent"
  assert.deepEqual(await editor.poll(), { text: "changed by the agent", dirty: false, conflict: null })
  assert.equal(editor.open("ordinary").text, "changed in the project")
  editor.project[editor.path] = "changed again"
  assert.equal((await editor.poll()).text, "changed again")
  editor.close()
})

test("a file deleted in one copy is told there only, and unsaved text stays", async () => {
  const editor = createAgentCopyEditorFixture()
  editor.copies.agent![editor.path] = undefined
  assert.equal((await editor.poll()).conflict, null, "the project still has it")
  editor.copies.agent![editor.path] = "same"
  editor.open("agent")
  editor.type("half a sentence")
  editor.copies.agent![editor.path] = undefined
  assert.deepEqual(await editor.poll(), { text: "half a sentence", dirty: true, conflict: "external_delete" })
  editor.close()
})

test("an answer about another copy that arrives late changes nothing", async () => {
  const editor = createAgentCopyEditorFixture()
  editor.open("agent")
  editor.copies.agent![editor.path] = "changed by the agent"
  const late = editor.poll()
  editor.open("ordinary")
  await late
  assert.deepEqual(editor.look(), { text: "same", dirty: false, conflict: null })
  editor.close()
})

test("a copy removed or made while its file is open brings the right folder, with the unsaved text beside it", async () => {
  const editor = createAgentCopyEditorFixture()
  editor.open("agent")
  editor.type("typed in the copy")
  editor.project[editor.path] = "merged"
  editor.copies.agent = undefined
  assert.deepEqual(await editor.poll(), { text: "typed in the copy", dirty: true, conflict: "external_edit" })
  assert.deepEqual(await editor.resolve("reload_theirs"), { text: "merged", dirty: false, conflict: null })
  editor.copies.agent = { [editor.path]: "a new copy" }
  assert.deepEqual(await editor.poll(), { text: "a new copy", dirty: false, conflict: null })
  editor.close()
})
