// SOL-24n 0013: a Send the composer's rule refuses names its reason, so Send
// either sends, queues visibly, or says why not (1.1.74.15: a message to the
// Coordinator stayed in the box with the model list reloading and no word).
import assert from "node:assert/strict"
import test from "node:test"

import { explainCodevalancheStudioComposerSubmitBlock } from "../../app/studio/_components/codevalancheStudioComposerSubmitGate.ts"

const ready = {
  promptText: "Hi", readOnlyReason: null, hasWorkspace: true, hasRunnableModel: true, nativePermissionReady: true,
  isSubmittingPrompt: false, isRunningAgent: false, hasUploadingAttachments: false, hasReadyAttachment: false,
  blockingNotice: null, modelsLoading: false, modelReason: null,
}

test("SOL-24n 0013: nothing to explain when Send can go or has nothing to send", () => {
  assert.equal(explainCodevalancheStudioComposerSubmitBlock(ready), null)
  assert.equal(explainCodevalancheStudioComposerSubmitBlock({ ...ready, promptText: "  ", hasRunnableModel: false }), null)
  // A send in progress and a running turn show their own state.
  assert.equal(explainCodevalancheStudioComposerSubmitBlock({ ...ready, isSubmittingPrompt: true }), null)
  assert.equal(explainCodevalancheStudioComposerSubmitBlock({ ...ready, isRunningAgent: true }), null)
})

test("SOL-24n 0013: a refused Send names its reason", () => {
  assert.deepEqual(explainCodevalancheStudioComposerSubmitBlock({ ...ready, hasRunnableModel: false, modelsLoading: true, modelReason: "x" }),
    { kind: "message", key: "studio.composer.submit.modelsLoading", wait: true })
  assert.deepEqual(explainCodevalancheStudioComposerSubmitBlock({ ...ready, hasRunnableModel: false, modelReason: "GPT is not signed in." }),
    { kind: "text", text: "GPT is not signed in." })
  assert.deepEqual(explainCodevalancheStudioComposerSubmitBlock({ ...ready, hasRunnableModel: false }),
    { kind: "message", key: "studio.composer.submit.chooseModel" })
  assert.deepEqual(explainCodevalancheStudioComposerSubmitBlock({ ...ready, nativePermissionReady: false, modelReason: "Reading modes" }),
    { kind: "text", text: "Reading modes" })
  assert.deepEqual(explainCodevalancheStudioComposerSubmitBlock({ ...ready, hasUploadingAttachments: true }),
    { kind: "message", key: "studio.composer.submit.waitForUploads", wait: true })
  assert.deepEqual(explainCodevalancheStudioComposerSubmitBlock({ ...ready, readOnlyReason: "Archived" }), { kind: "text", text: "Archived" })
  assert.deepEqual(explainCodevalancheStudioComposerSubmitBlock({ ...ready, blockingNotice: "Bad ref" }), { kind: "text", text: "Bad ref" })
})

test("SOL-24n 0015: only what passes by itself holds the Send", () => {
  // The permission modes being read again: held, and the band's words kept for later.
  assert.deepEqual(explainCodevalancheStudioComposerSubmitBlock({ ...ready, nativePermissionReady: false, modelReason: "Reading modes", permissionChecking: true }),
    { kind: "text", text: "Reading modes", wait: true })
  // A failed read, or a model that cannot run, is a refusal: never held.
  assert.equal(explainCodevalancheStudioComposerSubmitBlock({ ...ready, nativePermissionReady: false, modelReason: "Unavailable", permissionChecking: false })?.wait, undefined)
  assert.equal(explainCodevalancheStudioComposerSubmitBlock({ ...ready, hasRunnableModel: false, nativePermissionReady: false, modelReason: "Not signed in", permissionChecking: true })?.wait, undefined)
  assert.equal(explainCodevalancheStudioComposerSubmitBlock({ ...ready, hasUploadingAttachments: true })?.wait, true, "a file still uploading passes by itself")
  assert.equal(explainCodevalancheStudioComposerSubmitBlock({ ...ready, readOnlyReason: "Archived", modelsLoading: true })?.wait, undefined)
})
