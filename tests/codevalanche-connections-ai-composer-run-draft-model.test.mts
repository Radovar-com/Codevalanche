import assert from "node:assert/strict"
import test from "node:test"
const module = await import("../app/studio/_components/containers/studioComposerRunDraftModel.ts").catch(() => null)
const choice = { kind: "agent_default", connectionId: "cvconn_65487525-1420-43ac-8bc3-909a53dad001", driverId: "codex", harnessId: "codex" } as const
const exact = { connectionId: choice.connectionId, driverId: "codex", harnessId: "codex", modelId: "gpt-5.6-sol", options: { nativeSourceRef: "ns1_" + "a".repeat(64) } }
const content = { body: "Unsent words", attachments: [], attachmentBatchId: "batch", workspaceRevision: "revision", reasoningEffort: null, mode: "write" as const }
function build() {
  assert.equal(typeof module?.buildStudioChatComposerRunDraft, "function")
  return module!.buildStudioChatComposerRunDraft({ ...content, modelChoice: choice })
}

test("live native draft construction and content edits never create a model-ID property", () => {
  const draft = build()
  assert.deepEqual(draft.modelChoice, choice)
  assert.equal(Object.hasOwn(draft, "modelId"), false)
  const edited = module!.patchStudioChatComposerRunDraft({ draft, patch: { body: "Changed words" } })
  assert.equal(edited.body, "Changed words"); assert.deepEqual(edited.modelChoice, choice)
  assert.equal(Object.hasOwn(edited, "modelId"), false)
})

test("explicit live default/exact transitions preserve source proof and advance their shared selection clock", () => {
  const draft = build()
  draft.updatedAt = "2099-01-01T00:00:00.000Z"
  const pickedExact = module!.patchStudioChatComposerRunDraft({ draft, patch: { modelId: "codex:gpt-5.6-sol", modelChoice: exact } })
  assert.equal(pickedExact.modelId, "codex:gpt-5.6-sol"); assert.deepEqual(pickedExact.modelChoice, exact)
  assert.ok(Date.parse(pickedExact.updatedAt) > Date.parse(draft.updatedAt))
  const pickedDefault = module!.patchStudioChatComposerRunDraft({ draft: pickedExact, patch: { modelChoice: choice, reasoningEffort: null } })
  assert.equal(Object.hasOwn(pickedDefault, "modelId"), false); assert.deepEqual(pickedDefault.modelChoice, choice)
  assert.ok(Date.parse(pickedDefault.updatedAt) > Date.parse(pickedExact.updatedAt))
})

test("mixed or own-undefined default identity is refused rather than repaired during live draft patch", () => {
  const draft = build()
  assert.throws(() => module!.patchStudioChatComposerRunDraft({ draft, patch: { modelChoice: choice, modelId: undefined } as never }))
  assert.throws(() => module!.buildStudioChatComposerRunDraft({ ...content, modelChoice: choice, modelId: "codex:conflict" } as never))
  assert.equal(Object.hasOwn(draft, "modelId"), false)
})
