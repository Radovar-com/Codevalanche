import { registerRepositoryImportResolution } from "./sessionTestHelpers.mts"
import type { CodevalancheChatModelOption } from "../../app/studio/_components/CodevalancheStudioModelPicker"
import type { StudioChatPromptDraft } from "../../app/studio/_state/studioReducer.ts"

registerRepositoryImportResolution()

const { createAgentChatSubmitAdmissionActions } = await import("../../app/studio/_components/containers/agentChatSubmitAdmissionActions.ts")
export const { createAgentChatSubmitEntryActions } = await import("../../app/studio/_components/containers/agentChatSubmitEntryActions.ts")
export const { createAgentChatFollowUpQueueActions } = await import("../../app/studio/_components/containers/agentChatFollowUpQueueActions.ts")
const { createStudioActiveRunRegistry, createStudioRunAuthorityFence } = await import("../../app/studio/_components/containers/useStudioRunController.ts")
const { createAgentChatMaterializingDrafts } = await import("../../app/studio/_components/containers/agentChatMaterializingFollowUp.ts")
const { createAgentChatCommittedFollowUpDoors } = await import("../../app/studio/_components/containers/agentChatMaterializingFollowUp.ts")
const { createAgentChatAdmissionCancelLatch } = await import("../../app/studio/_components/containers/agentChatRunReceipts.ts")
const { createAgentChatFailedSendRetryMarkers } = await import("../../app/studio/_components/containers/agentChatFailedSendRetryMarker.ts")
const { createInitialStudioChatState } = await import("../../app/studio/_state/studioChatSlice.ts")

export type AgentChatSubmitAdmissionPorts = Parameters<typeof createAgentChatSubmitAdmissionActions>[0]
export type AgentChatSubmitEntryPorts = Parameters<typeof createAgentChatSubmitEntryActions>[0]
export type AgentChatFollowUpPorts = Parameters<typeof createAgentChatFollowUpQueueActions>[0]

/** Complete production ports: changes to admission's required dependencies fail compilation here. */
export function createAgentChatSubmitFixture(options: {
  context?: ReturnType<AgentChatSubmitAdmissionPorts["getActiveRunContext"]>
  model?: CodevalancheChatModelOption | null
  ports?: Partial<AgentChatSubmitAdmissionPorts>
  entry?: Partial<AgentChatSubmitEntryPorts>
  followUp?: Partial<AgentChatFollowUpPorts>
} = {}) {
  const context = options.context ?? { workspaceId: "ws", conversationId: "conv", conversationKey: "ws:conv", selectedPath: null, projectContext: null }
  const authority = { workspaceId: context.workspaceId, conversationKey: context.conversationKey,
    modelAuthorityIdentity: "tenant:user:ws", modelAuthorityEpoch: "epoch_fixture" }
  const latestModelAuthorityIdentityRef = options.ports?.latestModelAuthorityIdentityRef ?? { current: authority.modelAuthorityIdentity }
  const latestModelAuthoritySurfaceRef = options.ports?.latestModelAuthoritySurfaceRef ?? { current: authority }
  const activeConversationKeyRef = options.ports?.activeConversationKeyRef ?? { current: context.conversationKey }
  const setError: AgentChatSubmitAdmissionPorts["input"]["setError"] = options.ports?.input?.setError ?? (() => undefined)
  const fence = createStudioRunAuthorityFence({
    ...authority, activeConversationKey: context.conversationKey, isActiveConversationChatStateCurrent: true,
    readBoundConversationKey: () => activeConversationKeyRef.current,
    readBoundModelAuthorityIdentity: () => latestModelAuthorityIdentityRef.current,
    readBoundModelAuthorityEpoch: () => latestModelAuthoritySurfaceRef.current.modelAuthorityEpoch,
    readLatestModelAuthorityIdentity: () => latestModelAuthorityIdentityRef.current,
    readCurrentAuthority: () => latestModelAuthoritySurfaceRef.current,
    continuationControllers: new Map(), setError,
  })
  const draft: StudioChatPromptDraft = {
    id: "fixture_draft", conversationId: context.conversationId, body: "Synthetic prompt",
    createdAt: "2026-09-30T00:00:00.000Z", attachments: [], modelId: options.model?.id ?? "codex:fixture-model",
    modelChoice: options.model?.modelChoice ?? { driverId: "codex", modelId: "fixture-model", connectionId: "fixture-account" as NonNullable<StudioChatPromptDraft["modelChoice"]>["connectionId"], harnessId: "codex" },
    reasoningEffort: "medium", mode: "write",
  }
  const chat = options.entry?.chat ?? createInitialStudioChatState({
    chatModelOptions: options.model ? [options.model] : [], selectedChatModelId: draft.modelId, attachmentBatchId: "batch_fixture",
  })
  const ports: AgentChatSubmitAdmissionPorts = {
    input: { conversationId: context.conversationId, setError, selectedWorkspace: {
      id: context.workspaceId, tenantId: "tenant", ownerId: "user", name: "Fixture workspace", slug: "fixture-workspace",
      templateId: "general_code_project", brief: null, fidelityMode: "close", intakeCreatedAt: null,
      createdAt: "2026-09-30T00:00:00.000Z", updatedAt: "2026-09-30T00:00:00.000Z", rootDir: "C:/synthetic/ws",
      gitInitialized: false, latestCommitSha: null, projectContextId: null,
    } },
    router: { push: () => undefined, replace: () => undefined, refresh: () => undefined },
    isSubmittingRef: { current: new Map() },
    admissionCancelLatchRef: { current: createAgentChatAdmissionCancelLatch() },
    setSubmissionPresentation: () => undefined,
    materializingDraftsRef: { current: createAgentChatMaterializingDrafts() },
    activeStudioRunRegistry: createStudioActiveRunRegistry(),
    adoptActiveRunContext: () => undefined, getActiveRunContext: () => context,
    activeConversationKeyRef, dispatchChatActionForConversation: () => undefined,
    getConversationChatState: options.followUp?.getConversationChatState ?? (() => chat),
    latestModelAuthorityIdentityRef, latestModelAuthoritySurfaceRef,
    captureCurrentModelAuthorityTicket: fence.captureCurrentModelAuthorityTicket,
    isModelAuthorityTicketCurrent: fence.isModelAuthorityTicketCurrent,
    isRunModelAuthorityCurrent: fence.isRunModelAuthorityCurrent,
    runWithCurrentModelAuthority: fence.runWithCurrentModelAuthority,
    beginModelAuthorityContinuation: fence.beginModelAuthorityContinuation,
    patchActiveComposerDraft: () => undefined,
    createRunPresentationScope: () => ({ setError, setToast: () => undefined }),
    materializeDraftConversationForSubmit: async (submitted) => ({ draft: submitted, runContext: context }),
    restoreSubmittedDraftToComposer: () => undefined,
    returnDetachedDraftToNewTask: () => undefined,
    runCodevalancheDesktopAgentProtocolDraft: async () => undefined,
    ...options.ports,
  }
  const actions = createAgentChatSubmitAdmissionActions(ports)
  const unusedQueueOperation = async (): Promise<never> => { throw new Error("Unexpected queue transport call") }
  const followUpPorts: AgentChatFollowUpPorts = {
    input: ports.input, activeConversationKey: context.conversationKey, activeConversationKeyRef: ports.activeConversationKeyRef,
    chatInputRef: { current: null }, getConversationChatState: () => chat, agentChatRunActivity: { isRunning: chat.isRunningAgent },
    isEditingQueuedPrompt: () => false, dispatchChatActionForConversation: ports.dispatchChatActionForConversation,
    patchActiveComposerDraft: ports.patchActiveComposerDraft, patchStoredComposerDraft: () => undefined,
    failedSendRetryMarkersRef: { current: createAgentChatFailedSendRetryMarkers() },
    unconfirmedFollowUpsRef: { current: new Map() },
    isSubmittingRef: ports.isSubmittingRef, queueHandOverChainRef: { current: new Map() },
    handleQueueAgentPrompt: unusedQueueOperation,
    queueAuthority: { refresh: unusedQueueOperation, applyObservedSnapshot: () => "published", pause: unusedQueueOperation, resume: unusedQueueOperation, resumeHeld: unusedQueueOperation,
      captureExpectation: () => null, changeWaitingMessage: unusedQueueOperation, enqueue: unusedQueueOperation, editByPromptId: unusedQueueOperation,
      removeByPromptId: unusedQueueOperation, promoteByPromptId: unusedQueueOperation, retryByPromptId: unusedQueueOperation,
      moveByPromptId: unusedQueueOperation, clear: unusedQueueOperation, steerQueuedPromptByPromptId: unusedQueueOperation,
      resendQueuedSteerByPromptId: unusedQueueOperation, discardQueuedSteerByPromptId: unusedQueueOperation,
      claimHeadForSend: unusedQueueOperation, importLegacy: unusedQueueOperation },
    setStudioFeedbackToast: () => undefined, modelAuthorityIdentity: authority.modelAuthorityIdentity,
    latestModelAuthorityIdentityRef: ports.latestModelAuthorityIdentityRef,
    committedFollowUpDoorsRef: { current: createAgentChatCommittedFollowUpDoors() },
    ...options.followUp,
  }
  const followUpActions = createAgentChatFollowUpQueueActions(followUpPorts)
  const entryPorts: AgentChatSubmitEntryPorts = {
    input: ports.input, selectedHarnessId: options.model?.modelChoice?.harnessId ?? "codex",
    nativePermission: options.model?.modelChoice?.harnessId === "claude-code"
      ? { contractId: "claude-code", value: "default", native: { permissionMode: "default" } }
      : { contractId: "codex", value: ":workspace", native: { permissions: ":workspace" } },
    permissionDiscovery: { catalog: null, vocabulary: null, status: "ready", policyReady: true,
      isPolicyCurrent: () => true, retry: () => undefined },
    captureCurrentModelAuthorityTicket: ports.captureCurrentModelAuthorityTicket, isModelAuthorityTicketCurrent: ports.isModelAuthorityTicketCurrent,
    materializingDraftsRef: ports.materializingDraftsRef, activeConversationKey: context.conversationKey,
    chatInputRef: followUpPorts.chatInputRef, chat, ...followUpActions,
    isSubmittingRef: ports.isSubmittingRef,
    annotationChips: { chips: [] }, submitAnnotatedComposerTurn: unusedQueueOperation,
    agentChatRunActivity: followUpPorts.agentChatRunActivity,
    dispatch: (action) => ports.dispatchChatActionForConversation(context.conversationKey, action),
    patchActiveComposerDraft: ports.patchActiveComposerDraft, pendingSteerAttemptRef: { current: new Map() },
    steerRunningAgent: unusedQueueOperation, setStudioFeedbackToast: followUpPorts.setStudioFeedbackToast,
    followUpCapability: { steerSupported: true, effectiveBehavior: "queue", unsupportedReason: null },
    activeStudioRunRegistry: ports.activeStudioRunRegistry, desktopAgentProjection: null,
    readQueuedPrompts: () => followUpPorts.getConversationChatState(context.conversationKey).queuedPrompts, queueHandOverChainRef: followUpPorts.queueHandOverChainRef,
    failedSendRetryMarkersRef: followUpPorts.failedSendRetryMarkersRef,
    resolveChatModelSelectionForSubmit: () => ({ chat, selectedChatModel: options.model ?? null,
      selectedModelChoice: draft.modelChoice, selectedChatModelIntelligence: "medium" }),
    getActiveComposerDraftWorkspaceRevision: () => "rev_fixture", composerDraftRef: { current: null },
    primeSubmittedTurnAutoFollow: () => undefined, submitDraftAfterPermission: actions.submitDraftAfterPermission,
    cancelSubmittedTurnAutoFollow: () => undefined, ...options.entry,
  }
  return { ports, draft, actions, entryPorts, followUpPorts,
    entryActions: createAgentChatSubmitEntryActions(entryPorts), followUpActions }
}
