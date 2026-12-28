import assert from "node:assert/strict"
import test from "node:test"
import { draftContinuityModelProvenanceScope, draftContinuityModelProvenanceSource } from "./helpers/draftContinuityModelProvenance.mts"
import { createInitialStudioChatState, reduceStudioChat } from "../app/studio/_state/studioChatSlice.ts"
import { buildAgentChatSubmitDraftPlan } from "../app/studio/_components/containers/agentChatSubmitDraftPlan.ts"
import { projectQueueSnapshotToRunPromptState } from "../app/studio/_components/containers/agentChatQueueClientModel.ts"
import { hydrateConversationChatState } from "../app/studio/_components/containers/studioConversationChatState.ts"

const choice = { kind: "agent_default", connectionId: "cvconn_65487525-1420-43ac-8bc3-909a53dad001", driverId: "codex", harnessId: "codex" } as const
const exactChoice = { connectionId: choice.connectionId, driverId: "codex", modelId: "gpt-5.6-sol", harnessId: "codex" }
const option = { id: "codex:gpt-5.6-sol", label: "GPT-5.6-Sol", provider: "codex", modelChoice: exactChoice, harnessAvailability: [{ harnessId: "codex", executable: true }] }
const draft = { id: "default-draft", conversationId: "conversation", body: "Keep these exact words", createdAt: "2026-10-21T00:00:00.000Z", attachments: [], workspaceRevision: "workspace-revision", modelChoice: choice, reasoningEffort: null, mode: "write" } as const

test("actual chat reducer selects typed native default without a model-ID property and restores exact selection explicitly", () => {
  let state = { chat: createInitialStudioChatState({ selectedChatModelId: option.id, chatModelOptions: [option] as never }) } as never
  state = reduceStudioChat(state, { type: "chat/setSelectedRunModelChoice", choice } as never) as never
  assert.deepEqual((state as any)?.chat.selectedChatRunChoice, choice)
  assert.equal(Object.hasOwn((state as any).chat, "selectedChatModelId"), false)
  state = reduceStudioChat(state, { type: "chat/setSelectedModelId", modelId: option.id }) as never
  assert.equal((state as any).chat.selectedChatModelId, option.id)
  assert.equal(Object.hasOwn((state as any).chat, "selectedChatRunChoice"), false)
})

test("returning to a saved default conversation retains its model-less arm against another exact chat state",()=>{
  const {selectedChatModelId:_id,...base}=createInitialStudioChatState()
  const saved={...base,selectedChatRunChoice:choice}
  const restored=hydrateConversationChatState(saved as never,createInitialStudioChatState({selectedChatModelId:option.id}))
  assert.deepEqual(restored.selectedChatRunChoice,choice);assert.equal(Object.hasOwn(restored,"selectedChatModelId"),false)
})

test("incoming catalog metadata and settings publication cannot replace an explicit default intent", () => {
  const { selectedChatModelId: _old, ...base } = createInitialStudioChatState({ selectedChatModelId: option.id })
  let state = { chat: { ...base, selectedChatRunChoice: structuredClone(choice) } } as never
  for (const type of ["chat/adoptModelCatalogPresentation", "chat/setModelDiscovery"]) {
    state = reduceStudioChat(state, { type, models: [{ ...option, modelChoice: { ...exactChoice, connectionId: "other-account" } }], status: "live", fallbackReason: null, defaultModelId: option.id } as never) as never
    assert.deepEqual((state as any).chat.selectedChatRunChoice, choice)
    assert.equal(Object.hasOwn((state as any).chat, "selectedChatModelId"), false)
  }
})

test("actual composer submit plan produces a default draft with no fake/empty/exact ID and Automatic option omission", () => {
  const plan = buildAgentChatSubmitDraftPlan({ chat: { agentPrompt: draft.body, attachmentBatchId: "empty-batch", chatModelOptions: [option], isRunningAgent: false, pendingChatAttachments: [], selectedChatRunChoice: choice },
    buildDraftId: () => draft.id, now: () => draft.createdAt, conversationId: draft.conversationId, desktopModeEnabled: true, activeWorkspaceRevision: draft.workspaceRevision,
    selectedChatModel: null, selectedModelChoice: choice, selectedChatModelIntelligence: null } as never)
  assert.equal(plan.kind, "ready")
  if (plan.kind !== "ready") return
  assert.deepEqual(plan.draft.modelChoice, choice)
  assert.equal(Object.hasOwn(plan.draft, "modelId"), false)
  assert.equal(Object.hasOwn(plan.draft, "selectedModelId"), false)
  assert.equal(plan.draft.reasoningEffort, null)
  assert.equal(Object.hasOwn(plan.draft, "nativeParameter"), false)
})

test("actual queue UI projection retains typed default rows as runnable drafts without a pseudo model ID", () => {
  const projected = projectQueueSnapshotToRunPromptState({ workspaceId: "workspace", conversationId: "conversation", queueGeneration: "generation", sequence: 1, claims: [],
    rows: [{ rowId: "row", revision: 1, snapshotSha256: "a".repeat(64), actor: "fixture", createdAt: draft.createdAt, updatedAt: draft.createdAt, idempotencyKey: "fixture", payload: draft }] } as never)
  assert.equal(projected.prompts.length, 1)
  assert.deepEqual(projected.prompts[0].modelChoice, choice)
  assert.equal(Object.hasOwn(projected.prompts[0], "modelId"), false)
  assert.equal(projected.prompts[0].queueDelivery.state, "queued")
  assert.equal(projected.blockedDefaultRows.length, 0)
})

test("the existing exact composer plan keeps its exact model/account/harness fields", () => {
  const plan = buildAgentChatSubmitDraftPlan({ chat: { agentPrompt: draft.body, attachmentBatchId: "empty-batch", chatModelOptions: [option], isRunningAgent: false, pendingChatAttachments: [], selectedChatModelId: option.id },
    buildDraftId: () => draft.id, now: () => draft.createdAt, desktopModeEnabled: true, selectedChatModel: option, selectedModelChoice: exactChoice, selectedChatModelIntelligence: null } as never)
  assert.equal(plan.kind, "ready")
  if (plan.kind !== "ready") return
  assert.equal(plan.draft.modelId, option.id)
  assert.deepEqual(plan.draft.modelChoice, exactChoice)
  assert.equal(Object.hasOwn(plan.draft, "selectedChatRunChoice"), false)
})

test("an explicitly captured exact UUID/source remains immutable when the same model is republished for account B", () => {
  const captured = { ...exactChoice, options: { nativeSourceRef: "ns1_" + "a".repeat(64) } }
  let state = { chat: createInitialStudioChatState({ chatModelOptions: [option] as never }) } as never
  state = reduceStudioChat(state, { type: "chat/setSelectedRunModelChoice", choice: captured, modelId: option.id } as never) as never
  const accountB = { ...option, modelChoice: { ...captured, connectionId: "cvconn_65487525-1420-43ac-8bc3-909a53dad002", options: { nativeSourceRef: "ns1_" + "b".repeat(64) } } }
  state = reduceStudioChat(state, { type: "chat/setModelDiscovery", models: [accountB], status: "live", fallbackReason: null, defaultModelId: option.id } as never) as never
  assert.deepEqual((state as any).chat.selectedChatModelChoice, captured)
  const plan = buildAgentChatSubmitDraftPlan({ chat: { ...(state as any).chat, agentPrompt: draft.body },
    buildDraftId: () => draft.id, now: () => draft.createdAt, desktopModeEnabled: true, selectedChatModel: accountB,
    selectedModelChoice: captured, selectedChatModelIntelligence: null } as never)
  assert.equal(plan.kind, "ready")
  if (plan.kind === "ready") assert.deepEqual(plan.draft.modelChoice, captured)
})


// The legacy preference goes through the real lifecycle and client. A current
// Send returns its receipt and terminal event in the same HTTP response.
async function sendRestoredDefault(draft: unknown) {
  const { runAgentChatDesktopProtocolLifecycle } = await import("../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts")
  const { createStudioActiveRunRegistry } = await import("../app/studio/_components/containers/useStudioRunController.ts")
  const { startCodevalancheAgentStudioExternalRun } = await import("../lib/agent/codevalancheAgentStudioClient.ts")
  const { createEmptyCodevalancheChatKernelState: createEmptyCodevalancheAgentRunState } = await import("../lib/agent/codevalancheAgentRunStateHelpers.ts")
  const { studioRunsPath, studioSendFrame, studioSendReceipt, studioSendResponse } = await import("./_helpers/codevalancheStudioSendFixture.mts")
  const requests: { url: string; body: any }[] = [], errors: unknown[] = []
  const runId = "run_saved_default"
  const fetchImpl = async (url: string, init?: Parameters<typeof studioSendReceipt>[0]) => {
    const body = JSON.parse(init?.body ?? "{}")
    requests.push({ url, body })
    assert.equal(url, studioRunsPath)
    const state = { ...createEmptyCodevalancheAgentRunState(), runId, status: "running" as const }
    const event = { v: 1, runId, payloadV: 1, ts: "2026-10-21T00:00:00.000Z" }
    return studioSendResponse([
      studioSendFrame("send_receipt", studioSendReceipt(init, runId, state)),
      studioSendFrame("agent_event", { ...event, seq: 1, kind: "run.started",
        payload: { actor: { id: "fixture", kind: "local_user" }, workspace: body.workspace, permissionSnapshot: [] } }),
      studioSendFrame("agent_event", { ...event, seq: 2, kind: "run.finished", payload: {} }),
      studioSendFrame("final_response", { requestId: "fixture-end", runId, ok: true, headSeq: 2,
        state: { ...state, status: "finished" }, finalText: "Done" }),
    ].join(""))
  }
  await runAgentChatDesktopProtocolLifecycle({
    draft, runContext: { workspaceId: "workspace", conversationId: "conversation", conversationKey: "workspace:conversation", projectContext: null },
    workspaceRoot: "C:/fixture-workspace", workspaceName: "Fixture", activeRunKind: "native_full", activeStudioRunRegistry: createStudioActiveRunRegistry(),
    authoritySignal: new AbortController().signal, isModelAuthorityCurrent: () => true,
    getConversationChatState: () => ({ localEntries: [], queuedPrompts: [] }), dispatchChatActionForConversation() {},
    clearSubmittedComposerDraft() {}, setError: (value: unknown) => errors.push(value), setStudioFeedbackToast() {}, setDesktopAgentProjection() {},
    abortAgentRunIfContextStale: () => false, throwIfAgentRunContextStale() {}, isAgentRunContextCurrent: () => true, isAbortError: () => false,
    handleStreamEvent: () => null, checkpointLocalChatEntries() {}, clearCheckpointLocalChatEntries() {}, clearSubmittedLocalChatAttachments() {},
    removeTransientLocalChatEntries() {}, restoreSubmittedDraftToComposer() {}, persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => true,
    routerRefresh() {}, notifyRunCompleted: async () => {}, notifyRunFailed: async () => {}, writeDesktopAgentRunId() {}, refreshDesktopAgentRunHistory() {},
    isCodexOrClaudeModel: () => true, readCodevalancheDesktopRateLimitNotice: async () => null, reportRunOutcome() {},
    startExternalRun: (input: Parameters<typeof startCodevalancheAgentStudioExternalRun>[0]) =>
      startCodevalancheAgentStudioExternalRun({ ...input, fetchImpl }),
  } as never)
  return { requests, errors }
}

test("A5 an old saved conversation or global default reaches actual submit and HTTP run input without typed migration", async () => {
  const { registerRepositoryImportResolution } = await import("./_helpers/sessionTestHelpers.mts")
  registerRepositoryImportResolution()
  const { resolveStudioModelPreference } = await import("../lib/codevalanche/studio/studioUiStateDocument.ts")
  const { resolveCodevalancheStudioModelSelection } = await import("../app/studio/_components/codevalancheStudioResolvedModelSelection.ts")
  for (const [driverId, harnessId, prefix] of [["anthropic-cli", "claude-code", "claude"], ["codex", "codex", "codex"], ["gemini", "gemini-cli", "gemini"]]) {
    const legacyChoice = { connectionId: "a".repeat(32), driverId, harnessId, modelId: "codevalanche-harness-default" }
    const modelId = prefix + ":codevalanche-harness-default"
    const saved = { modelId, reasoningEffort: null }
    const model = { id: modelId, label: "Default (from the harness settings)", provider: driverId, modelChoice: legacyChoice, harnessAvailability: [{ harnessId, executable: true }] }
    for (const source of ["conversation", "app"] as const) {
      const restored = resolveStudioModelPreference(source === "conversation" ? { conversation: saved } : { app: saved })
      assert.equal(restored.preference?.modelId, modelId)
      assert.equal(resolveCodevalancheStudioModelSelection({ requestedModelId: modelId, options: [model] as never }).runnable, true, "actual Send readiness accepts the saved default")
      let state = { chat: createInitialStudioChatState({ chatModelOptions: [model] as never }) } as never
      state = reduceStudioChat(state, { type: "chat/setSelectedModelId", modelId: restored.preference!.modelId }) as never
      const plan = buildAgentChatSubmitDraftPlan({ chat: { ...(state as any).chat, agentPrompt: "Continue the saved default", pendingChatAttachments: [], attachmentBatchId: "none" },
        buildDraftId: () => "legacy-saved-default", now: () => "2026-10-21T00:00:00.000Z", conversationId: "conversation", desktopModeEnabled: true,
        selectedChatModel: model, selectedModelChoice: legacyChoice, selectedChatModelIntelligence: null } as never)
      assert.equal(plan.kind, "ready", driverId + ":" + source)
      if (plan.kind !== "ready") continue
      const result = await sendRestoredDefault(plan.draft)
      // One send carries the run's engine and its tool input together (the start + input pair is gone).
      assert.equal(result.requests.length, 1, driverId + ":" + source + ":" + JSON.stringify(result.errors))
      const { engine, send } = result.requests[0].body
      assert.deepEqual(engine.modelChoice, legacyChoice)
      assert.deepEqual(send.toolInput.modelChoice, legacyChoice)
      assert.equal(send.toolInput.selectedModelId, modelId)
      assert.equal(send.toolInput.workspaceRoot, "C:/fixture-workspace", "the run starts in the project's own folder")
    }
  }
})


test("A5 actual historical draft restore keeps a valid prior binding and blocks a foreign account without rewriting saved bytes", async () => {
  const fs = await import("node:fs/promises"), ts = await import("typescript")
  const { normalizeStoredComposerRunDraft } = await import("../app/studio/_components/containers/studioComposerDraftStorage.ts")
  const { CodevalancheModelChoiceSchema } = await import("../lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts")
  const { isCodevalancheHarnessDefaultModelId } = await import("../lib/ai/codevalancheHarnessDefaultModel.ts")
  const { resolveCodevalancheStudioModelSelection } = await import("../app/studio/_components/codevalancheStudioResolvedModelSelection.ts")
  const { isAgentChatRunChoiceAvailable } = await import("../app/studio/_components/containers/agentChatNativeDefaultSelection.ts")
  const source = await fs.readFile(new URL("../app/studio/_components/containers/useAgentChatDraftContinuity.ts", import.meta.url), "utf8")
  const tree = ts.createSourceFile("continuity.ts", source, ts.ScriptTarget.Latest, true)
  let effect = ""
  const visit = (node: import("typescript").Node) => {
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) && node.expression.expression.getText(tree) === "useEffect" && node.getText(tree).includes("const storedRunDraft = readStoredComposerRunDraftState")) effect = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree); assert.ok(effect)
  const modelId = "codex:codevalanche-harness-default", connectionId = "a".repeat(32)
  const historical = { body: "Unsent historical words", references: ["file://readme.md"], attachments: [], attachmentBatchId: "historical-batch", modelId,
    modelChoice: { connectionId, driverId: "codex", harnessId: "codex", modelId: "codevalanche-harness-default" }, mode: "write", workspaceRevision: "rev", updatedAt: "2026-10-21T00:00:00.000Z", reasoningEffort: null }
  const stored = normalizeStoredComposerRunDraft(historical, "rev")!
  assert.equal(stored.kind, "legacy_unresolved")
  const before = JSON.stringify(stored)
  for (const foreign of [false, true]) {
    const selectedChoice = { ...historical.modelChoice, connectionId: foreign ? "b".repeat(32) : connectionId }
    const model = { id: modelId, label: "Saved Default", provider: "codex", modelChoice: selectedChoice, harnessAvailability: [{ harnessId: "codex", executable: true }] }
    const chat: any = { chatModelOptions: [model], selectedChatModelId: modelId, agentPrompt: "", pendingChatAttachments: [], attachmentBatchId: "old", isRunningAgent: false }
    const local = { current: false }, composer = { current: null }
    const scope: Record<string, unknown> = { ...draftContinuityModelProvenanceScope(),
      useEffect: (body: () => void) => body(), isActiveConversationChatStateCurrent: true, buildCodevalancheWorkspaceRevisionToken: () => "rev",
      input: { selectedWorkspace: { id: "workspace" }, conversationId: "conversation", conversation: { modelId }, composerDraftStorageSubject: { tenantId: "fixture", userId: "fixture" } },
      chat, readStoredComposerRunDraftState: () => stored, locallyRestoredComposerModelRef: local, composerDraftRef: composer,
      dispatch: (action: any) => { if (action.type === "chat/setSelectedModelId") chat.selectedChatModelId = action.modelId; if (action.type === "chat/setPrompt") chat.agentPrompt = action.prompt },
      activeConversationKey: "workspace:conversation", modelAuthorityIdentity: "fixture", terminalDefaultChatModelId: modelId,
      CodevalancheModelChoiceSchema, isCodevalancheHarnessDefaultModelId, resolveCodevalancheStudioModelSelection, isAgentChatRunChoiceAvailable,
      CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID: "codevalanche-harness-default", classifyCodevalancheModelSelection: (await import("../lib/ai/codevalancheProviderContracts.ts")).classifyCodevalancheModelSelection,
      isCodevalancheAgentDefaultRunChoice: (value: any) => value?.kind === "agent_default", readStoredAppModelPreference: () => ({ modelId, reasoningEffort: null }),
      writeStoredComposerRunDraftState: () => assert.fail("historical draft bytes must not be rewritten"),
    }
    new Function(...Object.keys(scope), await draftContinuityModelProvenanceSource() + "\n" + ts.transpileModule(effect, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(...Object.values(scope))
    assert.equal(chat.agentPrompt, historical.body)
    assert.equal(JSON.stringify(stored), before)
    const readiness = resolveCodevalancheStudioModelSelection({ requestedModelId: chat.selectedChatModelId, options: [model] as never })
    assert.equal(readiness.runnable, !foreign)
    assert.equal(local.current, foreign, "only the unresolved foreign binding prevents account fallback")
    assert.equal(composer.current, null)
    const plan = buildAgentChatSubmitDraftPlan({ chat, buildDraftId: () => "historical", now: () => historical.updatedAt, desktopModeEnabled: true,
      selectedChatModel: foreign ? null : model, selectedModelChoice: foreign ? undefined : selectedChoice, selectedChatModelIntelligence: null } as never)
    assert.equal(plan.kind, foreign ? "error" : "ready")
    if (plan.kind === "error") assert.ok(plan.message.key)
  }
})
