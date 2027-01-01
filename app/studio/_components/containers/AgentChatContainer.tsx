"use client"
import { createCodevalancheStudioMessage, translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import { useAgentChatSidePanel } from "./useAgentChatSidePanel.ts"
import { useAgentChatHandoffControl } from "./useAgentChatHandoffControl.tsx"
import { useEffect, useRef } from "react"
import { AgentHandoffHeaderSlotProvider } from "../agentHandoffHeaderSlot"
import { agentHandoffExcludedConnectionIds } from "../agentHandoff"
import { CodevalancheStudioChatPanel } from "@/app/studio/_components/CodevalancheStudioChatPanel"
import { CodevalancheStudioComposerAnnotationChips } from "@/app/studio/_components/CodevalancheStudioComposerAnnotationChips"
import { useStudioVideoOffer } from "../CodevalancheStudioConversationVideo"
import { CodevalancheStudioComposerFigmaChip } from "@/app/studio/_components/CodevalancheStudioComposerFigmaChip"
import { CodevalancheStudioPromptTimeline } from "@/app/studio/_components/CodevalancheStudioPromptTimeline"
import { buildCodevalancheStudioPromptTimelineItems } from "@/app/studio/_components/codevalancheStudioPromptTimelineModel"
import { withAgentChatLiveNativePermission, withAgentChatLiveEffort, withAgentChatLiveModel, withAgentChatLiveModelAndEffort } from "./agentChatLiveNativePermission"
import { useAgentChatSideChatModelRecovery } from "./useAgentChatSideChatModelRecovery"
import { createAgentChatConversationActions } from "./agentChatConversationActions"
import { AgentChatStopPresentation } from "./agentChatStopRunActions"
import { VideoAnnotationProvider } from "../VideoAnnotation"
import { SuggestedTaskProvider } from "./SuggestedTaskProvider"
import { SentMessageEditProvider } from "./SentMessageEditProvider"
import { UnreadMessageProvider } from "./UnreadMessageProvider"
import { AgentChatBlockingSlotProvider } from "./agentChatBlockingSlot"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { WaitingMessageActions } from "../WaitingMessageActions"
import * as waitingDrafts from "./studioDurableUiStateClient.ts"
import { createAgentChatAiReviewHandlers } from "./useAgentChatAiReview"
import { copyChatMessageToClipboard } from "./agentChatContainerHelpers"
import { isAgentChatSubmissionPresentationVisible } from "./agentChatDraftConversationMaterialization"
import { moveAgentChatNewTaskBox, noteAgentChatLeavingEdit } from "./useAgentChatNewTaskBox"
import { PageAgentTurnProvider } from "../CodevalancheStudioPageAgentTurn"
import { StudioAnnotationChipsContext } from "./useStudioAnnotationChips"
import { readAgentChatDraftDisplayBody } from "./agentChatRunLifecycleEntries"
import { warmAgentChatDesktopProtocolRunLifecycle } from "./agentChatRunLifecycleWarmup.ts"
import { prepareAgentTurnUndo } from "./useAgentTurnPreparation.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"
import { useAgentChatSessionState } from "./useAgentChatSessionState"
import { useAgentChatModelAccess } from "./useAgentChatModelAccess"
import { useAgentChatDraftAttachments } from "./useAgentChatDraftAttachments"
import { useAgentChatComposerQueue } from "./useAgentChatComposerQueue"
import { useAgentChatRunStream } from "./useAgentChatRunStream"
import { useAgentChatTranscript } from "./useAgentChatTranscript"
import { useClaudeResume } from "./useClaudeResume"
import { useAgentChatDelivery } from "./useAgentChatDelivery"

export type { AgentChatContainerProps, AgentChatContainerRenderProps } from "./agentChatContainerProps.ts"

export function AgentChatContainer(input: AgentChatContainerProps) {
  // Later owners are read only inside deferred actions. Keep the hook order and the JSX tree stable.
  const sessionState = useAgentChatSessionState(input, () => revealComposerForAnnotationChips())
  const {
    coordinatorSurface, router, conversationWithAttention, dispatch, activeConversationKey,
    modelAuthorityIdentity, modelAuthorityEpoch, setSelectedChatModelReasoning, chatModelAccountSelections,
    workspaceRevisionNotice, aiReviewState, aiReviewDecisions, aiReviewComments, chatLifecycleAction,
    setChatLifecycleAction, chatModelNotices, runningReviewHasAcceptedWrite,
    handleOpenRunningReviewChanges, handleUndoChangedFiles, setStudioFeedbackToast, runningReviewCompare,
    chatModelPickerRef, chatInputRef, annotationChips, steerReceipts, submissionPresentation,
    workspaceRevisionWorkspaceIdRef, workspaceRevisionRef, admissionCancelLatchRef, materializingDraftsRef,
    committedFollowUpDoorsRef, activeStudioRunRegistry, activeConversationKeyRef, getConversationChatState,
    dispatchChatActionForConversation, isActiveConversationChatStateCurrent, chat,
  } = sessionState
  // Every commit reports the conversation on screen and its queue door: a
  // follow-up sent while New task was becoming this conversation is answered
  // by that report, not by polling (lane L2-A, rounds 6–7). Only a render
  // whose chat state is that conversation's own hands out its door.
  useEffect(() => {
    committedFollowUpDoorsRef.current.commit(
      activeConversationKey,
      isActiveConversationChatStateCurrent ? queueFollowUpPrompt : null,
    )
    const edit = materializingDraftsRef.current.observeCommittedConversation(activeConversationKey)
    if (edit) moveAgentChatNewTaskBox({ getConversationChatState, dispatchChatActionForConversation, takeMaterializedDraftEdit, adoptChatAttachments: (ids) => adoptChatAttachments(ids, handleRecoverRejectedComposerText) }, input.selectedWorkspace.id, activeConversationKey, edit)
  })
  const access = useAgentChatModelAccess(input, sessionState, key => readDesktopAgentProjection(key))
  const draftState = useAgentChatDraftAttachments(input, sessionState, access, () => readWorkingRun())
  const composer = useAgentChatComposerQueue(
    input, sessionState, access, draftState, () => readWorkingRun(),
    (...args) => restoreClaimedQueueRun(...args), opened => showReturnedDraftsInNewTask(opened),
  )
  const {
    hasCurrentModelAuthority, captureCurrentModelAuthorityTicket, isModelAuthorityTicketCurrent,
    accountAdjustedChatModelOptions, terminalDefaultChatModelId, selectedChatModel, selectedEffortModel, selectedRunModelChoice,
    nativeDiscovery, permissionDiscovery, nativePermissionCatalog, nativePermissionDiscoveryStatus,
    chatModelHarnessAvailability, selectedHarnessLabel, nativePermissionEntryPoint, nativePermission,
    nativePermissionPreferredProfileId, nativePermissionAdmission, nativePermissionHasPendingSelection,
    shouldSuppressNativePermissionReport, handleSelectNativePermission, selectedChatModelIntelligence,
    conversationGoals, activeGoal, goalListVisible, goalActionPending, goalNowMs, usageLimitWarning,
  } = access
  const {
    composerDraftRef, takeMaterializedDraftEdit, patchActiveComposerDraft,
    getActiveComposerDraftWorkspaceRevision, handleRefreshWorkspaceRevisionNotice,
    handleDismissWorkspaceRevisionNotice, noteNewTaskBoxEdit, attachmentFeedback,
    setAttachmentCapabilityNotice, setAttachmentFeedback, handleAddChatAttachmentFiles,
    handleRemoveChatAttachment, adoptChatAttachments, setDismissedCapabilityNoticeKey,
    capabilityNoticeSignature, effectiveAttachmentCapabilityNotice, handleRecoverRejectedComposerText,
  } = draftState
  const videoOffer = useStudioVideoOffer(input.conversationId ?? null, handleAddChatAttachmentFiles)
  const {
    dictationOwner, handleAppendVoiceTranscript, handleApplyVoiceDictation, queueAuthority,
    queueMigrationConflict, resolveQueueMigrationConflict, orderedChatModelOptions,
    selectedChatModelShortLabel, selectedChatModelTriggerShortLabel, availableChatModelIntelligenceSet,
    chatModelTriggerLabel, selectedChatModelIntelligenceLabel, chatModelTriggerTitle,
    chatModelFallbackNote, chatModelsLoadFailed, activeAgentRunMode, setChatModelPickerOpen,
    setChatModelPickerView, handleQueueAgentPrompt, handleRemoveQueuedPrompt, handleMakeQueuedPromptNext,
    handleEditQueuedPrompt, handleClearQueuedPrompts, handleMoveQueuedPrompt, submittedPromptGuard,
    handleSelectChatModelId, handleSelectChatRunModelChoice, handleSelectChatModelWithIntelligence,
    handleSelectChatModelIntelligence,
  } = composer
  useAgentChatSideChatModelRecovery({
    source: input.sideChatModelSource, workspaceId: input.selectedWorkspace.id, conversationKey: activeConversationKey,
    authorityIdentity: modelAuthorityIdentity, isCurrent: isActiveConversationChatStateCurrent && hasCurrentModelAuthority(),
    readOnly: chat.chatModelsReadOnlyPresentation || Boolean(input.readOnlyReason), status: chat.chatModelsStatus,
    selectedModelId: chat.selectedChatModelId ?? null,
    selectedModelChoice: chat.selectedChatRunChoice ?? chat.selectedChatModelChoice ?? input.conversation?.modelPreference?.modelChoice ?? null,
    options: accountAdjustedChatModelOptions, connections: chat.chatModelConnections,
    canCommit: () => activeConversationKeyRef.current === activeConversationKey && hasCurrentModelAuthority(),
    select: option => {
      if (!input.sideChatModelSource || !option.modelChoice || activeConversationKeyRef.current !== activeConversationKey || !hasCurrentModelAuthority()) return false
      const choice = structuredClone(option.modelChoice)
      dispatch({ type: "chat/setSelectedRunModelChoice", choice, modelId: option.id })
      patchActiveComposerDraft({ modelId: option.id, modelChoice: choice, reasoningEffort: null })
      setSelectedChatModelReasoning(null)
      // Repair only this side chat; do not change the app's last model or its parent.
      void requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/:param", input.selectedWorkspace.id, input.conversationId),
        { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ modelPreference: { modelChoice: choice, reasoningEffort: null } }), keepalive: true }).catch(() => undefined)
      return true
    },
    announce: setStudioFeedbackToast,
  })
  const run = useAgentChatRunStream(input, sessionState, access, draftState, composer, () => handleStopAgentRun)
  const transcript = useAgentChatTranscript(input, sessionState, access, draftState, run)
  const delivery = useAgentChatDelivery(input, sessionState, access, draftState, composer, run, transcript)
  const claudeResume = useClaudeResume({input, session: sessionState, access, run, draft: draftState, delivery})
  const {
    uiStateOverride, desktopAgentProjection, readDesktopAgentProjection, desktopAgentContextOccupancy,
    desktopAgentRevertState, desktopAgentRunHistory, handleCancelDesktopAgentRun, pendingRunHandoff,
    readPendingHandoffRunId, agentChatRunActivity, liveSettingNote, readWorkingRun, readWorkingRunId,
    composerFollowUpAttachments, pendingRecoveryChoices, handleRecoverDesktopAgentRun,
    handleSetConversationGoal, handlePauseActiveGoal, handleResumeActiveGoal, handleStopActiveGoal,
    handleCompleteActiveGoal, loadCodevalancheChatModels, restoreClaimedQueueRun, desktopRunControlActions,
  } = run
  const {
    isReadingSavedModel, hasNoModelOfItsOwn, chatScrollRef, anchorSpacerRef, scrollChatToBottom,
    handleChatScroll, handleChatWheel, watchedRun,
  } = transcript
  const {
    handleChangeComposerReferences, followUpCapability, handleSteerQueuedPrompt, handleDecideQueuedSteer,
    handleRunAgentLoop, queueFollowUpPrompt, noteBoxEdit, showReturnedDraftsInNewTask,
    submitDraftAfterPermission, continueAlternateModel, backgroundWorkRow, handleBackgroundWorkAction,
    handleStopAgentRun, stopFeedbackRunId, handleSubmitPreviewEvidencePrompt,
    revealComposerForAnnotationChips, submitEntryActions,
  } = delivery

  /** Explicit Retry preserves the row and resumes a durably paused backend queue. */
  async function handleRetryQueuedPrompt(promptId: string, previousFailureRowId?: string) {
    const ticket = captureCurrentModelAuthorityTicket()
    if (!ticket) return
    let accepted = false
    try { accepted = await queueAuthority.retryByPromptId(promptId, previousFailureRowId) } catch { /* refresh the uncertain result below */ }
    if (!isModelAuthorityTicketCurrent(ticket)) return
    if (!accepted) {
      await queueAuthority.refresh().catch(() => undefined)
      if (isModelAuthorityTicketCurrent(ticket)) input.setError(createCodevalancheStudioMessage("studio.core.queueRetryUnconfirmed"))
      return
    }
    input.setError(null)
    void queueAuthority.refresh()
  }

  // The latest press owns the checkmark, even when the same message is copied twice.
  const latestCopy = useRef<{ timer?: number } | null>(null)
  useEffect(() => () => {
    window.clearTimeout(latestCopy.current?.timer)
    latestCopy.current = null
  }, [activeConversationKey])

  // Resolves whether the clipboard took the text: the Copy buttons ignore it, and `/copy` (QSV-04) keeps its draft on false.
  async function handleCopyChatMessage(messageId: string, content: string, role?: "user" | "assistant"): Promise<boolean> {
    const previous = latestCopy.current
    const attempt: { timer?: number } = {}
    latestCopy.current = attempt
    if (previous?.timer !== undefined) {
      window.clearTimeout(previous.timer)
      dispatch({ type: "chat/setCopiedMessageId", messageId: null })
    }
    const current = () => latestCopy.current === attempt && activeConversationKeyRef.current === activeConversationKey
    const copied = await copyChatMessageToClipboard(content, role)
    if (!current()) return copied
    if (!copied) {
      input.setError(createCodevalancheStudioMessage("studio.core.copyIsBlockedInThisBrowserSelectTheMessageTextAndCopyItManually"))
      return false
    }
    input.setError(null)
    dispatch({ type: "chat/setCopiedMessageId", messageId })
    attempt.timer = window.setTimeout(() => {
      if (!current()) return
      latestCopy.current = null
      dispatch({ type: "chat/setCopiedMessageId", messageId: null })
    }, 1600)
    return true
  }
  const { handleBranchChatMessage, handleCreateConversationInWorkspace } = createAgentChatConversationActions({
    input, chat, selectedChatModelIntelligence, captureCurrentModelAuthorityTicket,
    isModelAuthorityTicketCurrent, getActiveComposerDraftWorkspaceRevision, setChatLifecycleAction,
    setStudioFeedbackToast, workspaceRevisionRef, router,
  })
  const { handleReviewFileDecision, handleReviewHunkComment, handleReviewHunkCommentEdit,
    handleReviewHunkCommentDelete, handleApplyHunkChoices } = createAgentChatAiReviewHandlers({
    input, state: aiReviewState, workspaceRevisionWorkspaceIdRef, setStudioFeedbackToast, router,
  })
  const { sidePanelContent, isSidePanelExpanded } = useAgentChatSidePanel({ input, chat, dispatch, patchActiveComposerDraft, chatInputRef,
    handleSubmitPreviewEvidencePrompt, nativePermissionAdmission, modelAuthorityIdentity, isActiveConversationChatStateCurrent,
    hasCurrentModelAuthority, selectedRunModelChoice, selectedModelSeesImages: selectedChatModel?.seesImages === true,
    pageCommentsToComposer: agentHandoffExcludedConnectionIds(chat.chatConfiguredConnectionInventory?.entries).has(selectedRunModelChoice?.connectionId ?? "") })
  const promptTimelineItems = buildCodevalancheStudioPromptTimelineItems({
    serverEntries: input.conversation?.entries || [],
    localEntries: chat.localEntries,
  })
  const handoffControl = useAgentChatHandoffControl({ input, chat, activeConversationKey, activeConversationKeyRef, hasCurrentModelAuthority, agentChatRunActivity,
    activeStudioRunRegistry, admissionCancelLatchRef, readPendingHandoffRunId, accountAdjustedChatModelOptions, selectedChatModel, router, workspaceRevisionRef,
    nativeDiscovery, nativePermissionEntryPoint, handleSelectChatModelId, patchActiveComposerDraft, submitDraftAfterPermission,
    coordinatorSurface, modelAuthorityEpoch, chatInputRef, getConversationChatState, handleStopAgentRun })
  // The panes are the shell's siblings of this conversation (owner, 14 Oct
  // 2026); what is rendered here is their portal, so the annotation chips
  // context above still reaches the Browser pane.
  return (
    <AgentHandoffHeaderSlotProvider value={handoffControl}>
    <SentMessageEditProvider input={input} session={sessionState} access={access} run={run} draft={draftState} delivery={delivery}>
    <UnreadMessageProvider conversationId={input.conversationId} session={sessionState} draft={draftState} composer={composer} run={run} delivery={delivery}>
    <SuggestedTaskProvider input={input} session={sessionState} access={access} run={run} draft={draftState} delivery={delivery}>
    <VideoAnnotationProvider
      workspaceId={input.selectedWorkspace.id}
      scope={JSON.stringify([sessionState.modelAuthorityIdentity, activeConversationKey])}
      remove={annotationChips.remove}
      sink={isActiveConversationChatStateCurrent && !input.readOnlyReason && !uiStateOverride &&
        !input.sideChatModelSource && !input.preserveConversationModelChoice ? annotationChips.sink : null}
    >
    <AgentChatBlockingSlotProvider>
    <div className="relative flex min-h-0 flex-1 flex-col">
      <section
        ref={input.composerHostRef}
        data-codevalanche-chat-workspace={input.selectedWorkspace.id}
        data-codevalanche-chat-conversation={input.conversationId}
        aria-hidden={isSidePanelExpanded || undefined}
        className={`flex min-h-0 flex-1 flex-col overflow-hidden${isSidePanelExpanded ? " invisible" : ""}`}
      >
        {input.chatHeader ? <div className="shrink-0">{input.chatHeader}</div> : null}

        <div className="relative min-h-0 flex-1">
          <CodevalancheStudioPromptTimeline
            prompts={promptTimelineItems}
            scrollContainerRef={chatScrollRef} conversationKey={input.conversationId}
          />
          <AgentChatStopPresentation stop={handleStopAgentRun} feedbackRunId={!uiStateOverride && !pendingRunHandoff ? stopFeedbackRunId : null}>
          <CodevalancheStudioChatPanel
            claudeResume={coordinatorSurface || annotationChips.chips.length ? null : claudeResume}
            arcadeCurrent={() => isActiveConversationChatStateCurrent && !isSidePanelExpanded && !uiStateOverride && !pendingRunHandoff}
            composerDraftStorageSubject={input.composerDraftStorageSubject}
            workspaces={input.workspaces}
            selectedWorkspace={input.selectedWorkspace}
            workspaceTree={input.workspaceTree}
            conversationId={input.conversationId}
            projectScopedDraft={input.projectScopedDraft}
            readOnlyReason={input.readOnlyReason ?? null}
            intakeReport={input.intakeReport}
            conversation={conversationWithAttention}
            agentLoopHistory={input.agentLoopHistory}
            historyIncomplete={input.historyIncomplete}
            historyOlderRemaining={input.historyOlderRemaining}
            onRetryHistory={input.onRetryHistory}
            historyLoading={input.historyLoading}
            onRequestWholeHistory={input.onRequestWholeHistory}
            activityLedger={uiStateOverride ? uiStateOverride.activityLedger ?? null : input.activityLedger}
            latestRun={chat.latestRun}
            runPlan={chat.plan}
            // The brief shows on the project's first empty state: the draft of a
            // project with no conversations (the shell passes it only then).
            showInitialBrief={uiStateOverride?.showInitialBrief ?? (isDraftWorkspaceConversationId(input.conversationId) && input.intakeReport?.brief.suppliedByUser === true)}
            pendingPrompt={uiStateOverride ? uiStateOverride.pendingPrompt ?? null : (chat.pendingPrompt ? readAgentChatDraftDisplayBody(chat.pendingPrompt) : null)}
            pendingPromptCreatedAt={uiStateOverride ? uiStateOverride.pendingPromptCreatedAt ?? null : (chat.pendingPrompt?.createdAt || null)}
            pendingPromptAttachments={chat.pendingPrompt?.attachments || []}
            pendingPromptProviderDriverId={uiStateOverride ? null : chat.pendingPrompt?.modelChoice?.driverId ?? null}
            queuedPrompts={uiStateOverride?.queuedPrompts ?? chat.queuedPrompts}
            localEntries={uiStateOverride?.localEntries ?? chat.localEntries}
            workspaceRevisionNotice={uiStateOverride ? uiStateOverride.workspaceRevisionNotice ?? null : workspaceRevisionNotice}
            chatModelNotices={chatModelNotices.notices}
            onOpenQueuedPromptInSideChat={input.onOpenQueuedPromptInSideChat}
            desktopAgentProjection={uiStateOverride ? uiStateOverride.projection : pendingRunHandoff ? null : desktopAgentProjection}
            admittedDesktopRunId={!uiStateOverride && !pendingRunHandoff && agentChatRunActivity.isRunning
              ? activeStudioRunRegistry.getServerRunId(activeConversationKey) : null}
            contextOccupancySnapshot={uiStateOverride ? uiStateOverride.contextOccupancySnapshot ?? null : desktopAgentContextOccupancy}
            desktopAgentRunHistory={uiStateOverride?.runHistory ?? desktopAgentRunHistory}
            usageLimitWarning={uiStateOverride ? uiStateOverride.usageLimitWarning ?? null : usageLimitWarning.warning}
            onDismissUsageLimitWarning={usageLimitWarning.dismiss}
            providerUsageLimitFlags={usageLimitWarning.limitFlags}
            followUpCapability={uiStateOverride?.followUpCapability ?? followUpCapability}
            followUpSteers={uiStateOverride?.followUpSteers
              ? uiStateOverride.followUpSteers.map((steer) => ({ ...steer, conversationKey: activeConversationKey }))
              : steerReceipts.receipts}
            followUpHarnessLabel={selectedHarnessLabel}
            activeGoal={uiStateOverride ? uiStateOverride.activeGoal ?? null : activeGoal}
            conversationGoals={uiStateOverride?.conversationGoals ?? conversationGoals}
            goalListVisible={uiStateOverride?.goalListVisible ?? goalListVisible}
            goalNowMs={goalNowMs}
            goalActionPending={goalActionPending}
            onCancelDesktopAgentRun={() => handleCancelDesktopAgentRun()}
            onRecoverDesktopAgentRun={handleRecoverDesktopAgentRun}
            onSubmitDesktopAgentUserQuestion={desktopRunControlActions.handleSubmitDesktopAgentUserQuestion}
            onAnswerDesktopAgentElicitation={desktopRunControlActions.handleAnswerDesktopAgentElicitation}
            onApproveDesktopAgentApproval={desktopRunControlActions.handleApproveDesktopAgentApproval}
            onDenyDesktopAgentApproval={desktopRunControlActions.handleDenyDesktopAgentApproval}
            onPauseActiveGoal={handlePauseActiveGoal}
            onCompleteActiveGoal={handleCompleteActiveGoal}
            onResumeActiveGoal={handleResumeActiveGoal}
            onStopActiveGoal={handleStopActiveGoal}
            onSetConversationGoal={handleSetConversationGoal}
            desktopAgentRevertState={desktopAgentRevertState}
            runningStatusLabel={
              uiStateOverride?.runningStatusLabel ||
              watchedRun.approvalLabel || chat.runningStatusLabel ||
              watchedRun.label ||
              studioT("studio.core.startingWorkspaceRun")
            }
            runningMode={activeAgentRunMode}
            runningElapsedMs={uiStateOverride?.runningElapsedMs ?? watchedRun.elapsedMs ?? chat.runningElapsedMs}
            latestReviewCompare={input.latestReviewCompare}
            latestReviewRunId={input.latestReviewRunId}
            runningReviewCompare={chat.isRunningAgent && activeAgentRunMode === "write" && runningReviewHasAcceptedWrite ? runningReviewCompare : null}
            copiedChatMessageId={chat.copiedChatMessageId}
            collapsedChangedFilesByMessageId={chat.collapsedChangedFilesByMessageId}
            showScrollToBottom={chat.showScrollToBottom}
            chatScrollRef={chatScrollRef}
            anchorSpacerRef={anchorSpacerRef}
            chatInputRef={chatInputRef}
            agentPrompt={uiStateOverride?.agentPrompt ?? chat.agentPrompt}
            composerReferences={uiStateOverride?.composerReferences ?? chat.composerReferences}
            onChangeComposerReferences={handleChangeComposerReferences}
            pendingAttachments={uiStateOverride?.pendingAttachments ?? composerFollowUpAttachments}
            composerHasAnnotationNotes={annotationChips.chips.some((chip) => Boolean(chip.note?.trim()) || Boolean(chip.tweaks?.length))}
            composerAnnotationChips={(
              <>
                {videoOffer.chip}
                <CodevalancheStudioComposerFigmaChip conversationId={input.conversationId ?? null} />
                <CodevalancheStudioComposerAnnotationChips chips={annotationChips.chips} onRemove={annotationChips.remove}
                  includePictures={annotationChips.includePictures} onIncludePicturesChange={annotationChips.setIncludePictures} />
              </>
            )}
            isSubmittingPrompt={uiStateOverride?.isSubmittingPrompt ?? (isAgentChatSubmissionPresentationVisible(
              submissionPresentation,
              activeConversationKey,
            ))}
            isRunningAgent={uiStateOverride?.isRunningAgent ?? agentChatRunActivity.isRunning}
            isPendingInitialStartNow={() => admissionCancelLatchRef.current.hasPendingInitialStart(activeConversationKeyRef.current)
              || activeStudioRunRegistry.isAwaitingServerRun(activeConversationKeyRef.current)}
            recoveryContinuePending={pendingRecoveryChoices.hasPending(activeConversationKey) || !!pendingRunHandoff}
            isRecoveryContinuePendingNow={() => pendingRecoveryChoices.hasPending(activeConversationKeyRef.current) || !!readPendingHandoffRunId()}
            chatModelPickerAnchor={chat.chatModelPickerAnchor}
            chatModelPickerRef={chatModelPickerRef}
            chatModelsStatus={uiStateOverride?.chatModelsStatus ?? (isReadingSavedModel ? "loading" : chat.chatModelsStatus)} hasNoModelOfItsOwn={hasNoModelOfItsOwn}
            availableChatModelIntelligenceSet={availableChatModelIntelligenceSet}
            chatModelHarnessAvailability={chatModelHarnessAvailability}
            providerConnections={chat.chatModelConnections}
            providerCatalogs={chat.chatProviderCatalogs}
            defaultChatModelId={terminalDefaultChatModelId}
            chatModelFallbackNote={uiStateOverride?.chatModelFallbackNote ?? chatModelFallbackNote}
            chatModelsLoadFailed={chatModelsLoadFailed}
            onRetryChatModels={() => void loadCodevalancheChatModels()}
            chatModelPickerOpen={chat.chatModelPickerOpen}
            orderedChatModelOptions={orderedChatModelOptions}
            nativeChatModelOptions={chat.chatModelOptions}
            chatModelAccountSelections={chatModelAccountSelections}
            selectedChatModel={uiStateOverride?.selectedChatModel ?? selectedChatModel}
            selectedEffortModel={uiStateOverride?.selectedChatModel ?? selectedEffortModel}
            nativePermissionCatalog={nativePermissionCatalog}
            nativePermissionDiscoveryStatus={nativePermissionDiscoveryStatus}
            nativePermissionPolicyReady={permissionDiscovery.policyReady}
            nativePermissionVocabulary={permissionDiscovery.vocabulary}
            nativePermissionPreferredProfileId={nativePermissionPreferredProfileId}
            nativePermission={nativePermission}
            dismissPermissionSaveError={access.dismissPermissionSaveError}
            nativePermissionHasPendingSelection={nativePermissionHasPendingSelection || shouldSuppressNativePermissionReport(desktopAgentProjection?.runId)}
            onRetryNativePermissionDiscovery={permissionDiscovery.retry}
            onSelectNativePermission={withAgentChatLiveNativePermission(handleSelectNativePermission, readWorkingRunId, liveSettingNote.report, () => desktopAgentProjection?.runId)}
            liveSettingNote={liveSettingNote.note}
            selectedChatModelId={chat.selectedChatModelId}
            selectedChatRunModelChoice={chat.selectedChatRunChoice ?? chat.selectedChatModelChoice}
            configuredConnectionInventory={chat.chatConfiguredConnectionInventory}
            onSelectChatRunModelChoice={handleSelectChatRunModelChoice}
            selectedChatModelIntelligence={selectedChatModelIntelligence}
            selectedChatModelIntelligenceLabel={selectedChatModelIntelligenceLabel}
            selectedChatModelShortLabel={selectedChatModelShortLabel}
            selectedChatModelTriggerShortLabel={selectedChatModelTriggerShortLabel}
            chatModelTriggerLabel={chatModelTriggerLabel}
            chatModelTriggerTitle={chatModelTriggerTitle}
            chatModelPickerView={chat.chatModelPickerView}
            desktopModeEnabled={readCodevalancheDesktopModeFromGlobal().enabled}
            onScroll={handleChatScroll}
            onWheel={handleChatWheel}
            onScrollToBottom={scrollChatToBottom}
            onReviewRunningChanges={handleOpenRunningReviewChanges}
            onRunAgentLoop={input.preserveConversationModelChoice ? handleRunAgentLoop : submitEntryActions.handleRunAgentLoop}
            continueAlternateModel={continueAlternateModel}
            composerExecutionContext={composerDraftRef.current?.executionContext}
            onChangeComposerExecutionContext={(executionContext: import("../../../../lib/codevalanche/workspace/workspaceExecutionContext.ts").CodevalancheComposerExecutionContext) => patchActiveComposerDraft({ executionContext })}
            onComposerValidationError={input.setError}
            onQueueAgentPrompt={handleQueueAgentPrompt}
            renderWaitingMessageActions={uiStateOverride ? undefined : row => {
              const generation = queueAuthority.captureExpectation()?.queueGeneration
              return <WaitingMessageActions key={JSON.stringify([activeConversationKey, modelAuthorityEpoch, row.queueRowId, generation])}
                owner={{ storage: waitingDrafts, generation,
                  tenantId: input.composerDraftStorageSubject.tenantId, userId: input.composerDraftStorageSubject.userId,
                  workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId || "default" }}
                row={row} change={queueAuthority.changeWaitingMessage}
                warn={() => {
                  if (activeConversationKeyRef.current === activeConversationKey && hasCurrentModelAuthority()) {
                    setStudioFeedbackToast({ kind: "error", message: studioT("studio.queue.changeUnconfirmed") })
                  }
                }} />
            }}
            onRemoveQueuedPrompt={uiStateOverride?.demo.onRemoveQueuedPrompt ?? handleRemoveQueuedPrompt}
            onMoveQueuedPrompt={uiStateOverride?.demo.onMoveQueuedPrompt ?? handleMoveQueuedPrompt}
            onMakeQueuedPromptNext={uiStateOverride?.demo.onMakeQueuedPromptNext ?? handleMakeQueuedPromptNext}
            onSteerQueuedPrompt={(promptId) => { void handleSteerQueuedPrompt(promptId) }}
            onResendQueuedSteer={(promptId) => { void handleDecideQueuedSteer("resend", promptId) }}
            onDiscardQueuedSteer={(promptId) => { void handleDecideQueuedSteer("discard", promptId) }}
            onEditQueuedPrompt={handleEditQueuedPrompt}
            onClearQueuedPrompts={uiStateOverride?.demo.onClearQueuedPrompts ?? handleClearQueuedPrompts}
            onRetryQueuedPrompt={handleRetryQueuedPrompt}
            queueMigrationConflict={uiStateOverride?.queueMigrationConflict ?? queueMigrationConflict}
            onResolveQueueMigrationConflict={resolveQueueMigrationConflict}
            onRefreshWorkspaceRevisionNotice={handleRefreshWorkspaceRevisionNotice}
            onDismissWorkspaceRevisionNotice={handleDismissWorkspaceRevisionNotice}
            backgroundWorkRow={backgroundWorkRow}
            onBackgroundWorkAction={handleBackgroundWorkAction}
            onChangeAgentPrompt={(prompt: string) => {
              noteAgentChatLeavingEdit(input, Boolean(materializingDraftsRef.current.get(activeConversationKey)), chat.agentPrompt, prompt)
              noteBoxEdit(prompt)
              submittedPromptGuard.handleChangeAgentPrompt(prompt)
              noteNewTaskBoxEdit(prompt)
              // Probe T03: the run's script is loaded before Send, not in its connection queue.
              warmAgentChatDesktopProtocolRunLifecycle(prompt)
              prepareAgentTurnUndo(input.selectedWorkspace.id, prompt)
            }}
            onRecoverRejectedComposerText={handleRecoverRejectedComposerText}
            onAppendVoiceTranscript={handleAppendVoiceTranscript}
            onApplyVoiceDictation={handleApplyVoiceDictation}
            dictationOwnerId={dictationOwner.token}
            onAddAttachmentFiles={videoOffer.add}
            onOfferLargeAttachment={videoOffer.addLarge}
            onRemoveAttachment={uiStateOverride?.demo.onRemoveAttachment ?? handleRemoveChatAttachment}
            attachmentFeedback={uiStateOverride ? uiStateOverride.attachmentFeedback ?? null : attachmentFeedback}
            attachmentCapabilityNotice={uiStateOverride ? uiStateOverride.attachmentCapabilityNotice ?? null : effectiveAttachmentCapabilityNotice}
            onDismissAttachmentFeedback={() => setAttachmentFeedback(null)}
            onAttachmentPickerNotice={setAttachmentFeedback}
            onDismissAttachmentCapabilityNotice={() => {
              setAttachmentCapabilityNotice(null)
              setDismissedCapabilityNoticeKey(capabilityNoticeSignature)
            }}
            onCopyChatMessage={handleCopyChatMessage}
            onBranchChatMessage={(messageId, body, run) => void handleBranchChatMessage({ messageId, body, run })}
            onToggleChangedFiles={(messageId) => dispatch({ type: "chat/toggleChangedFiles", messageId })}
            onUndoChangedFiles={handleUndoChangedFiles}
            onReviewFileDecision={(runId, path, decision, diffSha256, operationId) =>
              void handleReviewFileDecision({ runId, path, decision, diffSha256, operationId })}
            onReviewHunkDecision={(runId, path, hunkId, decision, diffSha256) =>
              handleReviewFileDecision({
                runId,
                path,
                hunkId,
                decision,
                diffSha256,
                scope: "hunk",
              })}
            onApplyHunkChoices={handleApplyHunkChoices}
            onReviewHunkComment={handleReviewHunkComment}
            onReviewHunkCommentEdit={handleReviewHunkCommentEdit}
            onReviewHunkCommentDelete={handleReviewHunkCommentDelete}
            aiReviewDecisions={aiReviewDecisions}
            aiReviewComments={aiReviewComments}
            lifecycleAction={chatLifecycleAction}
            onStopAgentRun={() => handleStopAgentRun()}
            onSetChatModelPickerOpen={setChatModelPickerOpen}
            onSelectChatModelIntelligence={withAgentChatLiveEffort(handleSelectChatModelIntelligence, { runId: readWorkingRunId, modelChoice: () => selectedChatModel?.modelChoice }, liveSettingNote.report)}
            onSelectChatModelWithIntelligence={withAgentChatLiveModelAndEffort(handleSelectChatModelWithIntelligence, { runId: readWorkingRunId, selectedModelId: () => chat.selectedChatModelId, modelChoice: () => selectedChatModel?.modelChoice }, liveSettingNote.report)}
            onSelectChatModelId={withAgentChatLiveModel(handleSelectChatModelId, readWorkingRunId, liveSettingNote.report)}
            onSetChatModelPickerView={setChatModelPickerView}
            onCreateConversationInWorkspace={handleCreateConversationInWorkspace}
          />
          </AgentChatStopPresentation>
        </div>
      </section>
      {/* Annotate mode (Browser panel) adds its picks to this composer. */}
      <StudioAnnotationChipsContext.Provider value={annotationChips.sink}>
        <PageAgentTurnProvider workspaceId={input.selectedWorkspace.id} conversationId={input.conversationId}
          isRunning={isActiveConversationChatStateCurrent && agentChatRunActivity.isRunning} pendingId={chat.pendingPrompt?.id}>
          {sidePanelContent}
        </PageAgentTurnProvider>
      </StudioAnnotationChipsContext.Provider>
    </div>
    </AgentChatBlockingSlotProvider>
    </VideoAnnotationProvider>
    </SuggestedTaskProvider>
    </UnreadMessageProvider>
    </SentMessageEditProvider>
    </AgentHandoffHeaderSlotProvider>
  )
}
