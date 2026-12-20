import assert from "node:assert/strict"
import test from "node:test"

import { mayCodevalancheVoiceModeReplaceComposer } from "../app/studio/_components/codevalancheVoiceModeComposerDraft.ts"

test("stage 5: the words a failed run put back in the composer are replaced by the next utterance", () => {
  const owner = {}
  const sent = { owner, body: "Start the build" }
  assert.equal(mayCodevalancheVoiceModeReplaceComposer("Start the build", owner, sent), true)
})

test("stage 5: text the person typed is never replaced, nor voice's words from another task", () => {
  const owner = {}
  assert.equal(mayCodevalancheVoiceModeReplaceComposer("my own note", owner, { owner, body: "Start the build" }), false)
  assert.equal(mayCodevalancheVoiceModeReplaceComposer("Start the build", owner, { owner: {}, body: "Start the build" }), false)
  assert.equal(mayCodevalancheVoiceModeReplaceComposer("anything", owner, null), false)
})

test("an empty composer is always free", () => {
  assert.equal(mayCodevalancheVoiceModeReplaceComposer("  ", {}, null), true)
})
