"use client"
import { useAgentChatModelCatalog } from "./useAgentChatModelCatalog.ts"
import { useStudioConversationRequestLink } from "./useStudioConversationRequestLink.ts"
import { notificationSessionScope } from "@/lib/desktop/notifications/notificationStateRead"
import { createAgentChatDesktopAgentProjectionReset, createAgentChatRunPresentationScopes, useAgentChatAnswerReadScope, useAgentChatRunRecovery } from "./useAgentChatRunRecovery"
import { createAgentChatActiveGoalEvidenceRefresh, createAgentChatGoalControlWiring } from "./agentChatGoalControlWiring"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import { useAgentChatRunObservation } from "./useAgentChatRunObservation"
import { useAgentChatContextReadingHydration } from "./useAgentChatContextReadingHydration"
import { useAgentChatLiveSettingNote } from "./useAgentChatLiveSettingNote"
import type { useAgentChatStopRunActions } from "./agentChatStopRunActions"
import { createAgentChatDesktopRunControlActions } from "./agentChatDesktopRunControlActions"
import { withAgentChatApprovalActionFeedback } from "./agentChatApprovalActionFeedback"
import { useAgentChatRunHandoff } from "./agentChatRunHandoff.ts"
import { acceptCodevalancheAgentRunStepsLiveEvent } from "../codevalancheAgentRunStepsStore"
import { useStudioAttachmentHistoryObservation } from "../codevalancheStudioAttachmentDelivery"
import { useCodevalancheDesktopAgentRunActions } from "./useCodevalancheDesktopAgentRunActions"
import { useCodevalancheStudioUiStateOverride } from "./codevalancheStudioUiStateOverride"
import { createAgentChatQueueSettlement } from "./agentChatQueueSettlement.ts"
import { useAgentChatApprovalNotification } from "./agentChatContainerHelpers"
import { createAgentChatDesktopProtocolStreamPresentation } from "./agentChatRunEventHandlers"
import { createAgentChatWorkingRunReader, resolveAgentChatRunActivity } from "./agentChatRunActivity.ts"
import { useCodevalancheRunningWorkConversationRun } from "../useCodevalancheRunningWork"
import type { useAgentChatSessionState } from "./useAgentChatSessionState"
import type { useAgentChatModelAccess } from "./useAgentChatModelAccess"
import type { useAgentChatDraftAttachments } from "./useAgentChatDraftAttachments"
import type { useAgentChatComposerQueue } from "./useAgentChatComposerQueue"

export function useAgentChatRunStream(
  input: AgentChatContainerProps,
  sessionState: ReturnType<typeof useAgentChatSessionState>,
  access: ReturnType<typeof useAgentChatModelAccess>,
  draftState: ReturnType<typeof useAgentChatDraftAttachments>,
  composer: ReturnType<typeof useAgentChatComposerQueue>,
  readHandleStopAgentRun: () => ReturnType<typeof useAgentChatStopRunActions>["handleStopAgentRun"],
) {
  const {
    router, requestSettledRunRefresh, requestProjectsActionRefresh, observeCoordinatorWorkerRun,
    coordinatorWorkerKey, dispatch, activeConversationKey, setModelAuthoritySettingsRevision,
    modelAuthoritySettingsRevisionRef, modelAuthorityIdentity, modelAuthorityEpoch, setStudioFeedbackToast,
    chatInputRef, annotationChips, steerReceipts, harnessTelemetryByConversationRef, workspaceRevisionRef,
    queueClaimLedgerRef, activeStudioRunRegistry, getActiveRunContext, isAgentRunContextRendered,
    activeConversationKeyRef, getConversationChatState, dispatchChatActionForConversation, chat,
  } = sessionState
  const {
    latestModelAuthoritySurfaceRef, captureModelAuthorityTicket, hasCurrentModelAuthority,
    isModelAuthorityTicketCurrent, isRunModelAuthorityCurrent, abortStaleModelAuthorityContinuations,
    beginModelAuthorityContinuation, selectedRunModelChoice, codevalancheFirstSurface,
    selectedChatModelIntelligence, setGoalActionPending, goalControlState, captureGoalScope,
    isGoalScopeCurrent, postGoalActionForConversation, activeGoalRef,
  } = access
  const { patchActiveComposerDraft, readComposerFollowUpAttachments } = draftState
  const { queueAuthority } = composer

  const refreshActiveGoalEvidence = createAgentChatActiveGoalEvidenceRefresh({
    input, captureModelAuthorityTicket, isModelAuthorityTicketCurrent, activeGoalRef, postGoalActionForConversation, requestSettledRunRefresh,
  })
  // Dev-only fabricated live state, selected by `?__ui=<case>`. It is applied
  // ONLY where the panel is handed its props, never inside the run actions
  // below: a fabricated projection that reached the real cancel/approve paths
  // would be issuing requests about a run that does not exist. Always null in
  // a production build.
  const linkedNativeRunId = useStudioConversationRequestLink(input.selectedWorkspace.id, input.conversationId, !!input.readOnlyReason)
  const uiStateOverride = useCodevalancheStudioUiStateOverride(linkedNativeRunId === null)
  const { createRunPresentationScope } = createAgentChatRunPresentationScopes({
    isAgentRunContextRendered, activeConversationKeyRef, setError: input.setError, setToast: setStudioFeedbackToast,
  })
  const desktopAgentActionPresentation = createRunPresentationScope(getActiveRunContext())
  const {
    desktopAgentProjection,
    readDesktopAgentProjection,
    desktopAgentContextOccupancy,
    setDesktopAgentProjection,
    setDesktopAgentProjectionForConversation,
    setLiveContextOccupancyForConversation,
    setSettledContextOccupancyForConversation,
    desktopAgentRevertState,
    desktopAgentRunHistory,
    publishDesktopAgentRunHistoryItem,
    refreshDesktopAgentRunHistory,
    handleCancelDesktopAgentRun,
  } = useCodevalancheDesktopAgentRunActions({
    workspace: { id: input.selectedWorkspace.id, rootDir: input.selectedWorkspace.rootDir },
    conversationId: input.conversationId,
    conversationKey: activeConversationKey,
    modelAuthorityIdentity,
    externalConversationRevision: input.externalConversationRevision,
    coordinatorWorkerKey,
    setError: desktopAgentActionPresentation.setError,
    setStudioFeedbackToast: desktopAgentActionPresentation.setToast,
    getActiveConversationKey: () => activeConversationKeyRef.current,
    dispatchChatActionForConversation,
    getConversationChatState,
    onDesktopAgentDiffApplied: ({ runId }) => refreshActiveGoalEvidence({ runId }),
  })
  const observeAttachmentHistoryEvent = useStudioAttachmentHistoryObservation({
    workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId,
    conversationKey: activeConversationKey, modelAuthorityEpoch,
    isCurrent: hasCurrentModelAuthority, refresh: refreshDesktopAgentRunHistory,
  })
  const runHandoff = useAgentChatRunHandoff(`${activeConversationKey}\u001f${modelAuthorityEpoch}`)
  const pendingRunHandoff = runHandoff.read()
  const readPendingHandoffRunId = () => activeConversationKeyRef.current === activeConversationKey && hasCurrentModelAuthority()
    ? runHandoff.read()?.runId ?? null : null

  const runningWork = useCodevalancheRunningWorkConversationRun({
    workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId,
    subject: input.composerDraftStorageSubject, streamOnly: true,
  })
  const runningWorkReceipt = runningWork.streamEnabled ? runningWork.receipt : undefined
  const agentChatRunActivity = resolveAgentChatRunActivity({
    runningWorkReceipt,
    optimisticLocal: chat.isRunningAgent,
    inFlightRequest: activeStudioRunRegistry.isActive(activeConversationKey),
    inFlightRunId: activeStudioRunRegistry.getServerRunId(activeConversationKey),
    desktopProjection: pendingRunHandoff ? null : desktopAgentProjection,
  })
  // Owner, 14 Oct 2026: a pick made while this conversation's run works is handed to it, and the composer says what happened.
  const liveSettingNote = useAgentChatLiveSettingNote(activeConversationKey)
  const readWorkingRun = createAgentChatWorkingRunReader({ conversationKey: activeConversationKey,
    isCurrent: hasCurrentModelAuthority, readPendingHandoffRunId, activeStudioRunRegistry, getConversationChatState, readDesktopAgentProjection,
    readRunningWorkReceipt: runningWork.streamEnabled ? () => runningWork.receipt : undefined })
  const readWorkingRunId = () => readWorkingRun().runId
  const composerFollowUpAttachments = readComposerFollowUpAttachments(chat, agentChatRunActivity.isRunning)
  const { pendingRecoveryChoices, handleRecoverDesktopAgentRun } = useAgentChatRunRecovery({
    activeConversationKey, activeConversationKeyRef, desktopAgentProjection,
    readRecover: () => desktopRunControlActions.handleRecoverDesktopAgentRun,
  })
  const { clearDesktopAgentProjectionForNewRun } = createAgentChatDesktopAgentProjectionReset({
    input, modelAuthorityIdentity, setDesktopAgentProjectionForConversation,
  })
  // The goal controls' wiring lives in agentChatGoalControlWiring.ts (chat split B).
  const {
    handleSetConversationGoal, handlePauseActiveGoal, handleResumeActiveGoal, handleStopActiveGoal, handleCompleteActiveGoal,
  } = createAgentChatGoalControlWiring({
    input, goalControlState, captureGoalScope, isGoalScopeCurrent, activeGoalRef, readWorkingRun, readWorkingRunId,
    activeStudioRunRegistry, activeConversationKey, getConversationChatState, readDesktopAgentProjection, handleCancelDesktopAgentRun,
    readHandleStopAgentRun,
    setGoalActionPending, setStudioFeedbackToast, chatInputRef, postGoalActionForConversation, router, chat, dispatch,
    patchActiveComposerDraft, selectedRunModelChoice, selectedChatModelIntelligence, workspaceRevisionRef,
  })

  const { loadCodevalancheChatModels } = useAgentChatModelCatalog({
    input,
    chat,
    dispatch,
    codevalancheFirstSurface,
    activeConversationKey,
    modelAuthorityIdentity,
    modelAuthorityEpoch,
    latestModelAuthoritySurfaceRef,
    modelAuthoritySettingsRevisionRef,
    setModelAuthoritySettingsRevision,
    abortStaleModelAuthorityContinuations,
  })
  // Lot E — E1 (R2 S1a): the queue claim a run of this window holds and its settlement
  // live in agentChatQueueSettlement.ts; the factory runs on every render, as these
  // functions were re-created before, and reads the same names from this scope.
  const { restoreClaimedQueueRun, markQueuedClaimStarted, reportRunOutcome } = createAgentChatQueueSettlement({
    input, activeConversationKeyRef, activeStudioRunRegistry, beginModelAuthorityContinuation,
    isModelAuthorityTicketCurrent, getActiveRunContext, createRunPresentationScope,
    dispatchChatActionForConversation, setDesktopAgentProjectionForConversation, setStudioFeedbackToast, onTurnSettled: annotationChips.settleSent,
    onUnwatchedRunEnded: (runId) => { requestSettledRunRefresh(runId); void refreshDesktopAgentRunHistory() },
    applyObservedQueueSnapshot: queueAuthority.applyObservedSnapshot,
    isQueueSnapshotCurrent: (conversationKey) => isRunModelAuthorityCurrent(captureModelAuthorityTicket(), { conversationKey }),
    queueClaimLedgerRef,
  })
  const handleCodevalancheDesktopProtocolStreamEvent = createAgentChatDesktopProtocolStreamPresentation({
    workspace: input.selectedWorkspace, harnessTelemetryByConversationRef, observeAttachmentHistoryEvent,
    getConversationChatState, dispatchChatActionForConversation, isCurrent: steerReceipts.isCurrent,
    onSteerReceiptsChanged: steerReceipts.onSteerReceiptsChanged, sessionScope: notificationSessionScope(),
    acceptRunSteps: acceptCodevalancheAgentRunStepsLiveEvent,
  })
  const { desktopAgentRunPollReadRef, droppedBackgroundWork, watchedRunEvidence } = useAgentChatRunObservation({
    input: { ...input, requestedNativeRunId: input.requestedNativeRunId ?? linkedNativeRunId, observeCoordinatorWorkerRun, liveRunId: runningWorkReceipt?.runId }, activeConversationKey, activeConversationKeyRef, modelAuthorityEpoch, modelAuthorityIdentity,
    captureModelAuthorityTicket, isModelAuthorityTicketCurrent, requestSettledRunRefresh, chat, agentChatRunActivity,
    activeStudioRunRegistry, harnessTelemetryByConversationRef, getConversationChatState,
    dispatchChatActionForConversation, handleCodevalancheDesktopProtocolStreamEvent,
    getActiveRunContext, queueClaimLedgerRef, reportRunOutcome, desktopAgentProjection, readDesktopAgentProjection, setDesktopAgentProjection,
    setDesktopAgentProjectionForConversation, desktopAgentRunHistory, refreshDesktopAgentRunHistory,
    requestProjectsActionRefresh, handoff: runHandoff,
  })
  // L7: the Coordinator's and the agents' windows read their own context from their newest finished run.
  useAgentChatContextReadingHydration({
    workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId, activeConversationKey, activeConversationKeyRef,
    projection: desktopAgentProjection ?? null, hasContextReading: !!desktopAgentContextOccupancy, runHistory: desktopAgentRunHistory,
    captureModelAuthorityTicket, isModelAuthorityTicketCurrent, setSettledContextOccupancy: setSettledContextOccupancyForConversation,
  })
  const answerReadScope = useAgentChatAnswerReadScope(activeConversationKey, modelAuthorityEpoch)
  const desktopRunControlActions = withAgentChatApprovalActionFeedback(createAgentChatDesktopRunControlActions({
    input: { ...input, setError: desktopAgentActionPresentation.setError }, activeConversationKey, desktopAgentProjection, activeStudioRunRegistry,
    captureModelAuthorityTicket, isModelAuthorityTicketCurrent, setDesktopAgentProjection, readDesktopAgentProjection, handoff: runHandoff,
    requestSettledRunRefresh, refreshDesktopAgentRunHistory, dispatch, desktopAgentRunPollReadRef, answerReadScope,
    getConversationChatState, chat, dispatchChatActionForConversation, reportRunOutcome, getActiveRunContext,
  }), desktopAgentActionPresentation.setError, {
    activeConversationKey, activeStudioRunRegistry, captureModelAuthorityTicket, isModelAuthorityTicketCurrent,
    runId: desktopAgentProjection?.runId ?? null,
  })
  useAgentChatApprovalNotification(desktopAgentProjection, input.selectedWorkspace, input.conversationId)

  return {
    refreshActiveGoalEvidence, uiStateOverride, createRunPresentationScope, desktopAgentActionPresentation,
    desktopAgentProjection, readDesktopAgentProjection, desktopAgentContextOccupancy,
    setDesktopAgentProjection, setDesktopAgentProjectionForConversation,
    setLiveContextOccupancyForConversation, desktopAgentRevertState, desktopAgentRunHistory,
    publishDesktopAgentRunHistoryItem, refreshDesktopAgentRunHistory, handleCancelDesktopAgentRun,
    pendingRunHandoff, readPendingHandoffRunId, runningWorkReceipt, agentChatRunActivity, liveSettingNote,
    readWorkingRun, readWorkingRunId, composerFollowUpAttachments, pendingRecoveryChoices,
    handleRecoverDesktopAgentRun, clearDesktopAgentProjectionForNewRun, handleSetConversationGoal,
    handlePauseActiveGoal, handleResumeActiveGoal, handleStopActiveGoal, handleCompleteActiveGoal,
    loadCodevalancheChatModels, restoreClaimedQueueRun, markQueuedClaimStarted, reportRunOutcome,
    handleCodevalancheDesktopProtocolStreamEvent, droppedBackgroundWork, watchedRunEvidence,
    desktopRunControlActions,
  }
}
