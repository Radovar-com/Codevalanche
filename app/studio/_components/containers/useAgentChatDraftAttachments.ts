"use client"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import { startTransition, useRef, useState } from "react"
import { adaptCodevalancheChatModelOptionToPolicy } from "@/lib/desktop/codevalancheDesktopModelPickerUiBridge"
import { getChatModelRequestReasoningEffort } from "@/app/studio/_components/codevalancheChatModelPolicy"
import { useAgentChatWorkspaceRevisionActions } from "./useAgentChatDraftContinuity"
import { selectAgentChatFollowUpAttachments } from "./agentChatFollowUpAttachments"
import { buildAgentChatRunChoiceSelection } from "./agentChatNativeDefaultSelection.ts"
import { buildStudioLargePasteRecoveryPrompt, resolveStudioChatEffectiveAttachmentCapabilityNotice } from "./studioChatAttachmentModel"
import { noteAgentChatNewTaskBoxEdit } from "./useAgentChatNewTaskBox"
import { useStudioComposerDraft } from "./useStudioComposerDraft"
import { useStudioChatAttachments } from "./useStudioChatAttachments"
import type { createAgentChatWorkingRunReader } from "./agentChatRunActivity.ts"
import { dispatchCodevalancheStudioWorkspaceFilesChanged } from "@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent"
import type { useAgentChatSessionState } from "./useAgentChatSessionState"
import type { useAgentChatModelAccess } from "./useAgentChatModelAccess"

export function useAgentChatDraftAttachments(
  input: AgentChatContainerProps,
  sessionState: ReturnType<typeof useAgentChatSessionState>,
  access: ReturnType<typeof useAgentChatModelAccess>,
  readWorkingRun: ReturnType<typeof createAgentChatWorkingRunReader>,
) {
  const {
    router, activeConversationKey, workspaceRevisionNotice, setWorkspaceRevisionNotice, chatInputRef,
    annotationChips, workspaceRevisionRef, latestObservedWorkspaceRevisionRef, materializingDraftsRef,
    activeConversationKeyRef, getConversationChatState, dispatchChatActionForConversation, chat,
  } = sessionState
  const { selectedChatModel, selectedEffortModel, selectedRunModelChoice, selectedChatModelId, selectedChatModelIntelligence } = access

  const {
    composerDraftRef, isComposerDraftScopeCurrent, readScopedComposerDraft,
    captureComposerDraftHydrationState,
    captureComposerDraftSubmissionState,
    takeMaterializedDraftEdit, readLeftBehindNewTaskDraft, writeMaterializedComposerDraft, isMaterializedContentCurrent,
    restoreComposerDraftContent,
    buildComposerDraftFromCurrentChat,
    patchActiveComposerDraft,
    patchStoredComposerDraft, replaceNewTaskComposerDraft,
    getComposerDraftWorkspaceRevision,
    getActiveComposerDraftWorkspaceRevision,
    updateActiveComposerDraftAttachments,
  } = useStudioComposerDraft({
    storageSubject: input.composerDraftStorageSubject,
    workspaceId: input.selectedWorkspace.id,
    conversationId: input.conversationId,
    selectedWorkspace: input.selectedWorkspace,
    workspaceRevisionRef,
    getDraftInputs: () => ({
      body: chat.agentPrompt,
      attachments: chat.pendingChatAttachments,
      attachmentBatchId: chat.attachmentBatchId,
      ...(selectedRunModelChoice ? buildAgentChatRunChoiceSelection(selectedRunModelChoice, chat.selectedChatModelId) : { modelId: chat.selectedChatModelId ?? "" }),
      reasoningEffort: getChatModelRequestReasoningEffort(adaptCodevalancheChatModelOptionToPolicy(selectedEffortModel), selectedChatModelIntelligence) ?? null,
      mode: "chat",
    }),
  })
  const {
    raiseWorkspaceRevisionNotice, getLatestObservedWorkspaceRevision, getWorkspaceRevisionSensitiveBaseline,
    setActiveComposerDraftWorkspaceRevision, handleRefreshWorkspaceRevisionNotice, handleDismissWorkspaceRevisionNotice,
  } = useAgentChatWorkspaceRevisionActions({
    chat, selectedWorkspace: input.selectedWorkspace, workspaceRevisionRef, latestObservedWorkspaceRevisionRef,
    getActiveComposerDraftWorkspaceRevision, patchActiveComposerDraft, workspaceRevisionNotice, setWorkspaceRevisionNotice,
    refreshWorkspace: () => {
      input.setError(null)
      startTransition(() => { dispatchCodevalancheStudioWorkspaceFilesChanged(); router.refresh() })
    },
  })
  const locallyRestoredComposerModelRef = useRef(false)
  const noteNewTaskBoxEdit = (body = chatInputRef.current?.value ?? "") => noteAgentChatNewTaskBoxEdit({ input, materializingDraftsRef, composerDraftRef, getConversationChatState, dispatchChatActionForConversation }, activeConversationKey, body)
  const readComposerFollowUpAttachments = (state = getConversationChatState(activeConversationKey), isRunning = readWorkingRun().isRunning) =>
    selectAgentChatFollowUpAttachments({ isRunning, pendingChatAttachments: state.pendingChatAttachments, runningPrompt: state.pendingPrompt })
  const {
    attachmentFeedback,
    attachmentCapabilityNotice,
    setAttachmentCapabilityNotice,
    setAttachmentFeedback,
    handleAddChatAttachmentFiles,
    uploadTransientChatAttachmentFile,
    handleRemoveChatAttachment, adoptChatAttachments,
  } = useStudioChatAttachments({
    conversationKey: activeConversationKey,
    workspaceId: input.selectedWorkspace.id,
    hasWorkspace: Boolean(input.selectedWorkspace),
    getAttachmentInputs: () => ({
      // The message's own files: the running turn's hidden ones fill no slot.
      pendingChatAttachments: readComposerFollowUpAttachments(),
      attachmentBatchId: chat.attachmentBatchId,
      selectedModelId: chat.selectedChatModelId,
      selectedModelSeesImages: selectedChatModel?.seesImages === true,
    }),
    dispatch: (action) => dispatchChatActionForConversation(activeConversationKey, action),
    setError: (message) => {
      if (activeConversationKeyRef.current === activeConversationKey) input.setError(message)
    },
    updateActiveComposerDraftAttachments: (...change) => { updateActiveComposerDraftAttachments(...change); noteNewTaskBoxEdit() },
  })
  const [dismissedCapabilityNoticeKey, setDismissedCapabilityNoticeKey] = useState<string | null>(null)
  const pendingImageCount = readComposerFollowUpAttachments(getConversationChatState(activeConversationKey), false).filter((attachment) => attachment.kind === "image").length
  const annotationImageCount = annotationChips.chips.filter(
    (chip) => Boolean(chip.image) && (!chip.image!.askBeforeSending || annotationChips.includePictures),
  ).length
  const capabilityNoticeSignature = `${activeConversationKey}|${selectedChatModelId ?? ""}|${selectedRunModelChoice?.driverId ?? selectedChatModel?.modelChoice?.driverId ?? ""}|${pendingImageCount}|${annotationImageCount}`
  const effectiveAttachmentCapabilityNotice = resolveStudioChatEffectiveAttachmentCapabilityNotice({
    selectedModelId: selectedChatModelId,
    selectedDriverId: selectedRunModelChoice?.driverId ?? selectedChatModel?.modelChoice?.driverId ?? null,
    selectedModelSeesImages: selectedChatModel?.seesImages === true,
    pendingImageCount,
    annotationImageCount,
    explicitNotice: attachmentCapabilityNotice,
    dismissed: dismissedCapabilityNoticeKey === capabilityNoticeSignature,
  })
  function handleRecoverRejectedComposerText(text: string) {
    const prompt = getConversationChatState(activeConversationKey).agentPrompt
    if (prompt.includes(text)) return prompt
    const restored = buildStudioLargePasteRecoveryPrompt(prompt, text)
    dispatchChatActionForConversation(activeConversationKey, { type: "chat/setPrompt", prompt: restored })
    patchStoredComposerDraft(input.conversationId, { body: restored, pendingAdmissionKey: undefined }); noteNewTaskBoxEdit(restored)
    return restored
  }

  return {
    composerDraftRef, isComposerDraftScopeCurrent, readScopedComposerDraft, captureComposerDraftHydrationState, captureComposerDraftSubmissionState,
    takeMaterializedDraftEdit, readLeftBehindNewTaskDraft, writeMaterializedComposerDraft,
    isMaterializedContentCurrent, restoreComposerDraftContent, buildComposerDraftFromCurrentChat,
    patchActiveComposerDraft, patchStoredComposerDraft, replaceNewTaskComposerDraft,
    getComposerDraftWorkspaceRevision, getActiveComposerDraftWorkspaceRevision,
    raiseWorkspaceRevisionNotice, getLatestObservedWorkspaceRevision,
    getWorkspaceRevisionSensitiveBaseline, setActiveComposerDraftWorkspaceRevision,
    handleRefreshWorkspaceRevisionNotice, handleDismissWorkspaceRevisionNotice,
    locallyRestoredComposerModelRef, noteNewTaskBoxEdit, readComposerFollowUpAttachments,
    attachmentFeedback, setAttachmentCapabilityNotice, setAttachmentFeedback, handleAddChatAttachmentFiles,
    uploadTransientChatAttachmentFile, handleRemoveChatAttachment, adoptChatAttachments,
    setDismissedCapabilityNoticeKey, capabilityNoticeSignature, effectiveAttachmentCapabilityNotice,
    handleRecoverRejectedComposerText,
  }
}
