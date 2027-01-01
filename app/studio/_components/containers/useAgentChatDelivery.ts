"use client"
import { useAgentChatSteerOutbox } from "./useAgentChatSteerOutbox"
import { createAgentChatBackgroundWork } from "./useAgentChatBackgroundWork"
import { CODEVALANCHE_STUDIO_COMPOSER_STEER_UNCONFIRMED_NOTICE } from "../codevalancheStudioComposerFollowUpNoticeModel"
import { clearStudioComposerDraftState } from "./studioComposerDraftContinuityActions.ts"
import { createCodevalancheStudioMessage } from "@/lib/localization/codevalancheStudioLocalization"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import { useEffect, type FormEvent } from "react"
import { materializeAgentChatDictationOwner } from "./agentChatDictationDraftActions.ts"
import { useCodevalancheComposerFollowUpBehavior } from "@/app/studio/_components/useCodevalancheComposerFollowUpBehavior"
import { type CodevalancheComposerSteerAttempt, type CodevalancheComposerSteerDelivery } from "@/lib/ai/codevalancheComposerFollowUpContract"
import { createAgentChatPreviewAnnotationActions } from "./agentChatPreviewAnnotationActions"
import { createAgentChatQueuedSteerActions, hasQueuedAgentChatFollowUp, useAgentChatFollowUpQueueActions } from "./agentChatFollowUpQueueActions"
import { useAgentChatPullRequestFixEvents } from "./useAgentChatPullRequestFixEvents"
import { countAgentChatRunnableQueuedPrompts } from "./agentChatQueueAuthorityClient"
import { isAgentChatHeldQueuedPrompt } from "./agentChatQueuedPromptOperations"
import { selectAgentChatFollowUpAttachments } from "./agentChatFollowUpAttachments"
import { createAgentChatSubmitAdmissionActions } from "./agentChatSubmitAdmissionActions"
import { createAgentChatDesktopProtocolDraftActions } from "./agentChatDesktopProtocolDraftActions"
import { useAgentChatStopRunActions } from "./agentChatStopRunActions"
import { createAgentChatSubmitEntryActions } from "./agentChatSubmitEntryActions"
import { codevalancheRouteFetch } from "@/lib/client-runtime/codevalancheRouteRequest"
import type { CodevalancheComposerFastModeSubmission } from "../codevalancheComposerFastModeBinding.ts"
import type { StudioChatRunPromptDraft as StudioChatPromptDraft } from "./studioComposerRunDraftStorage.ts"
import { isAgentChatSelectedRunChoiceAvailable } from "./agentChatNativeDefaultSelection.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID, isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { canSteerWithAttachments } from "./agentChatFollowUpSubmitPlan"
import { useAgentChatQueuedRowsIntoLiveRun } from "./useAgentChatQueuedRowsIntoLiveRun"
import { notifyCodevalancheDesktopRunCompleted, notifyCodevalancheDesktopRunFailed } from "./agentChatContainerHelpers"
import { buildAgentChatDraftConversationKey, buildAgentChatDraftConversationComposerResetActions, materializeAgentChatDraftConversationForSubmit } from "./agentChatDraftConversationMaterialization"
import { createAgentChatSubmittedDraftLifecycleHandlers } from "./agentChatSubmittedDraftLifecycleOwner"
import { useAgentChatNewTaskBox } from "./useAgentChatNewTaskBox"
import { createAgentChatLocalEntriesHandlers } from "./agentChatLocalEntriesOwner"
import { settleAgentChatComposerLocalSteerAttempt } from "./agentChatComposerSteerReceiptState"
import { useAlternateModelContinuation } from "./useAlternateModelContinuation"
import { isAbortError } from "@/lib/ai/abort.ts"
import type { useAgentChatSessionState } from "./useAgentChatSessionState"
import type { useAgentChatModelAccess } from "./useAgentChatModelAccess"
import type { useAgentChatDraftAttachments } from "./useAgentChatDraftAttachments"
import type { useAgentChatComposerQueue } from "./useAgentChatComposerQueue"
import type { useAgentChatRunStream } from "./useAgentChatRunStream"
import type { useAgentChatTranscript } from "./useAgentChatTranscript"

export function useAgentChatDelivery(
  input: AgentChatContainerProps,
  sessionState: ReturnType<typeof useAgentChatSessionState>,
  access: ReturnType<typeof useAgentChatModelAccess>,
  draftState: ReturnType<typeof useAgentChatDraftAttachments>,
  composer: ReturnType<typeof useAgentChatComposerQueue>,
  run: ReturnType<typeof useAgentChatRunStream>,
  transcript: ReturnType<typeof useAgentChatTranscript>,
) {
  const {
    router, requestSettledRunRefresh, requestProjectsActionRefresh, dispatch, activeConversationKey,
    modelAuthorityIdentity, modelAuthorityEpoch, setSelectedChatModelReasoning, setStudioFeedbackToast,
    chatInputRef, annotationChips, annotatedTurnInFlightRef, isSubmittingRef, queueHandOverChainRef,
    steerReceipts, harnessTelemetryByConversationRef, pendingSteerAttemptRef,
    setComposerSteerAttemptsByConversation, dismissedBackgroundWorkKey, setDismissedBackgroundWorkKey,
    setSubmissionPresentation, admissionCancelLatchRef, failedSendRetryMarkersRef, unconfirmedFollowUpsRef,
    materializingDraftsRef, committedFollowUpDoorsRef, activeStudioRunRegistry, adoptActiveRunContext,
    getActiveRunContext, isAgentRunContextCurrent, abortAgentRunIfContextStale,
    throwIfAgentRunContextStale, activeConversationKeyRef, getConversationChatState,
    dispatchChatActionForConversation, readQueuedPrompts, isActiveConversationChatStateCurrent, chat,
  } = sessionState
  const {
    latestModelAuthorityIdentityRef, latestModelAuthoritySurfaceRef, hasCurrentModelAuthority,
    captureCurrentModelAuthorityTicket, isModelAuthorityTicketCurrent, isRunModelAuthorityCurrent,
    runWithCurrentModelAuthority, beginModelAuthorityContinuation, accountAdjustedChatModelOptions,
    resolvedModelSelection, selectedHarnessId, permissionDiscovery, nativePermission,
    nativePermissionAdmission, readNativePermissionForSubmit, finalizeNativePermissionForSubmit,
    adoptNativePermissionSelectionsForConversation, resolveRunnableActiveGoalForRun, captureGoalScope,
    isGoalScopeCurrent, postGoalActionForConversation, usageLimitWarning,
  } = access
  const {
    composerDraftRef, captureComposerDraftHydrationState, captureComposerDraftSubmissionState,
    isComposerDraftScopeCurrent, readScopedComposerDraft, writeMaterializedComposerDraft, isMaterializedContentCurrent, restoreComposerDraftContent,
    buildComposerDraftFromCurrentChat, patchActiveComposerDraft, patchStoredComposerDraft,
    getActiveComposerDraftWorkspaceRevision, noteNewTaskBoxEdit, uploadTransientChatAttachmentFile,
  } = draftState
  const {
    dictationOwner, queueAuthority, handleQueueAgentPrompt, isEditingQueuedPrompt,
    resolveChatModelSelectionForSubmit, handleSelectChatModelId,
  } = composer
  const {
    refreshActiveGoalEvidence, createRunPresentationScope, desktopAgentActionPresentation,
    desktopAgentProjection, readDesktopAgentProjection, setDesktopAgentProjection,
    setDesktopAgentProjectionForConversation, setLiveContextOccupancyForConversation,
    publishDesktopAgentRunHistoryItem, refreshDesktopAgentRunHistory, readPendingHandoffRunId,
    runningWorkReceipt, agentChatRunActivity, readWorkingRun, readWorkingRunId, pendingRecoveryChoices,
    handleRecoverDesktopAgentRun, clearDesktopAgentProjectionForNewRun, markQueuedClaimStarted,
    reportRunOutcome, handleCodevalancheDesktopProtocolStreamEvent, droppedBackgroundWork,
  } = run
  const { primeSubmittedTurnAutoFollow, cancelSubmittedTurnAutoFollow } = transcript

  async function materializeDraftConversationForSubmit(draft: StudioChatPromptDraft, isAuthorityCurrent: () => boolean) {
    const materialized = await materializeAgentChatDraftConversationForSubmit({
      draft,
      workspaceId: input.selectedWorkspace.id, workspaceRootDir: input.selectedWorkspace.rootDir,
      currentAttachmentBatchId: chat.attachmentBatchId,
      fetchImpl: codevalancheRouteFetch,
      getActiveRunContext,
      buildComposerDraftFromCurrentChat,
      isSourceDraftContentCurrent: captureComposerDraftSubmissionState().isContentCurrent,
      writeStoredComposerDraftState: writeMaterializedComposerDraft,
      dispatchDraftConversationPromptCleared: () => {
        // Words AND files: the sent paste chip must not wait in New task for the next one.
        const draftConversationKey = buildAgentChatDraftConversationKey(input.selectedWorkspace.id)
        for (const action of buildAgentChatDraftConversationComposerResetActions()) {
          dispatchChatActionForConversation(draftConversationKey, action)
        }
      },
      patchActiveComposerDraft,
      clearDraftConversationComposerState: () => {
        clearStudioComposerDraftState(
          input.composerDraftStorageSubject,
          input.selectedWorkspace.id,
          DRAFT_WORKSPACE_CONVERSATION_ID,
        )
      },
      setError: (message) => {
        if (isAuthorityCurrent()) input.setError(message)
      },
    })
    if (materialized && isDraftWorkspaceConversationId(draft.conversationId)) materializeAgentChatDictationOwner(dictationOwner, { workspaceId: input.selectedWorkspace.id, fromConversationId: draft.conversationId ?? DRAFT_WORKSPACE_CONVERSATION_ID, toConversationId: materialized.runContext.conversationId, conversationKey: materialized.runContext.conversationKey })
    return materialized
  }
  /**
   * The missing middle seam: a reference the user adds in the composer is
   * written through to the DURABLE draft in the same breath it enters chat
   * state. Anything less and the chip is a render-scoped decoration that a
   * reload throws away and the submit path never sees.
   */
  function handleChangeComposerReferences(spellings: readonly string[]) {
    const references = [...spellings]
    dispatch({ type: "chat/setComposerReferences", references })
    patchActiveComposerDraft({ references })
    noteNewTaskBoxEdit()
  }
  /**
   * Clearing on send is a CORRECTNESS rule, not tidiness: a chip that survives
   * the send silently re-attaches the previous turn's file or quote to the next
   * message, which is how one conversation's content leaks into another.
   */
  function clearComposerReferencesForConversation(
    conversationKey: string,
    conversationId: string,
  ) {
    dispatchChatActionForConversation(conversationKey, {
      type: "chat/setComposerReferences",
      references: [],
    })
    if (activeConversationKeyRef.current === conversationKey) {
      patchActiveComposerDraft({ references: [] })
    } else {
      patchStoredComposerDraft(conversationId, { references: [] })
    }
  }

  const steerRunId = readWorkingRunId() ?? desktopAgentProjection?.runId ?? null
  // Only the engine's admission for this run can identify a live Steer.
  // A pending prompt can already describe the next turn or another window.
  const steerBinding = steerRunId && desktopAgentProjection?.runId === steerRunId
    ? desktopAgentProjection.runModelBinding
    : undefined
  const followUpCapability = useCodevalancheComposerFollowUpBehavior(steerBinding?.modelChoice.harnessId ?? selectedHarnessId)
  const steerOutbox = useAgentChatSteerOutbox(steerReceipts.scope, steerBinding ? {
    identity: {
      authorityKey: modelAuthorityIdentity,
      tenantId: input.composerDraftStorageSubject.tenantId,
      userId: input.composerDraftStorageSubject.userId,
      workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId,
      runId: steerRunId,
      turnId: null, harnessId: steerBinding.modelChoice.harnessId ?? "",
      driverId: steerBinding.modelChoice.driverId,
      accountKey: JSON.stringify([steerBinding.modelChoice.connectionId, steerBinding.modelChoice.harnessConnectionId ?? null]),
      modelId: steerBinding.selectedModelId,
    },
    conversationKey: activeConversationKey,
    canUseRun: (runId) => {
      if (!steerReceipts.isCurrent() || steerRunId !== runId) return false
      const activeRunId = readWorkingRunId()
      return activeRunId ? activeRunId === runId : !activeStudioRunRegistry.isActive(activeConversationKey)
    },
    captureContent: captureComposerDraftSubmissionState,
    readComposer: () => {
      const current = getConversationChatState(activeConversationKey)
      return { ...current, pendingChatAttachments: selectAgentChatFollowUpAttachments({
        isRunning: agentChatRunActivity.isRunning, pendingChatAttachments: current.pendingChatAttachments, runningPrompt: current.pendingPrompt,
      }) }
    },
    project: (entry) => dispatchChatActionForConversation(activeConversationKey, { type: "chat/addLocalEntries", entries: [entry] }),
    recordAcceptedSteer: steerReceipts.recordAcceptedSteer,
    changePrompt: (message, recoveredContentIntent) => {
      if (recoveredContentIntent && !restoreComposerDraftContent(message, recoveredContentIntent)) return
      dispatchChatActionForConversation(activeConversationKey, { type: "chat/setPrompt", prompt: message })
      if (!recoveredContentIntent) patchStoredComposerDraft(input.conversationId, { body: message, pendingAdmissionKey: undefined })
    },
    // Its row says "Not confirmed yet." with Send again: the same words, the same identity.
    keepUnconfirmed: (attempt) => setComposerSteerAttemptsByConversation((current) => settleAgentChatComposerLocalSteerAttempt(
      current, activeConversationKey, attempt, { state: "unconfirmed", retry: () => { void submitEntryActions.retryUnconfirmedSteer(attempt) }, discard: () => submitEntryActions.discardUnconfirmedSteer(attempt) })),
    rememberPending: (attempt) => pendingSteerAttemptRef.current.set(activeConversationKey, attempt),
    forgetPending: (attempt) => {
      const pending = pendingSteerAttemptRef.current.get(activeConversationKey)
      if (pending?.runId === attempt.runId && pending.messageId === attempt.messageId) pendingSteerAttemptRef.current.delete(activeConversationKey)
    },
    onUnknown: () => setStudioFeedbackToast({ kind: "error", presentation: "announcement", message: CODEVALANCHE_STUDIO_COMPOSER_STEER_UNCONFIRMED_NOTICE }),
  } : null)
  async function steerRunningAgent(
    submittedAttempt: CodevalancheComposerSteerAttempt,
    options: { resend?: boolean; heldAfterAnswer?: boolean; steerChosenForThisMessage?: boolean } = {},
  ): Promise<CodevalancheComposerSteerDelivery> {
    if (!steerReceipts.isCurrent()) return "indeterminate"
    const attempt = Object.freeze({ ...submittedAttempt }) // its files (`materials`) and Stop-and-send `mode` ride with it
    if (!options.resend && !((options.heldAfterAnswer || attempt.mode === "now" || options.steerChosenForThisMessage) && followUpCapability.steerSupported)) {
      if (followUpCapability.effectiveBehavior !== "steer") return "refused"
    }
    return steerOutbox.submit(attempt, options)
  }
  const { handleSteerQueuedPrompt, handleDecideQueuedSteer } = createAgentChatQueuedSteerActions({
    activeConversationKey, getConversationChatState, chat, readWorkingRunId, queueAuthority,
    dispatchChatActionForConversation, setStudioFeedbackToast,
  })
  async function handleRunAgentLoop(
    event: FormEvent<HTMLFormElement>,
    fastModeSubmission: CodevalancheComposerFastModeSubmission | null,
    submissionContext?: import("../codevalancheStudioChatPanelProps").StudioChatSubmissionContext,
  ): Promise<"accepted" | "busy" | "refused"> {
    const captured = chat.selectedChatRunChoice ?? chat.selectedChatModelChoice
    if (input.preserveConversationModelChoice && !readWorkingRun().isRunning && captured
      && !isAgentChatSelectedRunChoiceAvailable({ choice: captured, inventory: chat.chatConfiguredConnectionInventory,
        resolved: resolvedModelSelection, options: accountAdjustedChatModelOptions, connections: chat.chatModelConnections })) {
      event.preventDefault()
      input.setError(createCodevalancheStudioMessage("studio.runFlow.selectExactBinding"))
      return "refused"
    }
    return submitEntryActions.handleRunAgentLoop(event, fastModeSubmission, submissionContext)
  }
  const { queueFollowUpPrompt, queueFollowUpForMaterializingConversation, readUnconfirmedFollowUp, noteBoxEdit } = useAgentChatFollowUpQueueActions({
    input, activeConversationKey, activeConversationKeyRef, chatInputRef, getConversationChatState,
    agentChatRunActivity, isEditingQueuedPrompt, dispatchChatActionForConversation, patchActiveComposerDraft,
    patchStoredComposerDraft, failedSendRetryMarkersRef, unconfirmedFollowUpsRef,
    isSubmittingRef, queueHandOverChainRef, handleQueueAgentPrompt, readNativePermissionForSubmit, queueAuthority,
    setStudioFeedbackToast, modelAuthorityIdentity, latestModelAuthorityIdentityRef, committedFollowUpDoorsRef,
    readFollowUpBehavior: () => followUpCapability.effectiveBehavior,
  })
  const { clearSubmittedLocalChatAttachments, clearSubmittedComposerDraft, restoreSubmittedDraftToComposer, returnDetachedDraftToNewTask, showReturnedDraftsInNewTask, reconcileRestoredComposerAdmission } =
    createAgentChatSubmittedDraftLifecycleHandlers({
      input, getConversationChatState, dispatchChatActionForConversation, activeConversationKeyRef,
      patchActiveComposerDraft, patchStoredComposerDraft, chatInputRef, composerDraftRef, isMaterializedContentCurrent, isComposerDraftScopeCurrent,
      clearComposerReferencesForConversation, failedSendRetryMarkersRef, setSelectedChatModelReasoning, dispatch,
      hasSendLeavingNewTask: (draftConversationKey) => materializingDraftsRef.current.get(draftConversationKey) !== null,
    })
  const isChatOpenRef = useAgentChatNewTaskBox(input, isActiveConversationChatStateCurrent, showReturnedDraftsInNewTask)
  useEffect(() => {
    if (!isActiveConversationChatStateCurrent || !composerDraftRef.current?.pendingAdmissionReceipt
      || activeStudioRunRegistry.isActive(activeConversationKey)) return
    const controller = new AbortController()
    const { isContentCurrent } = captureComposerDraftHydrationState()
    void reconcileRestoredComposerAdmission(controller.signal, () =>
      activeConversationKeyRef.current === activeConversationKey
      && latestModelAuthorityIdentityRef.current === modelAuthorityIdentity && isContentCurrent())
    return () => controller.abort()
  }, [activeConversationKey, isActiveConversationChatStateCurrent, modelAuthorityIdentity])
  const { runCodevalancheDesktopAgentProtocolDraft } = createAgentChatDesktopProtocolDraftActions({
    input, getActiveRunContext, createRunPresentationScope,
    captureComposerDraftHydrationState, clearDesktopAgentProjectionForNewRun,
    isRunModelAuthorityCurrent, beginModelAuthorityContinuation,
    resolveRunnableActiveGoalForRun, notifyCodevalancheDesktopRunCompleted, notifyCodevalancheDesktopRunFailed,
    activeStudioRunRegistry, getConversationChatState, dispatchChatActionForConversation,
    clearSubmittedComposerDraft, setDesktopAgentProjectionForConversation, setLiveContextOccupancyForConversation,
    refreshDesktopAgentRunHistory, publishDesktopAgentRunHistoryItem, abortAgentRunIfContextStale, throwIfAgentRunContextStale,
    isAgentRunContextCurrent, isAbortError, handleStreamEvent: handleCodevalancheDesktopProtocolStreamEvent,
    latestModelAuthorityIdentityRef, modelAuthorityIdentity, clearSubmittedLocalChatAttachments,
    removeTransientLocalChatEntries, restoreSubmittedDraftToComposer,
    persistLocalChatEntriesAndReplaceRegeneratedTurn: (...args) =>
      persistLocalChatEntriesAndReplaceRegeneratedTurn(...args),
    requestSettledRunRefresh, reportRunOutcome,
    requestProjectsActionRefresh,
    markQueuedClaimStarted, admissionCancelLatchRef, postGoalActionForConversation, refreshActiveGoalEvidence,
  })
  const { submitDraftAfterPermission, runMaterializedChatDraft } = createAgentChatSubmitAdmissionActions({
    input, router, isSubmittingRef, admissionCancelLatchRef,
    setSubmissionPresentation, materializingDraftsRef, composerDraftRef, activeStudioRunRegistry,
    adoptActiveRunContext, getActiveRunContext, activeConversationKeyRef, dispatchChatActionForConversation, getConversationChatState,
    latestModelAuthorityIdentityRef, latestModelAuthoritySurfaceRef, captureCurrentModelAuthorityTicket,
    isModelAuthorityTicketCurrent, isRunModelAuthorityCurrent, runWithCurrentModelAuthority, beginModelAuthorityContinuation,
    patchActiveComposerDraft, createRunPresentationScope, materializeDraftConversationForSubmit, readNativePermissionForSubmit, finalizeNativePermissionForSubmit, adoptNativePermissionSelectionsForConversation,
    restoreSubmittedDraftToComposer, returnDetachedDraftToNewTask, setStudioFeedbackToast, isChatOpen: () => isChatOpenRef.current, runCodevalancheDesktopAgentProtocolDraft,
  })
  const continueAlternateModel = useAlternateModelContinuation({
    workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId,
    authorityIdentity: modelAuthorityEpoch, selectedModelId: chat.selectedChatModelId ?? "",
    currentRun: input.readOnlyReason ? null : desktopAgentProjection ?? null,
    options: accountAdjustedChatModelOptions, limitFlags: usageLimitWarning.limitFlags,
    isCurrent: () => !input.readOnlyReason && hasCurrentModelAuthority(), selectModel: handleSelectChatModelId,
    nativePermission, nativePermissionAdmission, submit: submitDraftAfterPermission,
  })
  const { backgroundWorkRow, handleBackgroundWorkAction } = createAgentChatBackgroundWork({
    input, activeConversationKey, dismissedBackgroundWorkKey, setDismissedBackgroundWorkKey,
    readBackgroundWork: () => harnessTelemetryByConversationRef.current.get(activeConversationKey)?.backgroundWork,
    runActive: chat.isRunningAgent, droppedBackgroundWork, desktopAgentProjectionRunId: desktopAgentProjection?.runId,
    desktopAgentActionPresentation,
  })
  // #77 and 1.1.69.4: queued rows the live run takes by itself (useAgentChatQueuedRowsIntoLiveRun.ts).
  const sendIntoLiveRun = useAgentChatQueuedRowsIntoLiveRun({ filesGoLive: canSteerWithAttachments(steerBinding?.modelChoice.harnessId ?? selectedHarnessId), isRunningAgent: agentChatRunActivity.isRunning, runId: readWorkingRunId(), backgroundWorkState: harnessTelemetryByConversationRef.current.get(activeConversationKey)?.backgroundWork?.state, followUpBehavior: followUpCapability.effectiveBehavior, steerSupported: followUpCapability.steerSupported, runningModelId: chat.pendingPrompt?.modelId, queuedPrompts: chat.queuedPrompts, steer: handleSteerQueuedPrompt, resume: queueAuthority.resumeHeld })
  function removeTransientLocalChatEntries(conversationKey: string, entryIds: string[]) {
    dispatchChatActionForConversation(conversationKey, {
      type: "chat/removeLocalEntries",
      entryIds,
    })
  }
  const { persistLocalChatEntriesAndReplaceRegeneratedTurn } = createAgentChatLocalEntriesHandlers({
    setStudioFeedbackToast, createRunPresentationScope, isAgentRunContextCurrent,
    getConversationChatState, dispatchChatActionForConversation,
  })
  const { handleStopAgentRun, stopFeedbackRunId } = useAgentChatStopRunActions({
    captureGoalScope, isGoalScopeCurrent, getActiveRunContext, input, activeStudioRunRegistry,
    activeConversationKey, desktopAgentProjection, runningWorkReceipt, readDesktopAgentProjection, setDesktopAgentProjection,
    dispatchChatActionForConversation, router, admissionCancelLatchRef, refreshQueue: queueAuthority.refresh,
    recovery: { choices: pendingRecoveryChoices, stop: () => handleRecoverDesktopAgentRun("stop") }, readPendingHandoffRunId,
  })
  const { handleSubmitPreviewEvidencePrompt, revealComposerForAnnotationChips, submitAnnotatedComposerTurn } =
    createAgentChatPreviewAnnotationActions({
      input, chat, selectedHarnessId, nativePermission, readNativePermissionForSubmit, permissionDiscovery, nativePermissionAdmission,
      captureCurrentModelAuthorityTicket, resolveChatModelSelectionForSubmit, activeStudioRunRegistry, activeConversationKey,
      agentChatRunActivity, getActiveComposerDraftWorkspaceRevision, uploadTransientChatAttachmentFile, getActiveRunContext,
      dispatch, readQueuedPrompts, queueAuthority, sendIntoLiveRun, runWithCurrentModelAuthority, runMaterializedChatDraft, chatInputRef,
      annotationChips, annotatedTurnInFlightRef, activeConversationKeyRef, submitDraftAfterPermission,
      dispatchChatActionForConversation, patchActiveComposerDraft, getConversationChatState,
    })
  useAgentChatPullRequestFixEvents({
    input, chat, dispatch, patchActiveComposerDraft, chatInputRef, modelAuthorityEpoch,
    isDraftCurrent: isActiveConversationChatStateCurrent,
    isCurrent: isActiveConversationChatStateCurrent && !transcript.isReadingSavedModel && chat.chatModelsStatus !== "loading",
    waitForPermission: nativePermissionAdmission.wait,
    reportFailure: () => input.setError(createCodevalancheStudioMessage("studio.start.couldNotStartTask")),
    submitFix: async prompt => {
      if (input.readOnlyReason || !hasCurrentModelAuthority() || activeConversationKeyRef.current !== activeConversationKey) return false
      const captured = chat.selectedChatRunChoice ?? chat.selectedChatModelChoice
      const runnable = captured ? isAgentChatSelectedRunChoiceAvailable({
        choice: captured, inventory: chat.chatConfiguredConnectionInventory, resolved: resolvedModelSelection,
        options: accountAdjustedChatModelOptions, connections: chat.chatModelConnections,
      }) : resolvedModelSelection.runnable
      if (!runnable || chat.chatModelsReadOnlyPresentation) {
        input.setError(createCodevalancheStudioMessage("studio.runFlow.selectExactBinding"))
        return false
      }
      if (composerDraftRef.current?.executionContext?.environment
        || isSubmittingRef.current.get(activeConversationKey)?.admissionToken || pendingRecoveryChoices.hasPending(activeConversationKey)
        || readPendingHandoffRunId() || admissionCancelLatchRef.current.hasPendingInitialStart(activeConversationKey)) {
        input.setError(createCodevalancheStudioMessage("studio.queue.conversationBusy"))
        return false
      }
      const rows = readQueuedPrompts()
      const queue = isDraftWorkspaceConversationId(input.conversationId) || readWorkingRun("submit").isRunning
        || hasQueuedAgentChatFollowUp(queueHandOverChainRef.current, activeConversationKey)
        || countAgentChatRunnableQueuedPrompts(rows) > 0 || rows.some(isAgentChatHeldQueuedPrompt)
      const result = await handleSubmitPreviewEvidencePrompt(prompt, [], undefined, { queue })
      if ((!result || (!result.accepted && result.reason === "not_started")) && hasCurrentModelAuthority()) {
        input.setError(createCodevalancheStudioMessage("studio.start.couldNotStartTask"))
      }
      return !!result && result.accepted === true
    },
  })
  const submitEntryActions = createAgentChatSubmitEntryActions({
    input, isEditingQueuedPrompt, selectedHarnessId, nativePermission, readNativePermissionForSubmit, permissionDiscovery, captureCurrentModelAuthorityTicket,
    isModelAuthorityTicketCurrent, materializingDraftsRef, activeConversationKey, chatInputRef, chat,
    queueFollowUpForMaterializingConversation, isSubmittingRef, annotationChips,
    submitAnnotatedComposerTurn, dispatch, patchActiveComposerDraft,
    pendingSteerAttemptRef, steerRunningAgent, letGoOfSteer: steerOutbox.letGo, setStudioFeedbackToast, followUpCapability,
    getConversationChatState, dispatchChatActionForConversation, patchStoredComposerDraft, setComposerSteerAttemptsByConversation, activeConversationKeyRef, // B2/B13
    activeStudioRunRegistry, desktopAgentProjection, readQueuedPrompts, queueHandOverChainRef,
    readLiveRunModelBinding: (runId) => runId === steerRunId ? steerBinding : undefined,
    failedSendRetryMarkersRef, resolveChatModelSelectionForSubmit, getActiveComposerDraftWorkspaceRevision,
    composerDraftRef: { get current() { return readScopedComposerDraft() } }, queueFollowUpPrompt, readUnconfirmedFollowUp, primeSubmittedTurnAutoFollow,
    submitDraftAfterPermission, cancelSubmittedTurnAutoFollow, stopAgentRun: (target) => { void handleStopAgentRun(undefined, target) },
    hasPendingInitialStart: () => admissionCancelLatchRef.current.hasPendingInitialStart(activeConversationKey) || !!readPendingHandoffRunId(),
    agentChatRunActivity,
    readRunHeldAfterAnswer: (runId) => {
      const telemetry = harnessTelemetryByConversationRef.current.get(activeConversationKey)
      return hasCurrentModelAuthority() && telemetry?.activityRunId === runId && telemetry.backgroundWork?.state === "held"
    },
    readLiveRun: readWorkingRun,
  })

  return {
    handleChangeComposerReferences, followUpCapability, handleSteerQueuedPrompt, handleDecideQueuedSteer,
    handleRunAgentLoop, queueFollowUpPrompt, noteBoxEdit, showReturnedDraftsInNewTask,
    submitDraftAfterPermission, continueAlternateModel, backgroundWorkRow, handleBackgroundWorkAction,
    handleStopAgentRun, stopFeedbackRunId, handleSubmitPreviewEvidencePrompt,
    revealComposerForAnnotationChips, submitEntryActions,
  }
}
