"use client"

import { githubTaskDraftStorageKey, restoreGithubTaskQueuedDraft, type GithubTaskDraftSubject } from "../githubTaskDraftStorage.ts"
import { buildGithubTaskSubmission } from "../githubTaskSubmission.ts"
import { StudioContainerError } from "./studioContainerErrors.ts"
import { splitCodevalancheFigmaContextPrompt } from "@/lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts"

import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { translateCodevalancheSettings as settingsT } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import type { AgentChatQueueAuthority } from "./agentChatQueueAuthorityClient.ts"
import {
  buildAgentChatQueuedRunPromptEditWithPermission,
  runStudioQueuedPromptCommand,
  runStudioQueuedPromptEnqueue,
} from "./agentChatQueueAuthorityClient.ts"

import type { Dispatch, RefObject, SetStateAction } from "react"
import { useRef } from "react"

import {
  getChatModelIntelligenceLabel,
  getChatModelIntelligenceSet,
  getChatModelShortLabel,
  getChatModelTriggerShortLabel,
  type ChatModelIntelligenceLevel,
  type CodevalancheChatModelOption,
} from "@/app/studio/_components/CodevalancheStudioModelPicker"
import { adaptCodevalancheChatModelOptionToPolicy } from "@/lib/desktop/codevalancheDesktopModelPickerUiBridge"
import { formatCodevalancheStudioModelIdAsName } from "@/app/studio/_components/codevalancheStudioResolvedModelSelection"
import type {
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceAgentRequestMode,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type {
  StudioAction,
  StudioChatPendingAttachment,
  StudioChatPromptDraft,
  StudioChatState,
} from "@/app/studio/_state/studioReducer"

import {
  buildStudioChatPromptDraftId,
} from "./studioComposerDraftStorage"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import type { ActiveComposerDraftEdit } from "./useStudioComposerDraft.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import { buildAgentChatRunChoiceSelection } from "./agentChatNativeDefaultSelection.ts"
import { buildAgentChatLifecyclePromptDraft } from "./agentChatLifecycleDraft"
import { planAgentChatFollowUpQueuedAttachments, selectAgentChatFollowUpAttachments } from "./agentChatFollowUpAttachments"
import { selectAgentChatQueuedMessageFiles } from "./agentChatLostFollowUps"
import type { KeptChatAttachment } from "./studioChatAttachmentModel"
import {
  applyAgentChatModelSelectionDecision,
  selectAgentChatModel,
  selectAgentChatModelWithReasoning,
  selectAgentChatReasoningEffort,
} from "./agentChatModelSelection"
import {
  buildAgentChatQueuedRunPromptDraftWithPermission,
  formatAgentChatQueuedPromptLimitMessage,
  isAgentChatHeldQueuedPrompt,
  moveAgentChatQueuedPromptAmongPending,
  removeAgentChatQueuedPrompt,
  selectAgentChatQueuedPrompt,
  STUDIO_CHAT_QUEUED_PROMPT_LIMIT,
} from "./agentChatQueuedPromptOperations"
import {
  enqueueStudioComposerFollowUp,
  type StudioComposerFollowUpLike,
} from "../codevalancheStudioComposerFollowUpQueueModel.ts"
import {
  buildStudioQueuedPromptEditComposerFingerprint,
  submitStudioQueuedPromptEdit,
  type StudioQueuedPromptEditComposerState,
} from "./studioQueuedPromptEditController"
import {
  resolveCodevalancheComposerFastModeSubmissionForModel,
  type CodevalancheComposerFastModeSubmission,
} from "../codevalancheComposerFastModeBinding.ts"

type ComposerDraftPatch = ActiveComposerDraftEdit

type StudioComposerFeedbackToast = {
  kind: "success"
  message: string
  /** `announcement`: said to assistive technology, never drawn over the composer. */
  presentation?: "announcement"
}

/**
 * What each confirmed row command says once the authority has answered. The
 * success sentences are the ones the queue panel has always shown; the refusal
 * sentences are new, because a refusal used to say nothing at all.
 */
const QUEUED_PROMPT_COMMAND_MESSAGES = {
  remove: {
    success: "studio.queue.removed",
    refusal: "studio.queue.removeRefused",
  },
  promote: {
    success: "studio.queue.promoted",
    refusal: "studio.queue.promoteRefused",
  },
  move: {
    success: "studio.queue.orderUpdated",
    refusal: "studio.queue.reorderRefused",
  },
} as const // Live register #84: Studio keys, looked up when the command settles.

export function useStudioComposerController(input: {
  composerDraftStorageSubject?: GithubTaskDraftSubject
  nativePermission: NonNullable<StudioChatPromptDraft["nativePermission"]> | null
  readNativePermissionForSubmit?: () => NonNullable<StudioChatPromptDraft["nativePermission"]> | null
  queueAuthority: AgentChatQueueAuthority
  chat: StudioChatState
  /**
   * The container's ONE answer to "is a run going" (`resolveAgentChatRunActivity`),
   * read when a follow-up is queued. The reducer flag alone reads idle for a run
   * this view only watches (after a reload, from the phone).
   */
  isRunActive?: () => boolean
  dispatch: Dispatch<StudioAction>
  conversationId: string
  selectedWorkspaceId: string
  selectedChatModel: CodevalancheChatModelOption | null
  /** Whose reasoning levels apply (`resolveAgentChatEffortModel`). */
  selectedEffortModel: CodevalancheChatModelOption | null
  selectedChatModelReasoning: ChatModelIntelligenceLevel | null
  selectedChatModelIntelligence: ChatModelIntelligenceLevel | null
  setSelectedChatModelReasoning: Dispatch<SetStateAction<ChatModelIntelligenceLevel | null>>
  readQueuedPrompts: () => StudioChatRunPromptDraft[]
  replaceQueuedPrompts: (prompts: StudioChatRunPromptDraft[]) => void
  chatInputRef: RefObject<HTMLTextAreaElement | null>
  patchActiveComposerDraft: (patch: ComposerDraftPatch) => void
  getActiveComposerDraftWorkspaceRevision: () => string
  getLatestObservedWorkspaceRevision: () => string
  applyQueuedPromptWorkspaceRevision: (revision: string) => void
  recordChatModelNotice: (model: CodevalancheChatModelOption, reasoning: ChatModelIntelligenceLevel) => void
  setStudioFeedbackToast: (toast: StudioComposerFeedbackToast) => void
  setError: (message: string | null) => void
}) {
  const orderedChatModelOptions = input.chat.chatModelOptions
  const selectedChatModel = input.selectedChatModel
  const selectedChatModelIntelligence = input.selectedChatModelIntelligence
  const hasAvailableChatModels = orderedChatModelOptions.length > 0
  // A first run has a model LIST (the degraded `[auto]` fallback the models
  // route returns with no API key) and no SELECTION, so `selectedChatModelId`
  // is the empty string. Handing that through painted a chevron with no name
  // beside it: the control stopped looking like a model picker, and its
  // aria-label ended at "Select AI model: ". The id is still preferred when
  // there is one — an unrecognised id is information, an empty one is not.
  const unselectedChatModelLabel = studioT("studio.composer.modelPicker.selectModel")
  // R3-13 (lane B4): an empty list BECAUSE the read failed is a different
  // answer from "nothing is connected". It used to render the same "No model
  // available" plus the setup guidance, which sent a connected user to connect
  // again. `live_discovery_failed` is what the discovery client stamps on a
  // failed read with nothing retained; an unavailable settings authority is a
  // failed read of the settings the list is derived from.
  const chatModelsLoadFailed = !hasAvailableChatModels
    && input.chat.chatModelsStatus !== "loading"
    && (input.chat.chatModelsFallbackReason === "live_discovery_failed"
      || input.chat.chatModelsFallbackReason === "settings_authority_unavailable")
  const emptyChatModelLabel = chatModelsLoadFailed
    ? studioT("studio.composer.modelPicker.loadFailed")
    : studioT("studio.composer.modelPicker.noModel")
  // Owner 20 Oct: a saved id with no row is still written as a name, never as `claude:claude-sonnet-5`.
  const unlistedChatModelName = input.chat.selectedChatModelId?.trim()
    ? formatCodevalancheStudioModelIdAsName(input.chat.selectedChatModelId)
    : ""
  const selectedChatModelShortLabel = input.chat.selectedChatRunChoice ? settingsT("settings.aiConnections.automatic") : selectedChatModel
    ? getChatModelShortLabel(selectedChatModel.label)
    : hasAvailableChatModels
      ? unlistedChatModelName || unselectedChatModelLabel
      : emptyChatModelLabel
  const selectedChatModelTriggerShortLabel = input.chat.selectedChatRunChoice ? selectedChatModelShortLabel : selectedChatModel
    ? getChatModelTriggerShortLabel(selectedChatModel.label)
    : hasAvailableChatModels
      ? (unlistedChatModelName && getChatModelTriggerShortLabel(unlistedChatModelName)) || unselectedChatModelLabel
      : emptyChatModelLabel
  const availableChatModelIntelligenceSet = getChatModelIntelligenceSet(
    adaptCodevalancheChatModelOptionToPolicy(input.selectedEffortModel),
  )
  const selectedChatModelIntelligenceLabel = selectedChatModelIntelligence
    ? getChatModelIntelligenceLabel(
      adaptCodevalancheChatModelOptionToPolicy(input.selectedEffortModel),
      selectedChatModelIntelligence,
    )
    : ""
  const chatModelTriggerLabel =
    input.chat.chatModelsStatus === "loading"
      ? studioT("studio.core.loading")
      : selectedChatModel
        ? selectedChatModelIntelligence
          ? `${selectedChatModelShortLabel} \u00b7 ${selectedChatModelIntelligenceLabel}`
          : selectedChatModelShortLabel
        // Same fallback chain as the short label, so it is reused rather than
        // spelled a second time and allowed to drift from it.
        : selectedChatModelShortLabel
  // R3-9 (lane B4): the loading tooltip used to quote a route path — the web
  // one, which is not even the route the desktop app reads.
  const chatModelTriggerTitle =
    input.chat.chatModelsStatus === "loading"
      ? studioT("studio.composer.modelPicker.loadingTitle")
      : chatModelsLoadFailed
        ? studioT("studio.composer.modelPicker.loadFailedTitle")
      : !hasAvailableChatModels
        ? studioT("studio.composer.modelPicker.emptyTitle")
      : input.chat.chatModelsStatus === "live" || input.chat.chatModelsStatus === "mixed"
        ? studioT("studio.composer.modelPicker.liveTitle")
        : input.chat.chatModelsFallbackReason === "missing_api_key"
          ? studioT("studio.composer.modelPicker.missingKeyTitle")
          : input.chat.chatModelsFallbackReason === "live_discovery_failed"
            ? studioT("studio.composer.modelPicker.refreshFailedTitle")
            : studioT("studio.composer.modelPicker.builtInListTitle")
  const chatModelFallbackNote =
    input.chat.chatModelsFallbackReason === "missing_api_key"
      ? studioT("studio.composer.modelPicker.missingKeyTitle")
      : chatModelsLoadFailed
        ? studioT("studio.composer.modelPicker.loadFailedTitle")
        : input.chat.chatModelsFallbackReason === "live_discovery_failed"
          ? studioT("studio.composer.modelPicker.refreshFailedTitle")
          : hasAvailableChatModels
            ? studioT("studio.composer.modelPicker.builtInListTitle")
            : studioT("studio.composer.modelPicker.emptyTitle")
  const activeAgentRunMode = input.chat.pendingPrompt?.mode || "chat"
  // An edit keeps its durable queue row until the server CAS succeeds. The
  // next queue submit therefore updates that same row instead of appending.
  const editingQueuedPromptIdRef = useRef<string | null>(null)
  const queuedEditSubmissionVersionRef = useRef(0)
  // The generation of the row commands below: a refusal reconciles the queue
  // IT was issued against, never a projection a newer command established.
  const queuedPromptCommandVersionRef = useRef(0)
  const composerBodyRevisionRef = useRef(0)
  const queuedEditDelegationRequestedRef = useRef(false)
  function readCurrentRunSelection() {
    const choice = input.chat.selectedChatRunChoice ?? input.chat.selectedChatModelChoice ?? selectedChatModel?.modelChoice
    return isCodevalancheAgentDefaultRunChoice(choice) ? { modelChoice: choice }
      : { modelId: input.chat.selectedChatModelId ?? "", ...(choice ? { modelChoice: choice } : {}) }
  }
  function restoreRunSelection(draft: StudioChatRunPromptDraft) {
    if (isCodevalancheAgentDefaultRunChoice(draft.modelChoice)) input.dispatch({ type: "chat/setSelectedRunModelChoice", choice: draft.modelChoice })
    else if (draft.modelChoice) input.dispatch({ type: "chat/setSelectedRunModelChoice", choice: draft.modelChoice, modelId: draft.modelId! })
    else input.dispatch({ type: "chat/setSelectedModelId", modelId: draft.modelId! })
  }
  const editScope = JSON.stringify([input.selectedWorkspaceId, input.conversationId])
  const editScopeRef = useRef(editScope)
  if (editScopeRef.current !== editScope) {
    editScopeRef.current = editScope
    editingQueuedPromptIdRef.current = null
    queuedEditSubmissionVersionRef.current++
    queuedPromptCommandVersionRef.current++
    queuedEditDelegationRequestedRef.current = false
  }
  const queuedEditComposerStateRef = useRef<StudioQueuedPromptEditComposerState>({
    body: input.chat.agentPrompt,
    ...readCurrentRunSelection(),
    references: input.chat.composerReferences,
    reasoningEffort: selectedChatModelIntelligence,
    attachments: input.chat.pendingChatAttachments,
    attachmentBatchId: input.chat.attachmentBatchId,
    orchestr\u0061tionRequested: queuedEditDelegationRequestedRef.current,
  })
  queuedEditComposerStateRef.current = {
    body: input.chat.agentPrompt,
    ...readCurrentRunSelection(),
    references: input.chat.composerReferences,
    reasoningEffort: selectedChatModelIntelligence,
    attachments: input.chat.pendingChatAttachments,
    attachmentBatchId: input.chat.attachmentBatchId,
    orchestr\u0061tionRequested: queuedEditDelegationRequestedRef.current,
  }

  const setChatModelPickerOpen: Dispatch<SetStateAction<boolean>> = (nextValue) => {
    input.dispatch({
      type: "chat/setModelPickerOpen",
      open: typeof nextValue === "function" ? nextValue(input.chat.chatModelPickerOpen) : nextValue,
    })
  }
  const setChatModelPickerView: Dispatch<SetStateAction<"root" | "models">> = (nextValue) => {
    input.dispatch({
      type: "chat/setModelPickerView",
      view: typeof nextValue === "function" ? nextValue(input.chat.chatModelPickerView) : nextValue,
    })
  }

  function handleChangeAgentPrompt(prompt: string) {
    if (prompt !== queuedEditComposerStateRef.current.body) composerBodyRevisionRef.current += 1
    queuedEditComposerStateRef.current = {
      ...queuedEditComposerStateRef.current,
      body: prompt,
    }
    input.dispatch({ type: "chat/setPrompt", prompt })
    input.patchActiveComposerDraft({ body: prompt, pendingAdmissionKey: undefined })
  }

  function handleSelectChatModelIntelligence(level: ChatModelIntelligenceLevel) {
    const decision = selectAgentChatReasoningEffort({
      level,
      availableLevels: availableChatModelIntelligenceSet,
      currentReasoning: selectedChatModelIntelligence,
      hasSelectedModel: Boolean(input.selectedEffortModel),
    })
    if (!decision) return false
    input.setSelectedChatModelReasoning(decision.reasoningEffort)
    input.patchActiveComposerDraft({ reasoningEffort: decision.reasoningEffort })
    if (decision.shouldRecordNotice && input.selectedEffortModel) {
      input.recordChatModelNotice(input.selectedEffortModel, decision.reasoningEffort)
    }
    return true
  }

  function handleSelectChatModelId(modelId: string) {
    const decision = selectAgentChatModel({
      modelId,
      models: input.chat.chatModelOptions,
      currentModelId: input.chat.selectedChatModelId ?? "",
      currentReasoning: input.selectedChatModelReasoning,
    })
    applyAgentChatModelSelectionDecision({
      decision,
      selectModelId: (selectedModelId) => input.dispatch({
        type: "chat/setSelectedModelId",
        modelId: selectedModelId,
      }),
      setReasoningEffort: input.setSelectedChatModelReasoning,
      patchComposerDraft: input.patchActiveComposerDraft,
      recordNotice: input.recordChatModelNotice,
    })
    return decision
  }

  function handleSelectChatModelWithIntelligence(modelId: string, level: ChatModelIntelligenceLevel) {
    const decision = selectAgentChatModelWithReasoning({
      modelId,
      level,
      models: input.chat.chatModelOptions,
      currentModelId: input.chat.selectedChatModelId ?? "",
      currentReasoning: selectedChatModelIntelligence,
    })
    if (!decision) return false
    applyAgentChatModelSelectionDecision({
      decision,
      selectModelId: (selectedModelId) => input.dispatch({
        type: "chat/setSelectedModelId",
        modelId: selectedModelId,
      }),
      setReasoningEffort: input.setSelectedChatModelReasoning,
      patchComposerDraft: input.patchActiveComposerDraft,
      recordNotice: input.recordChatModelNotice,
    })
    return true
  }

  // `observe.onAdmitted` is told the id of the row the queue admitted. A
  // retried failed send uses it to move exactly that row to the front with
  // Retry (lane L2-A, round 4); the row itself still goes in through the one
  // queue door, at the back.
  //
  // `observe.onAttempted` is handed the exact draft given to the queue door,
  // and `observe.reuseDraft` sends that same draft again when the person sends
  // the same words after an outcome nobody could confirm: same identity, so
  // the server answers from its record instead of adding a second row (lane
  // L2-A, round 5).
  //
  // `observe.draftId` is the identity a bubble kept for its message (Send again).
  //
  // `observe.notAnEdit`: this message is its own, also while a queued row is being edited in the box.
  // `observe.boxIsNewer`: it did not come from the box, so what the box holds stays there.
  async function handleQueueAgentPrompt(fastModeSubmission: CodevalancheComposerFastModeSubmission | null, promptOverride?: string, capturedAt?: string, observe?: {
    dispatchAfterAdmission?: Dispatch<StudioAction>
    sourceIsVisible?: () => boolean
    startupSteer?: StudioChatPromptDraft["startupSteer"]; nativePermission?: StudioChatPromptDraft["nativePermission"]; githubTaskContext?: string; onAdmitted?: (draftId: string) => void; onAttempted?: (draft: StudioChatRunPromptDraft) => void; reuseDraft?: StudioChatRunPromptDraft; executionContext?: StudioChatPromptDraft["executionContext"]; composerContext?: Pick<StudioChatState, "pendingChatAttachments" | "composerReferences">; composerBody?: string; exactAttachments?: readonly StudioChatPendingAttachment[]; draftId?: string; notAnEdit?: boolean; boxIsNewer?: boolean; stopsAtSend?: number }) {
    const sendPermission = structuredClone(observe && Object.hasOwn(observe, "nativePermission")
      ? observe.nativePermission ?? null : input.readNativePermissionForSubmit ? input.readNativePermissionForSubmit() : input.nativePermission)
    const composerContext = observe?.composerContext ?? input.chat
    const submittedPrompt = promptOverride ?? input.chat.agentPrompt
    const runActive = input.isRunActive?.() ?? input.chat.isRunningAgent
    if (!submittedPrompt.trim()) {
      // The durable queue carries a message WITH its files, never files alone
      // (its row requires words), so files sent while the agent works ask for
      // a few words instead of being dropped or sent with invented text.
      const hasFiles = selectAgentChatFollowUpAttachments({
        isRunning: runActive, pendingChatAttachments: composerContext.pendingChatAttachments, runningPrompt: input.chat.pendingPrompt,
      }).length > 0
      input.setError(studioT(hasFiles ? "studio.composer.queue.filesNeedMessage" : "studio.composer.queue.messageRequired"))
      return
    }
    const editingPromptId = observe?.notAnEdit ? null : editingQueuedPromptIdRef.current
    const editingQueuedPrompt = editingPromptId
      ? input.readQueuedPrompts().find((prompt) => prompt.id === editingPromptId) ?? null
      : null
    if (editingPromptId && !editingQueuedPrompt) {
      const submissionVersion = ++queuedEditSubmissionVersionRef.current
      const submittedComposerFingerprint = buildStudioQueuedPromptEditComposerFingerprint(
        queuedEditComposerStateRef.current,
      )
      return await submitStudioQueuedPromptEdit({
        promptId: editingPromptId,
        queuedDraft: null,
        submittedComposerFingerprint,
        getCurrentComposerFingerprint: () => buildStudioQueuedPromptEditComposerFingerprint(
          queuedEditComposerStateRef.current,
        ),
        isSubmissionCurrent: () =>
          queuedEditSubmissionVersionRef.current === submissionVersion &&
          editingQueuedPromptIdRef.current === editingPromptId,
        queueAuthority: input.queueAuthority,
        clearEditTarget: () => { editingQueuedPromptIdRef.current = null },
        clearComposer: () => undefined,
        restoreSubmittedDraft: () => undefined,
        setError: input.setError,
        showSuccess: () => undefined,
      })
    }
    const reusedDraft = !editingQueuedPrompt && observe?.reuseDraft && observe.reuseDraft.body === buildGithubTaskSubmission(submittedPrompt, observe?.githubTaskContext).body
      ? observe.reuseDraft
      : null
    const nativeParameter = resolveCodevalancheComposerFastModeSubmissionForModel(
      selectedChatModel,
      fastModeSubmission,
    )
    if (fastModeSubmission && !nativeParameter) {
      input.setError(studioT("studio.queue.fastModeChanged"))
      return
    }
    const nativeParameterBindingKey = nativeParameter ? fastModeSubmission!.bindingKey : undefined
    // While a run is going the composer's list also holds THAT turn's files
    // (released when it settles); a follow-up carries only the files added for
    // it since, and waits for any still uploading (owner, 7 Oct 2026).
    // n10-S5.7: a refused start's own files are exactly those, even while its
    // draft is still the view's running prompt (it never became that turn).
    const followUpAttachments = (runActive || observe?.exactAttachments) && !editingQueuedPrompt
      ? planAgentChatFollowUpQueuedAttachments(selectAgentChatQueuedMessageFiles({
        exact: observe?.exactAttachments, isRunning: true, pendingChatAttachments: composerContext.pendingChatAttachments, runningPrompt: input.chat.pendingPrompt,
      }))
      : null
    // Every queued message, not only a follow-up, waits for its files: one that
    // could not be uploaded is never left behind while the words are queued
    // (owner, 9 Oct 2026), and one still uploading has no server id to carry.
    const queuedAttachmentGate = followUpAttachments
      ?? planAgentChatFollowUpQueuedAttachments(composerContext.pendingChatAttachments)
    if (queuedAttachmentGate.kind === "failed") {
      input.setError(studioT("studio.composer.submit.attachmentsFailed", { count: queuedAttachmentGate.count }))
      return
    }
    if (queuedAttachmentGate.kind === "uploading") {
      input.setError(studioT("studio.composer.submit.waitForUploads"))
      return
    }
    if (followUpAttachments && followUpAttachments.kind !== "ready") return
    const queuedAttachments = queuedAttachmentGate.attachments
    const queuedAttachmentBatchId = queuedAttachmentGate.attachmentBatchId
    const capturedQueuedDraft = editingQueuedPrompt
      ? buildAgentChatQueuedRunPromptEditWithPermission({
          queuedPrompt: editingQueuedPrompt,
          body: submittedPrompt,
          workspaceRevision: input.getActiveComposerDraftWorkspaceRevision(),
          ...readCurrentRunSelection(),
          nativePermission: sendPermission,
          reasoningEffort: selectedChatModelIntelligence,
          mode: "write",
          attachments: queuedAttachments,
          references: composerContext.composerReferences,
          nativeParameter: nativeParameter ?? undefined,
          nativeParameterBindingKey,
          attachmentBatchId: queuedAttachments.length > 0 ? queuedAttachmentBatchId : undefined,
          deleg\u0061tionRequested: queuedEditComposerStateRef.current.orchestr\u0061tionRequested === true,
          isRunningAgent: input.chat.isRunningAgent,
        })
      : buildAgentChatQueuedRunPromptDraftWithPermission({
          id: observe?.draftId ?? buildStudioChatPromptDraftId(),
          conversationId: input.conversationId,
          body: submittedPrompt,
          createdAt: capturedAt ?? new Date().toISOString(),
          workspaceRevision: input.getActiveComposerDraftWorkspaceRevision(),
          ...readCurrentRunSelection(),
          nativePermission: sendPermission,
          reasoningEffort: selectedChatModelIntelligence,
          mode: "write",
          attachments: queuedAttachments,
          nativeParameter: nativeParameter ?? undefined,
          nativeParameterBindingKey,
          attachmentBatchId: queuedAttachments.length > 0 ? queuedAttachmentBatchId : undefined,
          // The queued row owns the references that were on the composer when
          // it was queued — not whatever is there when it eventually runs.
          references: composerContext.composerReferences,
        })
    const queuedDraft = reusedDraft ?? { ...capturedQueuedDraft,
      ...(!editingQueuedPrompt && observe?.startupSteer && queuedAttachments.length === 0 && !observe.githubTaskContext && !composerContext.composerReferences.length
        ? { startupSteer: structuredClone(observe.startupSteer) } : {}), ...buildGithubTaskSubmission(submittedPrompt, observe?.githubTaskContext), ...(observe?.executionContext ? { executionContext: structuredClone(observe.executionContext) } : {}) }
    if (editingQueuedPrompt) {
      const nextQueuedPrompts = input.readQueuedPrompts().map(
        (prompt) => prompt.id === editingQueuedPrompt.id ? queuedDraft : prompt,
      )
      input.replaceQueuedPrompts(nextQueuedPrompts)
      const submissionVersion = ++queuedEditSubmissionVersionRef.current
      const submittedComposerFingerprint = buildStudioQueuedPromptEditComposerFingerprint(
        queuedEditComposerStateRef.current,
      )
      input.setError(null)
      return await submitStudioQueuedPromptEdit({
        promptId: editingQueuedPrompt.id,
        queuedDraft,
        submittedComposerFingerprint,
        getCurrentComposerFingerprint: () => buildStudioQueuedPromptEditComposerFingerprint(
          queuedEditComposerStateRef.current,
        ),
        isSubmissionCurrent: () =>
          queuedEditSubmissionVersionRef.current === submissionVersion &&
          editingQueuedPromptIdRef.current === editingQueuedPrompt.id,
        queueAuthority: input.queueAuthority,
        clearEditTarget: () => { editingQueuedPromptIdRef.current = null },
        clearComposer: () => {
          input.dispatch({ type: "chat/setPrompt", prompt: "" })
          if (queuedDraft.attachments.length > 0) {
            input.dispatch({ type: "chat/setPendingAttachments", attachments: [] })
          }
          input.dispatch({ type: "chat/setComposerReferences", references: [] })
          input.patchActiveComposerDraft({ body: "", attachments: [], references: [] })
        },
        restoreSubmittedDraft: () => {
          // An edit sent with a Figma file open carries the block after the
          // words; a refused edit puts the words alone back in the box.
          const editedWords = splitCodevalancheFigmaContextPrompt(queuedDraft.body).message
          input.dispatch({ type: "chat/setPrompt", prompt: editedWords })
          input.dispatch({ type: "chat/setComposerReferences", references: queuedDraft.references ?? [] })
          restoreRunSelection(queuedDraft)
          input.dispatch({ type: "chat/setPendingAttachments", attachments: queuedDraft.attachments })
          if (queuedDraft.attachmentBatchId) {
            input.dispatch({ type: "chat/setAttachmentBatchId", batchId: queuedDraft.attachmentBatchId })
          }
          input.setSelectedChatModelReasoning(queuedDraft.reasoningEffort)
          input.patchActiveComposerDraft({
            body: editedWords,
            mode: queuedDraft.mode,
            ...(queuedDraft.modelChoice ? buildAgentChatRunChoiceSelection(queuedDraft.modelChoice, queuedDraft.modelId) : { modelId: queuedDraft.modelId }),
            reasoningEffort: queuedDraft.reasoningEffort,
            attachments: queuedDraft.attachments,
            attachmentBatchId: queuedDraft.attachmentBatchId,
            references: queuedDraft.references ?? [],
            workspaceRevision: queuedDraft.workspaceRevision,
          })
          if (queuedDraft.workspaceRevision) {
            input.applyQueuedPromptWorkspaceRevision(queuedDraft.workspaceRevision)
          }
        },
        setError: input.setError,
        showSuccess: (message) => input.setStudioFeedbackToast({ kind: "success", message }),
      })
    }
    const submittedBodyRevision = composerBodyRevisionRef.current
    const submittedComposerFingerprint = buildStudioQueuedPromptEditComposerFingerprint({
      ...queuedEditComposerStateRef.current,
      // The box holds the person's words, without the Figma block sent after them.
      body: observe?.composerBody ?? submittedPrompt,
    })
    const isSubmittedComposerCurrent = () => !observe?.boxIsNewer && composerBodyRevisionRef.current === submittedBodyRevision
      && buildStudioQueuedPromptEditComposerFingerprint(queuedEditComposerStateRef.current) === submittedComposerFingerprint
    // The native worker can consume a row between polls. Recheck a local
    // refusal once, with the original submission already captured. Replays
    // still ask the server about their own draft, even if its row is visible.
    if (!reusedDraft && !observe?.draftId) {
      const checkQueue = () => {
        const waiting = input.readQueuedPrompts().filter(prompt => !isAgentChatHeldQueuedPrompt(prompt))
        const dedupe = enqueueStudioComposerFollowUp<StudioComposerFollowUpLike>(waiting, queuedDraft)
        return { full: waiting.length >= STUDIO_CHAT_QUEUED_PROMPT_LIMIT, dedupe }
      }
      let { full, dedupe } = checkQueue()
      if (full || dedupe.status === "duplicate") {
        const before = input.queueAuthority.captureExpectation()
        await input.queueAuthority.refresh().catch(() => undefined)
        const after = input.queueAuthority.captureExpectation()
        // The user may have switched conversations while the read was pending.
        // Leave the refusal in its own thread, without a notice on the new one.
        if (!after) return
        if (before && after.queueGeneration === before.queueGeneration && after.sequence > before.sequence) {
          ({ full, dedupe } = checkQueue())
        }
      }
      if (full) {
        input.setError(formatAgentChatQueuedPromptLimitMessage())
        return
      }
      if (dedupe.status === "duplicate") {
        input.setError(studioT("studio.queue.alreadyQueued"))
        return
      }
    }
    input.setError(null)
    observe?.onAttempted?.(queuedDraft)
    return await runStudioQueuedPromptEnqueue({
      enqueue: () => input.queueAuthority.enqueue(queuedDraft, "back", { repeated: observe?.draftId === queuedDraft.id, stopsAtSend: observe?.stopsAtSend }),
      onAdmitted: () => {
        // A replay may admit an older payload. Only its files/references were
        // delivered; new context stays visible and survives draft persistence.
        const admittedFileIds = new Set(queuedDraft.attachments.map((file) => file.localId))
        const retainedFiles = selectAgentChatFollowUpAttachments({
          isRunning: runActive, pendingChatAttachments: input.chat.pendingChatAttachments,
          runningPrompt: input.chat.pendingPrompt,
        }).filter((file) => !admittedFileIds.has(file.localId))
        const admittedReferences = new Set(queuedDraft.references ?? [])
        const retainedReferences = input.chat.composerReferences.filter((reference) => !admittedReferences.has(reference))
        const dispatch = observe?.dispatchAfterAdmission ?? input.dispatch
        if (observe?.sourceIsVisible?.() !== false && isSubmittedComposerCurrent()) {
          dispatch({ type: "chat/setPrompt", prompt: "" })
          dispatch({ type: "chat/setComposerReferences", references: retainedReferences })
          input.patchActiveComposerDraft({
            body: "", attachments: retainedFiles, references: retainedReferences,
            attachmentBatchId: retainedFiles[0]?.batchId ?? input.chat.attachmentBatchId,
          })
        } else if (admittedFileIds.size > 0 && !observe?.boxIsNewer) {
          // Handover already cleared the words. A render or another edit can
          // invalidate the full reset while these files still belong to the row.
          input.patchActiveComposerDraft(current => {
            const attachments = current.attachments.filter(file => !admittedFileIds.has(file.localId))
            return attachments.length === current.attachments.length ? null : { attachments }
          })
        }
        if (admittedFileIds.size > 0 && !observe?.boxIsNewer) {
          dispatch({ type: "chat/removePendingAttachments", localIds: [...admittedFileIds] })
        }
        // Q4 (QA night, 25 Sep 2026): the queued row IS the confirmation, as in
        // Codex and Claude Code. The toast that said so sat over the composer's
        // model picker and permission control; the words are now only said to
        // assistive technology. RETIRED HERE: the "Follow-up queued" toast.
        input.setStudioFeedbackToast({
          kind: "success",
          message: studioT("studio.core.followUpQueued"),
          presentation: "announcement",
        })
        observe?.onAdmitted?.(queuedDraft.id)
      },
    })
  }

  /**
   * The one shape of a confirmed row command (mandate 12.2): paint the pending
   * projection, WAIT for the durable result, and say "done" only once the
   * authority accepted it. A refusal reconciles from the authority instead of
   * leaving the optimistic order standing under a success sentence.
   */
  function runQueuedPromptCommand(
    command: keyof typeof QUEUED_PROMPT_COMMAND_MESSAGES,
    applyPendingProjection: () => void,
    submit: () => Promise<boolean>,
  ) {
    const commandVersion = ++queuedPromptCommandVersionRef.current
    return runStudioQueuedPromptCommand({
      messages: {
        success: studioT(QUEUED_PROMPT_COMMAND_MESSAGES[command].success),
        refusal: studioT(QUEUED_PROMPT_COMMAND_MESSAGES[command].refusal),
      },
      applyPendingProjection,
      submit,
      isCommandCurrent: () => queuedPromptCommandVersionRef.current === commandVersion,
      reconcile: () => input.queueAuthority.refresh(),
      // The bubble moving or going is the proof; the sentence is only said (owner mockup, 24 Oct 2026).
      onAccepted: (message) => input.setStudioFeedbackToast({ kind: "success", message, presentation: "announcement" }),
      onRefused: (message) => input.setError(message),
    })
  }

  async function handleRemoveQueuedPrompt(promptId: string) {
    const previousEditTarget = editingQueuedPromptIdRef.current
    return await runQueuedPromptCommand(
      "remove",
      () => {
        const nextPrompts = removeAgentChatQueuedPrompt(input.readQueuedPrompts(), promptId)
        input.replaceQueuedPrompts(nextPrompts)
        // The edit target goes with the row the user asked to remove: keeping
        // it would aim the next submit at a row that is about to be gone.
        if (editingQueuedPromptIdRef.current === promptId) editingQueuedPromptIdRef.current = null
      },
      async () => {
        const accepted = await input.queueAuthority.removeByPromptId(promptId)
        // The row survived the refusal, so the edit it was carrying does too.
        if (!accepted && previousEditTarget === promptId && editingQueuedPromptIdRef.current === null) {
          editingQueuedPromptIdRef.current = previousEditTarget
        }
        return accepted
      },
    )
  }

  function loadQueuedPromptIntoComposer(promptId: string, message: string, retainQueuedPrompt = false) {
    const selection = selectAgentChatQueuedPrompt(input.readQueuedPrompts(), promptId)
    if (!selection) return
    const { queuedPrompt, nextPrompts } = selection
    queuedEditDelegationRequestedRef.current = (
      queuedPrompt as Record<string, unknown>
    )["orchestr\u0061tionRequested"] === true
    if (!retainQueuedPrompt) {
      input.replaceQueuedPrompts(nextPrompts)
      void input.queueAuthority.removeByPromptId(promptId)
    }
    fillBoxFromQueuedPrompt(queuedPrompt, message)
  }

  /** Words already in the box stay, after the returned ones, with the model and options picked for them. */
  function fillBoxFromQueuedPrompt(queuedPrompt: StudioChatRunPromptDraft, message: string, boxWords = "") {
    const currentRevision = input.getLatestObservedWorkspaceRevision()
    // The box gets the person's words back, never the Figma block the agent
    // receives after them (a row queued with a Figma file open keeps that
    // block in its text). The chip already shows the open file, and the send
    // from the box adds the block for whichever file is open then.
    // RETIRED HERE: the box and its saved draft showed "[figma] file: … url: …
    // Read this Figma design …" after the words on Edit and Make next.
    const rowWords = splitCodevalancheFigmaContextPrompt(queuedPrompt.displayBody ?? queuedPrompt.body).message
    restoreGithubTaskQueuedDraft(githubTaskDraftStorageKey(input.composerDraftStorageSubject, input.selectedWorkspaceId, input.conversationId), queuedPrompt.body, rowWords)
    const personWords = boxWords ? `${rowWords}\n\n${boxWords}` : rowWords
    input.dispatch({ type: "chat/setPrompt", prompt: personWords })
    // The row brings its OWN references back, replacing whatever is on the
    // composer - restoring a queued row replaces the current draft, not a merge.
    input.dispatch({ type: "chat/setComposerReferences", references: queuedPrompt.references ?? [] })
    if (!boxWords) restoreRunSelection(queuedPrompt)
    input.dispatch({ type: "chat/setPendingAttachments", attachments: queuedPrompt.attachments })
    if (queuedPrompt.attachmentBatchId) {
      input.dispatch({ type: "chat/setAttachmentBatchId", batchId: queuedPrompt.attachmentBatchId })
    }
    if (!boxWords) input.setSelectedChatModelReasoning(queuedPrompt.reasoningEffort)
    input.patchActiveComposerDraft({
      body: personWords,
      ...(boxWords ? {} : {
        mode: queuedPrompt.mode,
        ...(queuedPrompt.modelChoice ? buildAgentChatRunChoiceSelection(queuedPrompt.modelChoice, queuedPrompt.modelId) : { modelId: queuedPrompt.modelId }),
        reasoningEffort: queuedPrompt.reasoningEffort,
        executionContext: queuedPrompt.executionContext,
      }),
      attachments: queuedPrompt.attachments,
      attachmentBatchId: queuedPrompt.attachmentBatchId || input.chat.attachmentBatchId,
      references: queuedPrompt.references ?? [],
      workspaceRevision: currentRevision,
    })
    input.applyQueuedPromptWorkspaceRevision(currentRevision)
    input.setStudioFeedbackToast({ kind: "success", message, presentation: "announcement" })
    window.requestAnimationFrame(() => input.chatInputRef.current?.focus())
  }

  async function handleMakeQueuedPromptNext(promptId: string) {
    const queuedPrompts = input.readQueuedPrompts()
    const delivery = queuedPrompts.find((prompt) => prompt.id === promptId)?.queueDelivery
    if (delivery?.state === "paused" && delivery.pauseReason === "previous_failed") {
      // Even the current head needs a durable promote to release a failed-run pause.
      return runQueuedPromptCommand("promote", () => undefined, () => input.queueAuthority.promoteByPromptId(promptId))
    }
    // Stop leaves pending rows in the authority's paused queue.
    if (input.chat.isRunningAgent || delivery?.state === "paused") {
      // "Next" means first among the rows still waiting: the held Sending /
      // Sent row keeps its slot ahead (the server's `promote` does the same).
      const move = moveAgentChatQueuedPromptAmongPending(queuedPrompts, promptId, 0)
      if (!move) return false
      return await runQueuedPromptCommand(
        "promote",
        () => {
          input.replaceQueuedPrompts(move.nextPrompts)
        },
        () => input.queueAuthority.promoteByPromptId(promptId),
      )
    }
    // RETIRED HERE: with no run going, the row left the queue for the box, over the draft in it.
    return runQueuedPromptCommand("promote", () => undefined, () => input.queueAuthority.promoteByPromptId(promptId))
  }

  /** The row is out of the queue already. */
  function handleTakeQueuedPromptBack(queuedPrompt: StudioChatRunPromptDraft) {
    const box = input.chatInputRef.current?.value ?? input.chat.agentPrompt
    fillBoxFromQueuedPrompt(queuedPrompt, studioT("studio.queue.readyToEdit"), box.trim() ? box : "")
  }

  function handleEditQueuedPrompt(promptId: string) {
    if (!input.readQueuedPrompts().some((prompt) => prompt.id === promptId)) return
    editingQueuedPromptIdRef.current = promptId
    loadQueuedPromptIntoComposer(promptId, studioT("studio.queue.readyToEdit"), true)
  }

  async function handleClearQueuedPrompts() {
    const queuedPrompts = input.readQueuedPrompts()
    if (queuedPrompts.length === 0) return
    // The server's `clear` keeps the claimed row (it is being sent, or runs);
    // the local list keeps it too, so Clear all does not blink the Sending /
    // Sent row away and back when the authoritative snapshot lands.
    const held = queuedPrompts.filter(isAgentChatHeldQueuedPrompt)
    editingQueuedPromptIdRef.current = null
    queuedEditDelegationRequestedRef.current = false
    input.replaceQueuedPrompts(held)
    try {
      await input.queueAuthority.clear()
      input.setStudioFeedbackToast({ kind: "success", message: studioT("studio.queue.cleared") })
    } catch {
      // Never report a durable clear on an optimistic projection alone.
      await input.queueAuthority.refresh().catch(() => undefined)
      input.setError(studioT("studio.queue.clearFailed"))
    }
  }

  async function handleMoveQueuedPrompt(promptId: string, directionOrIndex: "up" | "down" | number) {
    // The panel hands positions among the rows still waiting and the server's
    // `move` indexes its pending subsequence; the local list also carries the
    // held Sending / Sent row first, so the optimistic move and the index sent
    // are both computed among the waiting rows (indexing the full list sent
    // "up" on the second waiting row as a no-op and "down" on the first to
    // the end whenever a queued prompt was running).
    const move = moveAgentChatQueuedPromptAmongPending(input.readQueuedPrompts(), promptId, directionOrIndex)
    if (!move) return false
    return await runQueuedPromptCommand(
      "move",
      () => {
        input.replaceQueuedPrompts(move.nextPrompts)
      },
      () => input.queueAuthority.moveByPromptId(promptId, move.pendingTargetIndex),
    )
  }

  function buildLifecyclePromptDraft(inputDraft: {
    prompt: string
    run: CodevalancheWorkspaceAgentLoopRun | null
    sourceAttachments?: readonly KeptChatAttachment[]
    conversationId: string
    mode: CodevalancheWorkspaceAgentRequestMode
    replaceRunId?: string | null
    retryOfRunId?: string | null
  }): StudioChatRunPromptDraft {
    if (input.chat.selectedChatModelId === undefined) throw new StudioContainerError("native_default_replay_unqualified")
    return buildAgentChatLifecyclePromptDraft({
      ...inputDraft,
      selectedWorkspaceId: input.selectedWorkspaceId,
      selectedChatModelId: input.chat.selectedChatModelId,
      selectedChatModelIntelligence,
      workspaceRevision: input.getActiveComposerDraftWorkspaceRevision(),
      attachmentBatchId: input.chat.attachmentBatchId,
    })
  }

  return {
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
    handleSelectChatModelIntelligence,
    handleSelectChatModelId,
    handleSelectChatModelWithIntelligence,
    handleQueueAgentPrompt,
    // Q60 (lane MB): the container empties the box as a message is handed to
    // the queue, except while a queued row is being EDITED — that submit
    // rewrites the row and owns its own clearing.
    isEditingQueuedPrompt: () => editingQueuedPromptIdRef.current !== null,
    handleRemoveQueuedPrompt,
    handleMakeQueuedPromptNext,
    handleEditQueuedPrompt,
    handleTakeQueuedPromptBack,
    handleClearQueuedPrompts,
    handleMoveQueuedPrompt,
    buildLifecyclePromptDraft,
  }
}
