import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const base = "../../app/studio/_components/containers/"
const { createAgentChatPreviewAnnotationActions } = await import(base + "agentChatPreviewAnnotationActions.ts")
const { noteAgentChatLeavingEdit } = await import(base + "useAgentChatNewTaskBox.ts")
const { consumePendingLeavingComposerCarry, writePendingLeavingComposerCarry } = await import(base + "agentChatLeavingComposerCarry.ts")

const modelChoice = { connectionId: "60b96aa1-0000-4000-8000-000000000000", driverId: "anthropic",
  modelId: "claude-sonnet-5", harnessId: "claude-code" }

for (const queue of [true, false]) for (const admitted of [true, false]) {
  test("Fix sends only its own words, queue=" + queue + ", admitted=" + admitted, async () => {
    const draft = { agentPrompt: "Unsent personal draft", attachmentBatchId: "personal-batch",
      pendingChatAttachments: [{ localId: "personal", id: "own-file", status: "ready", batchId: "personal-batch", fileName: "draft.txt" }] }
    const original = structuredClone(draft)
    const sent: any[] = [], edited: unknown[] = []
    const key = "workspace:chat"
    const actions = createAgentChatPreviewAnnotationActions({
      input: { conversationId: "chat", setError: () => {} }, chat: draft,
      selectedHarnessId: "claude-code", nativePermission: { contractId: "claude-code", value: "acceptEdits", native: { permissionMode: "acceptEdits" } },
      permissionDiscovery: { isPolicyCurrent: () => true }, nativePermissionAdmission: { read: () => "admitted" },
      captureCurrentModelAuthorityTicket: () => ({ ticket: 1 }),
      resolveChatModelSelectionForSubmit: () => ({
        chat: { selectedChatModelId: "anthropic:claude-sonnet-5" }, selectedChatModel: { modelChoice },
        selectedModelChoice: modelChoice, selectedChatModelIntelligence: "high",
      }),
      activeStudioRunRegistry: { isActive: () => false, hasBlocking: () => false },
      activeConversationKey: key, agentChatRunActivity: { isRunning: false },
      getActiveComposerDraftWorkspaceRevision: () => "r1",
      uploadTransientChatAttachmentFile: () => assert.fail("Fix cannot upload a personal file"),
      getActiveRunContext: () => ({ workspaceId: "workspace", conversationId: "chat", conversationKey: key }),
      dispatch: (action: unknown) => edited.push(action), readQueuedPrompts: () => [],
      queueAuthority: { enqueue: async (draft: unknown) => { sent.push({ draft }); return admitted } },
      runWithCurrentModelAuthority: (_: unknown, run: () => boolean) => ({ started: true, value: run() }),
      runMaterializedChatDraft: (entry: unknown) => { sent.push(entry); return admitted },
      patchActiveComposerDraft: (entry: unknown) => edited.push(entry),
    })
    const result = await actions.handleSubmitPreviewEvidencePrompt("Fix CI", [], undefined, { queue })
    assert.equal(result.accepted, admitted)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].draft.body, "Fix CI")
    assert.deepEqual(sent[0].draft.attachments, [])
    assert.doesNotMatch(JSON.stringify(sent), /Unsent personal draft|personal-batch|own-file|draft\.txt/u)
    if (!queue) assert.equal(sent[0].runContext.preservedDraftConversationId, "chat")
    assert.deepEqual(draft, original)
    assert.deepEqual(edited, [])
  })
}

test("a worker or side panel edit cannot replace the main chat's pending transfer", t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { value: { location: { search: "?workspaceId=w&conversationId=b" } }, configurable: true })
  t.after(() => {
    writePendingLeavingComposerCarry(null)
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor)
    else Reflect.deleteProperty(globalThis, "window")
  })
  const input = { selectedWorkspace: { id: "w" }, conversationId: "a" }
  const opened = { workspaceId: "w", conversationId: "b" }
  noteAgentChatLeavingEdit(input, false, "was", "was main")
  noteAgentChatLeavingEdit({ ...input, conversationId: "worker", preserveConversationModelChoice: true }, false, "", "worker")
  noteAgentChatLeavingEdit({ ...input, conversationId: "side", sideChatModelSource: {} }, false, "", "side")
  const delivered = consumePendingLeavingComposerCarry(opened, "", Date.now())
  assert.deepEqual(delivered, { body: "main", source: { workspaceId: "w", conversationId: "a" }, sourceBody: "was" })
  assert.equal(consumePendingLeavingComposerCarry(opened, "", Date.now()), null)
})
