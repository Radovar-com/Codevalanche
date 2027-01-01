"use client"
import { useCodevalancheStudioCoordinatorModelPicker } from "../codevalancheStudioCoordinatorContext.tsx"
import { acceptCodevalancheBrowserDraftMaterialization } from "../codevalancheStudioBrowserDraftMaterialization.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import { useAgentChatDictationOwner } from "./useAgentChatDictationOwner.ts"
import { useEffect } from "react"
import { useAgentChatQuickAskEvent } from "./useAgentChatQuickAskEvent"
import { createAgentChatModelSelectionResolvers, createAgentChatModelSelectionHandlers } from "./agentChatModelSelectionActions"
import { useAgentChatRetiredModelSuccessor } from "./useAgentChatRetiredModelSuccessor"
import { projectQueueSnapshotToRunPrompts, type QueueAuthoritySnapshot } from "./agentChatQueueAuthorityClient"
import { useAgentChatQueueAuthority } from "./agentChatQueueAuthorityHook.ts"
import type { createAgentChatQueueSettlement } from "./agentChatQueueSettlement.ts"
import { useLegacyQueueMigration } from "./useLegacyQueueMigration"
import { buildStudioConversationHref } from "./agentChatContainerHelpers"
import { useAgentChatSubmittedPromptGuard } from "./agentChatSubmittedDraftRestore"
import type { createAgentChatSubmittedDraftLifecycleHandlers } from "./agentChatSubmittedDraftLifecycleOwner"
import { carryAgentChatNewTaskBox, openAgentChatNextNewTask } from "./useAgentChatNewTaskBox"
import { buildStudioChatConversationKey } from "./studioConversationChatState"
import { useStudioComposerController } from "./useStudioComposerController"
import type { createAgentChatWorkingRunReader } from "./agentChatRunActivity.ts"
import type { useAgentChatSessionState } from "./useAgentChatSessionState"
import type { useAgentChatModelAccess } from "./useAgentChatModelAccess"
import type { useAgentChatDraftAttachments } from "./useAgentChatDraftAttachments"

export function useAgentChatComposerQueue(
  input: AgentChatContainerProps,
  sessionState: ReturnType<typeof useAgentChatSessionState>,
  access: ReturnType<typeof useAgentChatModelAccess>,
  draftState: ReturnType<typeof useAgentChatDraftAttachments>,
  readWorkingRun: ReturnType<typeof createAgentChatWorkingRunReader>,
  restoreClaimedQueueRun: ReturnType<typeof createAgentChatQueueSettlement>["restoreClaimedQueueRun"],
  showReturnedDraftsInNewTask: ReturnType<typeof createAgentChatSubmittedDraftLifecycleHandlers>["showReturnedDraftsInNewTask"],
) {
  const {
    router, dispatch, activeConversationKey, modelAuthorityEpoch, selectedChatModelReasoning,
    setSelectedChatModelReasoning, setChatModelAccountMemory, chatModelAccountSelections,
    chatModelHarnessSelections, setChatModelHarnessMemory, setWorkspaceRevisionNotice, chatModelNotices,
    setStudioFeedbackToast, latestExplicitChatModelSelectionRef, chatInputRef, forgetAnnotationChips,
    workspaceRevisionRef, failedSendRetryMarkersRef, materializingDraftsRef, activeStudioRunRegistry,
    activeConversationKeyRef, getConversationChatState, dispatchChatActionForConversation,
    readQueuedPrompts, replaceQueuedPrompts, isActiveConversationChatStateCurrent, chat,
  } = sessionState
  const {
    captureModelAuthorityTicket, hasCurrentModelAuthority, rejectStaleModelAuthorityAction,
    isModelAuthorityTicketCurrent, accountAdjustedChatModelOptions, chatWithAccountSelections,
    selectedChatModel, selectedEffortModel, selectedRunModelChoice, nativeDiscovery, nativePermission,
    readNativePermissionForSubmit, adoptNativePermissionSelectionsForConversation,
    selectedChatModelIntelligence,
  } = access
  const {
    composerDraftRef, readLeftBehindNewTaskDraft, writeMaterializedComposerDraft, patchActiveComposerDraft,
    patchStoredComposerDraft, replaceNewTaskComposerDraft, getActiveComposerDraftWorkspaceRevision,
    getLatestObservedWorkspaceRevision, noteNewTaskBoxEdit, setAttachmentFeedback,
  } = draftState

  const { dictationOwner, handleAppendVoiceTranscript, handleApplyVoiceDictation } = useAgentChatDictationOwner({ input, activeConversationKey,
    activeConversationKeyRef, chatInputRef, getConversationChatState, dispatchChatActionForConversation, patchStoredComposerDraft,
    // Read when called: the guard is declared further down this component.
    readSubmittedPromptGuard: () => ({ ...submittedPromptGuard, handleChangeAgentPrompt: (prompt) => { submittedPromptGuard.handleChangeAgentPrompt(prompt); noteNewTaskBoxEdit(prompt) } }),
    openNextNewTask: (draftConversationKey, draft, left) => openAgentChatNextNewTask({ input, materializingDraftsRef, failedSendRetryMarkersRef, replaceNewTaskComposerDraft,
      setNativePermissionSelections: nativeDiscovery.setNativePermissionSelections, showReturnedDraftsInNewTask }, draftConversationKey, left ? { ...draft, references: left.references, leftBehind: true } : draft), readLeftBehindNewTaskDraft,
    chat, selectedRunModelChoice, selectedChatModelIntelligence, selectedEffortModel, workspaceRevisionRef, dispatch, forgetAnnotationChips, setAttachmentFeedback })
  useAgentChatQuickAskEvent({ input, chat, dispatch, patchActiveComposerDraft, chatInputRef }) // W6-TRAY: Quick Ask into the draft on screen
  const applyQueueAuthoritySnapshot = (snapshot: QueueAuthoritySnapshot) => {
    if (!hasCurrentModelAuthority()) return
    const snapshotAuthorityTicket = captureModelAuthorityTicket()
    if (!isModelAuthorityTicketCurrent(snapshotAuthorityTicket)) return
    replaceQueuedPrompts(projectQueueSnapshotToRunPrompts(snapshot))
    restoreClaimedQueueRun(snapshot, activeConversationKey, snapshotAuthorityTicket)
  }
  const queueAuthority = useAgentChatQueueAuthority({
    workspaceId: input.selectedWorkspace.id,
    conversationId: input.conversationId || "default",
    authorityKey: modelAuthorityEpoch,
    applySnapshot: applyQueueAuthoritySnapshot,
    onConversationMaterialized: (transfer) => {
      acceptCodevalancheBrowserDraftMaterialization(transfer)
      if (activeConversationKeyRef.current !== buildStudioChatConversationKey(transfer.workspaceId, transfer.fromConversationId)) return
      // N4 / B19: the queued New task's picks go with the conversation it became.
      adoptNativePermissionSelectionsForConversation(transfer.fromConversationId, transfer.toConversationId)
      carryAgentChatNewTaskBox({ composerDraftRef, chatInputRef, dispatchChatActionForConversation, patchActiveComposerDraft, writeMaterializedComposerDraft }, transfer)
      router.push(buildStudioConversationHref(transfer.workspaceId, transfer.toConversationId))
    },
    onRefused: (reason) => {
      if (reason.startsWith("stale_")) {
        setStudioFeedbackToast({
          kind: "success",
          message: studioT("studio.core.queueChangedElsewhereRefreshedToTheAuthoritativeOrder"),
        })
      }
    },
  })
  const { queueMigrationConflict, resolveQueueMigrationConflict } = useLegacyQueueMigration(
    input.selectedWorkspace.id, input.conversationId || "default", queueAuthority, setStudioFeedbackToast,
  )
  const {
    orderedChatModelOptions,
    selectedChatModelShortLabel,
    selectedChatModelTriggerShortLabel,
    availableChatModelIntelligenceSet,
    chatModelTriggerLabel,
    selectedChatModelIntelligenceLabel,
    chatModelTriggerTitle,
    chatModelFallbackNote,
    chatModelsLoadFailed,
    activeAgentRunMode,
    setChatModelPickerOpen,
    setChatModelPickerView,
    handleChangeAgentPrompt,
    handleSelectChatModelIntelligence: handleSelectChatModelIntelligenceBase,
    handleSelectChatModelId: handleSelectChatModelIdBase,
    handleSelectChatModelWithIntelligence: handleSelectChatModelWithIntelligenceBase,
    handleQueueAgentPrompt,
    isEditingQueuedPrompt,
    handleRemoveQueuedPrompt,
    handleMakeQueuedPromptNext,
    handleEditQueuedPrompt,
    handleTakeQueuedPromptBack,
    handleClearQueuedPrompts,
    handleMoveQueuedPrompt,
  } = useStudioComposerController({
    composerDraftStorageSubject: input.composerDraftStorageSubject,
    nativePermission, readNativePermissionForSubmit,
    // The account-adjusted projection: the controller's selection decisions
    // and the picker's ordered options must carry the CHOSEN account's
    // modelChoice, not always the active one.
    chat: chatWithAccountSelections,
    isRunActive: () => readWorkingRun().isRunning,
    dispatch,
    queueAuthority,
    conversationId: input.conversationId,
    selectedWorkspaceId: input.selectedWorkspace.id,
    selectedChatModel, selectedEffortModel,
    selectedChatModelReasoning,
    selectedChatModelIntelligence,
    setSelectedChatModelReasoning,
    readQueuedPrompts,
    replaceQueuedPrompts,
    chatInputRef,
    patchActiveComposerDraft,
    getActiveComposerDraftWorkspaceRevision,
    getLatestObservedWorkspaceRevision,
    applyQueuedPromptWorkspaceRevision: (revision) => {
      workspaceRevisionRef.current = revision
      setWorkspaceRevisionNotice(null)
    },
    recordChatModelNotice: chatModelNotices.record,
    setStudioFeedbackToast,
    setError: input.setError,
  })
  const submittedPromptGuard = useAgentChatSubmittedPromptGuard({ activeConversationKeyRef, activeStudioRunRegistry, chatInputRef, composerDraftRef, dispatchChatActionForConversation, getConversationChatState, onChangeAgentPrompt: handleChangeAgentPrompt, patchActiveComposerDraft, patchStoredComposerDraft })
  useCodevalancheStudioCoordinatorModelPicker({ workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId,
    model: selectedChatModel, onOpen: () => setChatModelPickerOpen(true) })
  // An emptied box ends a failed send's retry: what is typed next is a new
  // message (lane L2-A, round 4).
  useEffect(() => {
    failedSendRetryMarkersRef.current.observePrompt(activeConversationKey, chat.agentPrompt)
  }, [activeConversationKey, chat.agentPrompt])
  useEffect(() => {
    latestExplicitChatModelSelectionRef.current = {
      conversationKey: activeConversationKey,
      modelAuthorityEpoch,
      modelId: null,
    }
  }, [activeConversationKey, modelAuthorityEpoch])
  const modelSelectionResolvers = createAgentChatModelSelectionResolvers({
    input, activeConversationKey, modelAuthorityEpoch, hasCurrentModelAuthority, latestExplicitChatModelSelectionRef,
    selectedChatModelReasoning, chat, chatWithAccountSelections, selectedChatModel, selectedChatModelIntelligence,
    accountAdjustedChatModelOptions, composerDraftRef,
  })
  const { resolveChatModelSelectionForSubmit } = modelSelectionResolvers
  // Both dimensions of the binding, always together: applying only one would
  // leave the draft describing a model the user did not pick.
  const { handleSelectChatModelId, handleSelectChatRunModelChoice,
    handleSelectChatModelWithIntelligence, handleSelectChatModelIntelligence } = createAgentChatModelSelectionHandlers({
    input, chat, activeConversationKey, chatModelAccountSelections, chatModelHarnessSelections,
    setChatModelAccountMemory, setChatModelHarnessMemory, rejectStaleModelAuthorityAction, hasCurrentModelAuthority,
    handleSelectChatModelIdBase, handleSelectChatModelWithIntelligenceBase, handleSelectChatModelIntelligenceBase,
    patchActiveComposerDraft, resolvers: modelSelectionResolvers, dispatch, setSelectedChatModelReasoning,
  })
  // Owner 20 Oct: a saved model the provider stopped listing moves to its newest sibling, said once.
  useAgentChatRetiredModelSuccessor({
    readOnlyCatalog: chat.chatModelsReadOnlyPresentation,
    isCurrent: isActiveConversationChatStateCurrent && !input.sideChatModelSource, conversationKey: activeConversationKey, status: chat.chatModelsStatus,
    selectedModelId: chat.selectedChatModelId ?? "", options: accountAdjustedChatModelOptions, connections: chat.chatModelConnections,
    selectModel: handleSelectChatModelId, announce: setStudioFeedbackToast,
  })

  return {
    dictationOwner, handleAppendVoiceTranscript, handleApplyVoiceDictation, queueAuthority,
    queueMigrationConflict, resolveQueueMigrationConflict, orderedChatModelOptions,
    selectedChatModelShortLabel, selectedChatModelTriggerShortLabel, availableChatModelIntelligenceSet,
    chatModelTriggerLabel, selectedChatModelIntelligenceLabel, chatModelTriggerTitle,
    chatModelFallbackNote, chatModelsLoadFailed, activeAgentRunMode, setChatModelPickerOpen,
    setChatModelPickerView, handleQueueAgentPrompt, isEditingQueuedPrompt, handleRemoveQueuedPrompt,
    handleMakeQueuedPromptNext, handleEditQueuedPrompt, handleTakeQueuedPromptBack, handleClearQueuedPrompts, handleMoveQueuedPrompt,
    submittedPromptGuard, resolveChatModelSelectionForSubmit, handleSelectChatModelId,
    handleSelectChatRunModelChoice, handleSelectChatModelWithIntelligence,
    handleSelectChatModelIntelligence,
  }
}
