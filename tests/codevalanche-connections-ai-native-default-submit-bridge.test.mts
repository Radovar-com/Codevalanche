import "./_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "./_helpers/sessionTestHelpers.mts"
import { runNativeDefaultTransportFixture } from "./_helpers/codevalancheNativeDefaultTransportFixture.mts"
import { buildAgentChatSubmitDraftPlan } from "../app/studio/_components/containers/agentChatSubmitDraftPlan.ts"
import { createStudioActiveRunRegistry } from "../app/studio/_components/containers/useStudioRunController.ts"
import { createAgentChatAdmissionCancelLatch } from "../app/studio/_components/containers/agentChatRunReceipts.ts"
import { buildStudioChatComposerRunDraft } from "../app/studio/_components/containers/studioComposerRunDraftModel.ts"
import { buildAgentChatSubmittedDraftRestoreDecision } from "../app/studio/_components/containers/agentChatSubmittedDraftRestore.ts"
registerRepositoryImportResolution()
const { createAgentChatSubmitAdmissionActions } = await import("../app/studio/_components/containers/agentChatSubmitAdmissionActions.ts")
const { materializeAgentChatDraftConversationForSubmit } = await import("../app/studio/_components/containers/agentChatDraftConversationMaterialization.ts")

const choice = { kind: "agent_default", connectionId: "cvconn_65487525-1420-43ac-8bc3-909a53dad001", driverId: "codex", harnessId: "codex" } as const
const context = { workspaceId: "workspace", conversationId: "conversation", conversationKey: "workspace:conversation", projectContext: null }
const ticket = { conversationKey: context.conversationKey, workspaceId: context.workspaceId, modelAuthorityIdentity: "profile" }
function bridge() {
  const errors: unknown[] = [], restored: unknown[] = [], seen: any[] = [], running: Promise<unknown>[] = []
  const ports: any = {
    input: { selectedWorkspace: { id: "workspace", rootDir: "C:/fixture-workspace", name: "Fixture" }, conversationId: "conversation", setError: (message: unknown) => errors.push(message) },
    router: { push() {}, refresh() {} }, isSubmittingRef: { current: new Map() }, admissionCancelLatchRef: { current: createAgentChatAdmissionCancelLatch() },
    setSubmissionPresentation() {}, materializingDraftsRef: { current: { get: () => null, open: () => { throw new Error("not a New task fixture") } } },
    activeStudioRunRegistry: createStudioActiveRunRegistry(), adoptActiveRunContext() {}, getActiveRunContext: () => context,
    activeConversationKeyRef: { current: context.conversationKey }, dispatchChatActionForConversation() {}, getConversationChatState: () => ({ pendingPrompt: null }),
    latestModelAuthorityIdentityRef: { current: "profile" }, latestModelAuthoritySurfaceRef: { current: ticket },
    captureCurrentModelAuthorityTicket: () => ticket, isModelAuthorityTicketCurrent: () => true, isRunModelAuthorityCurrent: () => true,
    runWithCurrentModelAuthority: (_ticket: unknown, work: () => unknown) => ({ started: true, value: work() }), beginModelAuthorityContinuation: () => ({ finish() {} }),
    patchActiveComposerDraft() {}, createRunPresentationScope: () => ({ setError: (message: unknown) => errors.push(message) }),
    materializeDraftConversationForSubmit: (draft: unknown) => materializeAgentChatDraftConversationForSubmit({ draft, workspaceId: "workspace", getActiveRunContext: () => context } as never),
    restoreSubmittedDraftToComposer: (draft: unknown) => restored.push(draft),
    runCodevalancheDesktopAgentProtocolDraft: (draft: unknown) => {
      seen.push(structuredClone(draft)); const run = runNativeDefaultTransportFixture(draft); running.push(run); return run.then(() => {})
    },
  }
  return { actions: createAgentChatSubmitAdmissionActions(ports), errors, restored, seen, running }
}
function defaultPlan() {
  return buildAgentChatSubmitDraftPlan({ chat: { agentPrompt: "Run the chosen native default", attachmentBatchId: "batch", chatModelOptions: [], isRunningAgent: false, pendingChatAttachments: [], selectedChatRunChoice: choice },
    conversationId: "conversation", activeWorkspaceRevision: "revision", buildDraftId: () => "draft-default", now: () => "2026-10-21T00:00:00.000Z", desktopModeEnabled: true,
    selectedChatModel: null, selectedModelChoice: choice, selectedChatModelIntelligence: null } as never)
}

test("actual default submit plan crosses admission and materialized route into real model-less desktop transport", async () => {
  const plan = defaultPlan(), f = bridge()
  assert.equal(plan.kind, "ready"); if (plan.kind !== "ready") return
  const admitted = await f.actions.submitDraftAfterPermission({ draft: plan.draft, submittedModel: null, isPermissionPolicyCurrent: () => true, modelAuthorityTicket: ticket } as never)
  assert.equal(admitted, true, JSON.stringify(f.errors))
  const results: any[] = await Promise.all(f.running)
  assert.equal(f.seen.length, 1); assert.deepEqual(f.seen[0].modelChoice, choice); assert.equal(Object.hasOwn(f.seen[0], "modelId"), false)
  // One request carries the start and the tool input. The fixture leaves it unanswered, so the second
  // only asks the engine whether it took this message; the message itself is posted once.
  assert.deepEqual(results[0].requests.map((request: any) => request.url), ["/api/codevalanche-desktop/agent/runs", "/api/codevalanche-desktop/agent/admissions/receipt"])
  const { engine, send } = results[0].requests[0].body
  assert.deepEqual(send.toolInput.modelChoice, choice); assert.deepEqual(engine.modelChoice, choice)
  assert.equal(Object.hasOwn(send.toolInput, "selectedModelId"), false); assert.equal(Object.hasOwn(engine, "selectedModelId"), false)
  assert.deepEqual(f.restored, [])
})

test("actual submit admission preserves exact transport and refuses a contradictory default/explicit-model pair", async () => {
  const plan = defaultPlan(); assert.equal(plan.kind, "ready"); if (plan.kind !== "ready") return
  const f = bridge()
  const exact = { ...plan.draft, modelId: "codex:gpt-5.6-sol", modelChoice: { connectionId: choice.connectionId, driverId: "codex", harnessId: "codex", modelId: "gpt-5.6-sol" } }
  assert.equal(await f.actions.submitDraftAfterPermission({ draft: exact, submittedModelId: exact.modelId, submittedModel: null, isPermissionPolicyCurrent: () => true, modelAuthorityTicket: ticket } as never), true)
  const results: any[] = await Promise.all(f.running)
  assert.equal(results[0].requests[0].body.send.toolInput.selectedModelId, exact.modelId)
  const invalid = bridge()
  assert.equal(await invalid.actions.submitDraftAfterPermission({ draft: plan.draft, submittedModelId: exact.modelId, submittedModel: null, isPermissionPolicyCurrent: () => true, modelAuthorityTicket: ticket } as never), false)
  assert.deepEqual(invalid.seen, []); assert.equal(invalid.restored.length, 1)
})

test("actual New-task materialization posts and saves the same typed default preference without an own model ID", async () => {
  const plan = defaultPlan(); assert.equal(plan.kind, "ready"); if (plan.kind !== "ready") return
  const requests: any[] = [], saved: any[] = [], errors: unknown[] = []
  const result = await materializeAgentChatDraftConversationForSubmit({ draft: { ...plan.draft, conversationId: "draft-new" }, workspaceId: "workspace", currentAttachmentBatchId: "batch",
    fetchImpl: async (_url: unknown, init: any) => { requests.push(JSON.parse(init.body)); return new Response(JSON.stringify({ conversation: { id: "created-conversation" } })) },
    getActiveRunContext: () => ({ ...context, conversationId: "draft-new", conversationKey: "workspace:draft-new" }),
    buildComposerDraftFromCurrentChat: (patch: object) => buildStudioChatComposerRunDraft({ body: "", modelChoice: choice, attachments: [], attachmentBatchId: "batch", mode: "write", reasoningEffort: null, ...patch } as never),
    writeStoredComposerDraftState: (_workspace: unknown, _conversation: unknown, value: unknown) => saved.push(value),
    dispatchDraftConversationPromptCleared() {}, patchActiveComposerDraft() {}, clearDraftConversationComposerState() {}, setError: (error: unknown) => errors.push(error),
  } as never)
  assert.ok(result, JSON.stringify(errors))
  assert.deepEqual(requests[0].modelPreference, { modelChoice: choice, reasoningEffort: null })
  for (const value of [requests[0], result.draft, saved[0]]) assert.equal(Object.hasOwn(value, "modelId"), false)
  assert.deepEqual(saved[0].modelChoice, choice); assert.deepEqual(result.draft.modelChoice, choice)
})

test("a refused native default restores its captured choice without an own model-id field", () => {
  const plan = defaultPlan(); assert.equal(plan.kind, "ready"); if (plan.kind !== "ready") return
  const restored = buildAgentChatSubmittedDraftRestoreDecision({ draft: plan.draft, runContext: context, activeConversationKey: context.conversationKey, renderedConversationId: context.conversationId } as never)
  assert.equal(Object.hasOwn(restored.composer.patch, "modelId"), false)
  assert.deepEqual(restored.composer.patch.modelChoice, choice)
})
