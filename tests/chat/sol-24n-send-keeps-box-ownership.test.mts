import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"

import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"

// SOL-24n 0034 (candidate B, D18 rounds 7/8/15/16, existing thread): every Send wrote the box's own execution
// context back into the box's draft, which counts as an edit of the box. The second click of a double-click (or
// the click after Enter) did that while the first send was starting, so the first send no longer owned the box,
// never emptied it, and the words stayed there after the answer came. A send that changes nothing in the box
// leaves the box's draft alone; a send that brings another context still records it.
const context = { additionalFolderPaths: ["C:/extra"], environment: null }

async function send(submissionContext?: object) {
  const patches: object[] = []
  const fixture = createAgentChatSubmitFixture({
    entry: {
      composerDraftRef: { current: { body: "Synthetic prompt", executionContext: context } as never },
      patchActiveComposerDraft: (patch: object) => { patches.push(patch) },
    },
  })
  await fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null, submissionContext as never)
  return patches.filter(patch => Object.prototype.hasOwnProperty.call(patch, "executionContext"))
}

test("a send whose context is the box's own does not edit the box", async () => {
  assert.deepEqual(await send(), [])
  assert.deepEqual(await send({ executionContext: { additionalFolderPaths: ["C:/extra"], environment: null } }), [], "an equal copy is the same context")
})

test("a send that brings another context still records it", async () => {
  const other = { additionalFolderPaths: ["D:/other"], environment: null }
  assert.deepEqual(await send({ executionContext: other }), [{ executionContext: other }])
})
