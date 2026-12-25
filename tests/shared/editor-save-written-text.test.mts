// A file keeps its own byte-order mark and line endings, so a save can leave
// other bytes on disk than the editor sent. The save's answer carries them, and
// the editor's own save is no longer taken for a change made outside.
import assert from "node:assert/strict"
import { test } from "node:test"

import { createInitialStudioState, studioReducer, type StudioAction } from "../../app/studio/_state/studioReducer.ts"

const SENT = "new\r\n", WRITTEN = "\uFEFFnew\r\n"

function editor(typed: string, written?: string, typedLater = "") {
  let state = createInitialStudioState({ selectedFileContent: "\uFEFFold\r\n" } as never)
  const act = (action: StudioAction) => { state = studioReducer(state, action) }
  act({ type: "fileEditor/reconcileServerFile", seq: 1, workspaceId: "w", path: "a.cs", content: "\uFEFFold\r\n" } as StudioAction)
  act({ type: "fileEditor/setCodeContent", content: typed })
  act({ type: "fileEditor/beginSave", pendingContent: SENT })
  if (typedLater) act({ type: "fileEditor/setCodeContent", content: typed + typedLater })
  act({ type: "fileEditor/markSaved", content: SENT, written } as StudioAction)
  act({ type: "fileEditor/setSaving", isSaving: false })
  act({ type: "fileEditor/reconcileServerFile", seq: 2, workspaceId: "w", path: "a.cs", content: written ?? SENT } as StudioAction)
  return state.fileEditor
}

test("words typed after a save that kept the byte-order mark raise no conflict", () => {
  const state = editor("new\n", WRITTEN, "more\n")
  assert.equal(state.conflict, null)
  assert.equal(state.codeContent, "new\nmore\n")
  assert.equal(state.baselineCodeContent, WRITTEN)
})

test("a finished save shows the file as it is on disk, with nothing left to save", () => {
  const state = editor("new\n", WRITTEN)
  assert.equal(state.conflict, null)
  assert.equal(state.codeContent, WRITTEN)
  assert.equal(state.baselineCodeContent, WRITTEN)
})

test("an ordinary save keeps the buffer and rebases on the text sent", () => {
  const state = editor("new\n", undefined, "more\n")
  assert.equal(state.conflict, null)
  assert.equal(state.codeContent, "new\nmore\n")
  assert.equal(state.baselineCodeContent, SENT)
})
