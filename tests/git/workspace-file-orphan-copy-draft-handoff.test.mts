import assert from "node:assert/strict"
import test from "node:test"
import { hasAgentHandoffDirtyEditors } from "../../app/studio/_components/agentHandoffDirtyEditors.ts"
import { createAgentCopyEditorFixture } from "../_helpers/codevalancheAgentCopyEditorFixture.mts"

test("text left in a removed agent's copy does not hold another conversation's handoff for good", () => {
  const editor = createAgentCopyEditorFixture()
  editor.open("agent")
  editor.type("typed in the copy")
  // The agent's conversation and its copy are deleted.
  editor.copies.agent = undefined
  assert.deepEqual(editor.open("ordinary"), { text: "same", dirty: false, conflict: null }, "nothing unsaved is on screen")
  editor.close()
  const keys = [...editor.storage.keys()]
  const storage = { length: keys.length, key: (at: number) => keys[at] ?? null, getItem: (key: string) => editor.storage.get(key) ?? null }
  assert.equal(hasAgentHandoffDirtyEditors("ws", storage, "ordinary"), false)
  assert.equal(hasAgentHandoffDirtyEditors("ws", storage, "agent"), true, "the copy's own conversation still waits for it")
})
