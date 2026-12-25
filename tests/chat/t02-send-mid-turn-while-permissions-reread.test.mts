// T02 (probe 1.1.85.2, run #3): Send pressed in the middle of a working turn did
// nothing; the words stayed in the box. Frames of that run show why: as the turn's
// first tool started, the composer read the model list and the AI app's
// permission modes again ("Loading..." on the model picker, a spinner on
// "Bypass permissions", ~6 s). An explicit permission mode is not current while
// its catalog is re-read, so the submit entry refused the Send ("refused",
// agentChatSubmitEntryActions.ts, the permission check before the steer) and said
// nothing. Outside a turn that same window HOLDS the Send (SOL-24n 0015); during a
// turn it was not held, because the rule explained nothing for a running turn.
// Now it is held during a turn too, and leaves by itself -- once -- when the
// permission modes are back, through the same submit (steer or queue).
import assert from "node:assert/strict"
import test from "node:test"

import {
  explainCodevalancheStudioComposerSubmitBlock,
  planCodevalancheStudioComposerHeldSendRelease,
} from "../../app/studio/_components/codevalancheStudioComposerSubmitGate.ts"

const running = {
  promptText: "CONSEC-A", readOnlyReason: null, hasWorkspace: true, hasRunnableModel: true, nativePermissionReady: true,
  isSubmittingPrompt: false, isRunningAgent: true, hasUploadingAttachments: false, hasReadyAttachment: false,
  blockingNotice: null, modelsLoading: false, modelReason: null, permissionChecking: true,
}

test("T02: a mid-turn Send while the permission modes are read again is held, not dropped", () => {
  assert.equal(explainCodevalancheStudioComposerSubmitBlock({ ...running, nativePermissionReady: false })?.wait, true)
  // The model list reloading with it (the picker said "Loading..."): still held.
  assert.equal(explainCodevalancheStudioComposerSubmitBlock({
    ...running, nativePermissionReady: false, hasRunnableModel: false, modelsLoading: true,
  })?.wait, true)
  // Its words, should the wait never end, are the composer's own reason when it has one.
  assert.deepEqual(explainCodevalancheStudioComposerSubmitBlock({ ...running, nativePermissionReady: false, modelReason: "Reading modes" }),
    { kind: "text", text: "Reading modes", wait: true })
})

test("T02: a mid-turn Send that can go is never held (steer / queue as before)", () => {
  assert.equal(explainCodevalancheStudioComposerSubmitBlock(running), null)
  // A failed read is no wait; the running turn keeps its own Send (owner, 30 Oct 2026: no model refusal mid-turn).
  assert.equal(explainCodevalancheStudioComposerSubmitBlock({ ...running, nativePermissionReady: false, permissionChecking: false }), null)
  assert.equal(explainCodevalancheStudioComposerSubmitBlock({ ...running, promptText: "  " }), null)
  assert.equal(explainCodevalancheStudioComposerSubmitBlock({ ...running, nativePermissionReady: false, readOnlyReason: "Archived" }), null)
})

const held = {
  heldText: "CONSEC-A", heldConversationId: "c1", conversationId: "c1", agentPrompt: "CONSEC-A",
  canSubmitPrompt: false, isRunningAgent: true, isSubmittingPrompt: false, block: { wait: true }, heldForMs: 1_000, holdLimitMs: 20_000, choiceKept: true,
}

test("T02: a held mid-turn Send waits while the read lasts and leaves once, when it ends", () => {
  // Leaving while the read still lasts would be refused again and re-held on every render.
  assert.equal(planCodevalancheStudioComposerHeldSendRelease(held), "hold")
  assert.equal(planCodevalancheStudioComposerHeldSendRelease({ ...held, block: null }), "submit")
  // The turn ended meanwhile and Send can start a turn: it leaves as a new turn.
  assert.equal(planCodevalancheStudioComposerHeldSendRelease({ ...held, isRunningAgent: false, canSubmitPrompt: true, block: null }), "submit")
  // Other words in the box, or another conversation: that hold is over, nothing is sent.
  assert.equal(planCodevalancheStudioComposerHeldSendRelease({ ...held, agentPrompt: "CONSEC-A2", block: null }), "drop")
  assert.equal(planCodevalancheStudioComposerHeldSendRelease({ ...held, conversationId: "c2", block: null }), "drop")
  // A read that never ends says why after the wait.
  assert.equal(planCodevalancheStudioComposerHeldSendRelease({ ...held, heldForMs: 20_000 }), "explain")
})

test("SOL-24n 0015 unchanged: a Send held between turns leaves when the composer can send", () => {
  const idle = { ...held, isRunningAgent: false, block: { wait: true } }
  assert.equal(planCodevalancheStudioComposerHeldSendRelease(idle), "hold")
  assert.equal(planCodevalancheStudioComposerHeldSendRelease({ ...idle, canSubmitPrompt: true, block: null }), "submit")
  // A turn that started meanwhile (by another way) takes it too.
  assert.equal(planCodevalancheStudioComposerHeldSendRelease({ ...idle, isRunningAgent: true, block: null }), "submit")
  assert.equal(planCodevalancheStudioComposerHeldSendRelease({ ...idle, isRunningAgent: true, isSubmittingPrompt: true, block: null }), "hold")
})
