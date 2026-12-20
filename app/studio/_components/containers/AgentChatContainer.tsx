"use client"
import { useAgentChatProjectsSurface } from "./useAgentChatProjectsSurface.ts"
import { useAgentChatModelCatalog } from "./useAgentChatModelCatalog.ts"
import { useAgentChatVoiceModelReport } from "./useAgentChatVoiceModelReport.ts"
import { useAgentChatSendLedgers, useAgentChatSubmitRefs } from "./useAgentChatSendLedgers.ts"
import { useStudioConversationRequestLink } from "./useStudioConversationRequestLink.ts"
import { notificationSessionScope } from "@/lib/desktop/notifications/notificationStateRead"
import { useCodevalancheStudioCoordinator, useCodevalancheStudioCoordinatorModelPicker } from "../codevalancheStudioCoordinatorContext.tsx"
import { useAgentChatSteerOutbox } from "./useAgentChatSteerOutbox"
import { createAgentChatDesktopAgentProjectionReset, createAgentChatRunPresentationScopes, useAgentChatAnswerReadScope, useAgentChatRunRecovery } from "./useAgentChatRunRecovery"
import { createAgentChatActiveGoalEvidenceRefresh, createAgentChatGoalControlWiring, useAgentChatActiveGoalRef } from "./agentChatGoalControlWiring"
import { createAgentChatBackgroundWork, useAgentChatBackgroundWorkDismissal } from "./useAgentChatBackgroundWork"
import { CODEVALANCHE_STUDIO_COMPOSER_STEER_UNCONFIRMED_NOTICE } from "../codevalancheStudioComposerFollowUpNoticeModel"
import { acceptCodevalancheBrowserDraftMaterialization } from "../codevalancheStudioBrowserDraftMaterialization.ts"
import { clearStudioComposerDraftState } from "./studioComposerDraftContinuityActions.ts"

import { createCodevalancheStudioMessage, translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import { useAgentChatDictationOwner } from "./useAgentChatDictationOwner.ts"
import { useAgentChatSidePanel } from "./useAgentChatSidePanel.ts"
import { useAgentChatHandoffControl } from "./useAgentChatHandoffControl.tsx"
import { startTransition, useEffect, useMemo, useRef, useReducer, useState, type FormEvent } from "react"
import { useRouter } from "next/navigation"
import { useNowMs } from "@/hooks/useNowMs"
import { useStableValue } from "@/hooks/useStableValue"
import { coerceChatModelIntelligence } from "@/app/studio/_components/CodevalancheStudioModelPicker"
import { resolveCodevalancheStudioModelPickerAnchor } from "@/app/studio/_components/codevalancheStudioModelPickerGeometry"
import { useCodevalancheTextDirection } from "@/lib/localization/codevalancheLocalizationRuntime"
import { resolveCodevalancheStudioDefaultRunnableModelId } from "@/app/studio/_components/codevalancheStudioComposerModelReadiness"
import { resolveCodevalancheStudioModelSelection } from "@/app/studio/_components/codevalancheStudioResolvedModelSelection"
import { useAgentChatConversationSelections } from "./useAgentChatConversationSelections"
import {
  adaptCodevalancheChatModelOptionToPolicy,
} from "@/lib/desktop/codevalancheDesktopModelPickerUiBridge"
import { getChatModelRequestReasoningEffort } from "@/app/studio/_components/codevalancheChatModelPolicy"
// Lot C — C4: the Browser panel's sends are admitted like a composer turn
import {
  listCodevalancheStudioHarnessAvailability,
  selectCodevalancheStudioStartHarness,
} from "@/app/studio/_components/codevalancheStudioStartHarnessModel"
import { AgentHandoffHeaderSlotProvider } from "../agentHandoffHeaderSlot"
import { agentHandoffExcludedConnectionIds } from "../agentHandoff"
import { CodevalancheStudioChatPanel } from "@/app/studio/_components/CodevalancheStudioChatPanel"
import { materializeAgentChatDictationOwner } from "./agentChatDictationDraftActions.ts"
import { CodevalancheStudioComposerAnnotationChips } from "@/app/studio/_components/CodevalancheStudioComposerAnnotationChips"
import { CodevalancheStudioComposerFigmaChip } from "@/app/studio/_components/CodevalancheStudioComposerFigmaChip"
import { CodevalancheStudioPromptTimeline } from "@/app/studio/_components/CodevalancheStudioPromptTimeline"
import { findCodevalancheHarness } from "@/lib/ai/codevalancheHarnessRegistry"
import { useCodevalancheComposerFollowUpBehavior } from "@/app/studio/_components/useCodevalancheComposerFollowUpBehavior"
import {
  type CodevalancheComposerSteerAttempt,
  type CodevalancheComposerSteerDelivery,
} from "@/lib/ai/codevalancheComposerFollowUpContract"
import { buildCodevalancheStudioPromptTimelineItems } from "@/app/studio/_components/codevalancheStudioPromptTimelineModel"
import { useAgentChatPullRequestFixEvents } from "./useAgentChatPullRequestFixEvents"
import { useAgentChatQuickAskEvent } from "./useAgentChatQuickAskEvent"
import { useAgentChatRunObservation } from "./useAgentChatRunObservation"
import { useAgentChatContextReadingHydration } from "./useAgentChatContextReadingHydration"
import { useAgentChatNativePermissionDiscovery, useAgentChatNativePermissionPreference } from "./useAgentChatNativePermissionState"
import { withAgentChatLiveNativePermission, withAgentChatLiveEffort, withAgentChatLiveModel, withAgentChatLiveModelAndEffort } from "./agentChatLiveNativePermission"
import { useAgentChatLiveSettingNote } from "./useAgentChatLiveSettingNote"
import { useAgentChatWorkspaceRevisionActions, useAgentChatWorkspaceRevisionContinuity, useAgentChatComposerDraftHydration } from "./useAgentChatDraftContinuity"
import { consumePendingLeavingComposerCarry, noteLeavingComposerEdit, readPendingLeavingComposerCarry, readStudioConversationAddressFromSearch, writePendingLeavingComposerCarry } from "./agentChatLeavingComposerCarry.ts"
import { applyCodevalancheStudioModelBindingSelections, createAgentChatModelSelectionResolvers, createAgentChatModelSelectionHandlers } from "./agentChatModelSelectionActions"
import { useAgentChatRetiredModelSuccessor } from "./useAgentChatRetiredModelSuccessor"
import { useAgentChatSideChatModelRecovery } from "./useAgentChatSideChatModelRecovery"
import { createAgentChatPreviewAnnotationActions } from "./agentChatPreviewAnnotationActions"
import { createAgentChatConversationActions } from "./agentChatConversationActions"
import type { AgentChatBranchLifecycleAction } from "./agentChatBranchPrompt"
import { createAgentChatQueuedSteerActions, useAgentChatFollowUpQueueActions } from "./agentChatFollowUpQueueActions"
import { selectAgentChatFollowUpAttachments } from "./agentChatFollowUpAttachments"
import { createAgentChatSubmitAdmissionActions } from "./agentChatSubmitAdmissionActions"
import { createAgentChatDesktopProtocolDraftActions } from "./agentChatDesktopProtocolDraftActions"
import { AgentChatStopPresentation, useAgentChatStopRunActions } from "./agentChatStopRunActions"
import { createAgentChatSubmitEntryActions } from "./agentChatSubmitEntryActions"
import { createAgentChatDesktopRunControlActions } from "./agentChatDesktopRunControlActions"
import { withAgentChatApprovalActionFeedback } from "./agentChatApprovalActionFeedback"
import { AgentChatBlockingSlotProvider } from "./agentChatBlockingSlot"
import { useAgentChatRunHandoff } from "./agentChatRunHandoff.ts"
import type { CodevalancheStudioWorkspaceRevisionNotice } from "@/app/studio/_components/workspaceRevisionNoticeModel"
import { useCodevalancheChatModelNotices } from "@/app/studio/_components/useCodevalancheChatModelNotices"
import { useCodevalancheDesktopPowerActivity } from "@/app/studio/_components/useCodevalancheDesktopPowerActivity"
import { codevalancheRouteFetch, requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import type { CodevalancheComposerFastModeSubmission } from "../codevalancheComposerFastModeBinding.ts"
import { acceptCodevalancheAgentRunStepsLiveEvent } from "../codevalancheAgentRunStepsStore"
import { useStudioAttachmentHistoryObservation } from "../codevalancheStudioAttachmentDelivery"
import {
  createInitialStudioState,
  selectStudioChatState,
  studioReducer,
} from "@/app/studio/_state/studioReducer"
import type { StudioChatRunPromptDraft as StudioChatPromptDraft } from "./studioComposerRunDraftStorage.ts"
import { buildAgentChatRunChoiceSelection, isAgentChatSelectedRunChoiceAvailable } from "./agentChatNativeDefaultSelection.ts"
import {
  DRAFT_WORKSPACE_CONVERSATION_ID,
  isDraftWorkspaceConversationId,
} from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { buildCodevalancheWorkspaceRevisionToken } from "@/lib/codevalanche/workspace/workspaceRevision.ts"
import { createCoalescedRouterRefresh } from "./coalescedRouterRefresh"
import {
  buildStudioChatAttachmentBatchId,
  buildStudioLargePasteRecoveryPrompt,
  resolveStudioChatEffectiveAttachmentCapabilityNotice,
} from "./studioChatAttachmentModel"

import { useCodevalancheFirstRunComposerBinding, readCodevalancheFirstRunComposerToken } from "../onboarding/useCodevalancheFirstRunComposerBinding.ts"
import {
  migrateStoredStudioChatLocalEntries,
  readStoredStudioChatLocalEntries,
} from "./studioChatLocalEntriesStorage"
import { useCodevalancheDesktopAgentRunActions } from "./useCodevalancheDesktopAgentRunActions"
import { useCodevalancheStudioUiStateOverride } from "./codevalancheStudioUiStateOverride"
import {
  projectQueueSnapshotToPrompts,
  type QueueAuthoritySnapshot,
} from "./agentChatQueueAuthorityClient"
import { WaitingMessageActions } from "../WaitingMessageActions"
import { useAgentChatQueueAuthority } from "./agentChatQueueAuthorityHook.ts"
// Lot E — E1 (R2 S1a, S1b): the queue claim a run of this window holds, and its settlement.
import { createAgentChatQueueSettlement } from "./agentChatQueueSettlement.ts"
import { useAgentChatQueuedRowsIntoLiveRun } from "./useAgentChatQueuedRowsIntoLiveRun"
import { useLegacyQueueMigration } from "./useLegacyQueueMigration"
import {
  createAgentChatAiReviewHandlers,
  useAgentChatAiReviewLedger,
  useAgentChatAiReviewState,
} from "./useAgentChatAiReview"
import {
  buildStudioConversationHref,
  copyChatMessageToClipboard,
  notifyCodevalancheDesktopRunCompleted,
  notifyCodevalancheDesktopRunFailed,
  useAgentChatApprovalNotification,
} from "./agentChatContainerHelpers"
import {
  buildAgentChatDraftConversationKey,
  buildAgentChatDraftConversationComposerResetActions,
  isAgentChatSubmissionPresentationVisible,
  materializeAgentChatDraftConversationForSubmit,
  type AgentChatSubmissionPresentation,
} from "./agentChatDraftConversationMaterialization"
import { useAgentChatSubmittedPromptGuard } from "./agentChatSubmittedDraftRestore"
import {
  createAgentChatSubmittedDraftLifecycleHandlers,
} from "./agentChatSubmittedDraftLifecycleOwner"

import { PageAgentTurnProvider } from "../CodevalancheStudioPageAgentTurn"
import { StudioAnnotationChipsContext, useStudioAnnotationChips } from "./useStudioAnnotationChips"
import {
  resolveStudioChatBootstrapModels,
} from "./studioChatModelDiscovery"
import { claimStudioChatLocalEntriesAuthority, createAgentChatLocalEntriesHandlers } from "./agentChatLocalEntriesOwner"
import { readAgentChatDraftDisplayBody } from "./agentChatRunLifecycleEntries"
import { createAgentChatDesktopProtocolStreamPresentation } from "./agentChatRunEventHandlers"
import { useAgentChatSteerReceiptPresentation } from "./useAgentChatSteerReceiptPresentation"
import { settleAgentChatComposerLocalSteerAttempt } from "./agentChatComposerSteerReceiptState"
import { useStudioComposerDraft } from "./useStudioComposerDraft"
import { useStudioChatAttachments } from "./useStudioChatAttachments"
import { buildStudioChatConversationKey } from "./studioConversationChatState"
import { noteCodevalancheModelPickerClose } from "../codevalancheModelPickerCloseTrace"
import {
  resolveStudioConversationChatRenderBoundary,
  shouldRetractStudioConversationExternalRunState,
  useStudioConversationChatStates,
} from "./useStudioConversationChatStates"
import {
  createAgentChatSettledRunRefresh,
  type AgentChatSettledRunRefresh,
} from "./agentChatSettledRunRefresh"
import {
  useStudioRunAuthorityFence,
  useStudioRunController,
} from "./useStudioRunController"
import { useStudioComposerController } from "./useStudioComposerController"
import { useAgentChatScrollController } from "./useAgentChatScrollController"
import {
  useAgentChatRunningReview,
} from "./useAgentChatRunningReview"
import { useAgentChatGoalRegistry } from "./useAgentChatGoalRegistry"
import { useCodevalancheDesktopUsageLimitWarning } from "./useCodevalancheDesktopUsageLimitWarning"
import { useAlternateModelContinuation } from "./useAlternateModelContinuation"
import { isAbortError } from "@/lib/ai/abort.ts"
import { warmAgentChatDesktopProtocolRunLifecycle } from "./agentChatRunLifecycleWarmup.ts"
import { createAgentChatWorkingRunReader, resolveAgentChatRunActivity } from "./agentChatRunActivity.ts"
import { useCodevalancheRunningWorkConversationRun } from "../useCodevalancheRunningWork"
import { resolveAgentChatWatchedRunPresentation } from "./agentChatWatchedRun.ts"
// Lot C — C7 (RC-5): a watched run reads only what is new and streams live (see agentChatWatchedRunLive.ts).
import { dispatchCodevalancheStudioWorkspaceFilesChanged } from "@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"
const CHAT_RESET = "chat/resetRunningProgress" as const

export type { AgentChatContainerProps, AgentChatContainerRenderProps } from "./agentChatContainerProps.ts"

export function AgentChatContainer(input: AgentChatContainerProps) {
  const textDirection = useCodevalancheTextDirection()
  const coordinatorSurface = useCodevalancheStudioCoordinator()
  // The coordinator decides who works on what: nothing in its window offers "Hand off to another agent" (Maintainer, 30 Oct 2026).
  const router = useRouter()
  // Every run in this workspace completes through this one container, and each
  // completion asks the route to refetch. Ten finishing together asked ten
  // times for the same thing -- see `coalescedRouterRefresh.ts`.
  const coalescedRouterRefreshRef = useRef<ReturnType<typeof createCoalescedRouterRefresh> | null>(null)
  if (!coalescedRouterRefreshRef.current) {
    coalescedRouterRefreshRef.current = createCoalescedRouterRefresh(() => { dispatchCodevalancheStudioWorkspaceFilesChanged(); router.refresh() })
  }
  useEffect(() => () => coalescedRouterRefreshRef.current?.cancel(), [])
  // ONE refresh per settled run, whoever asks — the run's lifecycle, the
  // projection poll, the goal evidence (lane L2-A, round 6; see
  // agentChatSettledRunRefresh.ts). RETIRED: merging a run's end requests by
  // time alone, which let a request outside the 400 ms coalescer navigate a
  // second time 45 ms after the first.
  const settledRunRefreshRef = useRef<AgentChatSettledRunRefresh | null>(null)
  if (!settledRunRefreshRef.current) {
    settledRunRefreshRef.current = createAgentChatSettledRunRefresh({
      refresh: () => coalescedRouterRefreshRef.current?.refresh(),
    })
  }
  useEffect(() => () => settledRunRefreshRef.current?.cancel(), [])
  const requestSettledRunRefresh = settledRunRefreshRef.current.request
  const { requestProjectsActionRefresh, conversationWithAttention, observeCoordinatorWorkerRun, coordinatorWorkerKey } = useAgentChatProjectsSurface({ workspaceId: input.selectedWorkspace.id,
    conversationId: input.conversationId, conversation: input.conversation, refresh: () => coalescedRouterRefreshRef.current?.refresh(),
    onProjectsAttentionMaterialized: input.onProjectsAttentionMaterialized, onProjectsActionChanged: input.onProjectsActionChanged })
  const initialChatModelsRef = useRef<ReturnType<typeof resolveStudioChatBootstrapModels> | null>(null)
  if (!initialChatModelsRef.current) {
    initialChatModelsRef.current = resolveStudioChatBootstrapModels({
      desktopModeEnabled: readCodevalancheDesktopModeFromGlobal().enabled,
      webFallbackModels: [],
      webFallbackDefaultModelId: "",
    })
  }
  const [studioState, dispatch] = useReducer(
    studioReducer,
    {
      previewSession: null,
      chatModelOptions: initialChatModelsRef.current.models,
      selectedChatModelId: initialChatModelsRef.current.selectedModelId,
      chatModelsStatus: initialChatModelsRef.current.status,
    },
    (initialState) => createInitialStudioState({
      ...initialState,
      attachmentBatchId: buildStudioChatAttachmentBatchId(),
    }),
  )
  const reducerChat = selectStudioChatState(studioState)
  const activeConversationKey = buildStudioChatConversationKey(
    input.selectedWorkspace.id,
    input.conversationId,
  )
  const [modelAuthoritySettingsRevision, setModelAuthoritySettingsRevision] = useState(0)
  const modelAuthoritySettingsRevisionRef = useRef(modelAuthoritySettingsRevision)
  if (modelAuthoritySettingsRevision > modelAuthoritySettingsRevisionRef.current) {
    modelAuthoritySettingsRevisionRef.current = modelAuthoritySettingsRevision
  }
  const modelAuthorityIdentity = JSON.stringify([
    input.composerDraftStorageSubject.tenantId,
    input.composerDraftStorageSubject.userId,
    input.selectedWorkspace.id,
  ])
  const modelAuthorityEpoch = `${modelAuthorityIdentity}:${modelAuthoritySettingsRevision}`
  // The continuation registry, the live authority surface and the eight
  // decisions that read them belong to the run controller (Lot 7A.1). The
  // fence is bound below, once the render boundary is resolved.
  // Effort, account and harness are the active conversation's own, from its first render.
  const { selectedChatModelReasoning, setSelectedChatModelReasoning, setChatModelAccountMemory,
    chatModelAccountSelections, chatModelHarnessSelections, setChatModelHarnessMemory,
  } = useAgentChatConversationSelections(activeConversationKey)
  // A per-conversation "coordination pause" registry used to sit here. It was
  // retired with H45: nothing ever wrote to it, so it could only ever be empty
  // and the composer/timeline surfaces it fed were unreachable. A workspace
  // that moved under a draft is reported by `workspaceRevisionNotice` below —
  // raised from the same `stale_workspace` decision, by the passive
  // agent-coordination poll further down — and that is the only authority for
  // this state.
  const [workspaceRevisionNotice, setWorkspaceRevisionNotice] =
    useState<CodevalancheStudioWorkspaceRevisionNotice | null>(null)
  const aiReviewState = useAgentChatAiReviewState()
  const { aiReviewDecisions, aiReviewComments } = aiReviewState
  const [chatLifecycleAction, setChatLifecycleAction] = useState<AgentChatBranchLifecycleAction | null>(null)
  const chatModelNotices = useCodevalancheChatModelNotices(activeConversationKey)
  const runningReviewBaselineSnapshotId = input.latestWorkspaceSnapshotId || null
  const {
    runningReviewCompare: polledRunningReviewCompare,
    runningReviewHasAcceptedWrite,
    handleOpenRunningReviewChanges,
    handleUndoChangedFiles,
    setStudioFeedbackToast,
  } = useAgentChatRunningReview({
    workspaceId: input.selectedWorkspace.id,
    baselineSnapshotId: runningReviewBaselineSnapshotId,
    isRunningAgent: reducerChat.isRunningAgent,
    pendingPromptId: reducerChat.pendingPrompt?.id || null,
    latestReviewCompare: input.latestReviewCompare,
    selectedPath: input.selectedPath,
    onOpenCodeReview: input.onOpenCodeReview,
    setError: input.setError,
    refresh: () => startTransition(() => { dispatchCodevalancheStudioWorkspaceFilesChanged(); router.refresh() }),
  })
  // The live compare is re-fetched every 2.5s while a write run is in flight,
  // and `response.json()` mints a brand-new object graph each time even when
  // the diff is byte-identical. That reference is a PROP of the chat panel and
  // reaches the changed-files card, so a new identity re-renders the whole
  // rendered diff — every hunk, every line — four times a minute for nothing.
  // Comparing the payload is strictly cheaper than re-rendering it (V-271).
  const runningReviewCompare = useStableValue(polledRunningReviewCompare)
  const latestExplicitChatModelSelectionRef = useRef<{
    conversationKey: string
    modelAuthorityEpoch: string
    modelId: string | null
  }>({
    conversationKey: activeConversationKey,
    modelAuthorityEpoch,
    modelId: null,
  })
  const chatModelPickerRef = useRef<HTMLDivElement | null>(null)
  const chatInputRef = useRef<HTMLTextAreaElement | null>(null)
  // Annotation chips: clicks in the Browser panel's annotate mode, waiting in
  // this composer beside the person's own words; Send takes them all as one
  // turn (useStudioAnnotationChips.ts, agentChatAnnotatedTurn.ts).
  const annotationChips = useStudioAnnotationChips({
    conversationKey: activeConversationKey,
    onAdded: () => revealComposerForAnnotationChips(),
    onNotice: (message) => {
      revealComposerForAnnotationChips()
      setStudioFeedbackToast({ kind: "error", message })
    },
  })
  const forgetAnnotationChips = annotationChips.forget
  const { annotatedTurnInFlightRef, isSubmittingRef, queueHandOverChainRef } = useAgentChatSubmitRefs()
  const steerReceipts = useAgentChatSteerReceiptPresentation(input.composerDraftStorageSubject, activeConversationKey)
  const { harnessTelemetryByConversationRef, pendingSteerAttemptRef, setComposerSteerAttemptsByConversation } = steerReceipts
  const { dismissedBackgroundWorkKey, setDismissedBackgroundWorkKey } = useAgentChatBackgroundWorkDismissal()
  const [submissionPresentation, setSubmissionPresentation] =
    useState<AgentChatSubmissionPresentation | null>(null)
  const workspaceRevisionWorkspaceIdRef = useRef(input.selectedWorkspace.id)
  const workspaceRevisionRef = useRef(buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace))
  const latestObservedWorkspaceRevisionRef = useRef({
    revision: buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace),
    updatedAt: input.selectedWorkspace.updatedAt,
  })
  const {
    queueClaimLedgerRef,
    admissionCancelLatchRef,
    failedSendRetryMarkersRef,
    unconfirmedFollowUpsRef,
    materializingDraftsRef,
    committedFollowUpDoorsRef,
  } = useAgentChatSendLedgers<typeof queueFollowUpPrompt>(modelAuthorityEpoch)
  const {
    activeStudioRunRegistry,
    adoptActiveRunContext,
    getActiveRunContext,
    isAgentRunContextCurrent,
    isAgentRunContextRendered,
    abortAgentRunIfContextStale,
    throwIfAgentRunContextStale,
  } = useStudioRunController({
    workspaceId: input.selectedWorkspace.id,
    conversationId: input.conversationId,
    conversationKey: activeConversationKey,
    selectedPath: input.selectedPath,
    projectContext: input.projectContext,
  })
  const {
    activeConversationKeyRef,
    activeModelAuthorityIdentityRef,
    activeModelAuthorityEpochRef,
    getConversationChatState, dispatchChatActionForConversation, readQueuedPrompts, replaceQueuedPrompts,
  } = useStudioConversationChatStates({
    studioState,
    chat: reducerChat,
    dispatch,
    workspaceId: input.selectedWorkspace.id,
    conversationId: input.conversationId,
    activeConversationKey,
    modelAuthorityIdentity,
    modelAuthorityEpoch,
    onActiveConversationReplaced: (nextChat, reason, previousChat) => {
      if (shouldRetractStudioConversationExternalRunState({ reason, previousChat, nextChat })) {
        input.onConversationRunStateChange?.(input.conversationId, "idle")
      }
      if (reason === "workspace" || reason === "authority") {
        chatModelNotices.clearAll()
      }
    },
    setError: input.setError,
  })
  const activeConversationChatBoundary = resolveStudioConversationChatRenderBoundary({
    activeConversationKey,
    boundConversationKey: activeConversationKeyRef.current,
    activeModelAuthorityIdentity: modelAuthorityIdentity,
    boundModelAuthorityIdentity: activeModelAuthorityIdentityRef.current,
    activeModelAuthorityEpoch: modelAuthorityEpoch,
    boundModelAuthorityEpoch: activeModelAuthorityEpochRef.current,
    conversationId: input.conversationId,
    workspaceId: input.selectedWorkspace.id,
    reducerChat,
  })
  const isActiveConversationChatStateCurrent = activeConversationChatBoundary.isCurrent
  const chat = activeConversationChatBoundary.chat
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
    if (edit) takeMaterializedDraftEdit(edit)
  })
  // ONE owner for the run's authority, beside the one that owns its ownership.
  // Every capture, refusal, staleness check and continuation in this container
  // comes from here; nothing recomputes the four fields on its own.
  const {
    latestModelAuthorityIdentityRef,
    latestModelAuthoritySurfaceRef,
    captureModelAuthorityTicket,
    hasCurrentModelAuthority,
    rejectStaleModelAuthorityAction,
    captureCurrentModelAuthorityTicket,
    isModelAuthorityTicketCurrent,
    isRunModelAuthorityCurrent,
    runWithCurrentModelAuthority,
    abortStaleModelAuthorityContinuations,
    beginModelAuthorityContinuation,
  } = useStudioRunAuthorityFence({
    workspaceId: input.selectedWorkspace.id,
    activeConversationKey,
    modelAuthorityIdentity,
    modelAuthorityEpoch,
    isActiveConversationChatStateCurrent,
    boundConversationKeyRef: activeConversationKeyRef,
    boundModelAuthorityIdentityRef: activeModelAuthorityIdentityRef,
    boundModelAuthorityEpochRef: activeModelAuthorityEpochRef,
    setError: input.setError,
  })
  const firstRunBindingSelections = useCodevalancheFirstRunComposerBinding({
    raw: readCodevalancheFirstRunComposerToken(), workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId,
    conversationKey: activeConversationKey, options: chat.chatModelOptions, connections: chat.chatModelConnections,
    readOnlyCatalog: chat.chatModelsReadOnlyPresentation,
    accounts: chatModelAccountSelections, harnesses: chatModelHarnessSelections, nowMs: Date.now(),
    setAccounts: setChatModelAccountMemory, setHarnesses: setChatModelHarnessMemory,
  })
  const accountAdjustedChatModelOptions = useMemo(
    () => applyCodevalancheStudioModelBindingSelections(
      chat.chatModelOptions,
      firstRunBindingSelections.accounts,
      firstRunBindingSelections.harnesses,
    ),
    // The harness map is a real dependency: without it a harness change would be
    // read through a stale closure and the adjusted options would never move.
    [chat.chatModelOptions, firstRunBindingSelections.accounts, firstRunBindingSelections.harnesses],
  )
  // Identity-preserving: with no account choices this IS `chat`, so the
  // single-account world keeps today's object graph byte for byte.
  const chatWithAccountSelections = useMemo(
    () => accountAdjustedChatModelOptions === chat.chatModelOptions
      ? chat
      : { ...chat, chatModelOptions: [...accountAdjustedChatModelOptions] },
    [chat, accountAdjustedChatModelOptions],
  )
  /**
   * The row the composer falls back to when nothing was ever recorded, and the
   * row that wears the "Default" badge in the picker. ONE value for both, so
   * the badge can never name a model other than the one a fresh conversation
   * actually opens on. The host's own `isDefault` is preferred whenever it
   * names a row that can run; otherwise the first runnable row wins.
   */
  const terminalDefaultChatModelId = useMemo(
    () => resolveCodevalancheStudioDefaultRunnableModelId({
      options: accountAdjustedChatModelOptions,
      connections: chat.chatModelConnections,
      preferredModelId: accountAdjustedChatModelOptions.find((option) => option.isDefault === true)?.id ?? null,
    }),
    [accountAdjustedChatModelOptions, chat.chatModelConnections],
  )
  const catalogSelectedChatModel = accountAdjustedChatModelOptions.find((model) => model.id === chat.selectedChatModelId) ?? null
  const selectedChatModel = catalogSelectedChatModel && chat.selectedChatModelChoice ? { ...catalogSelectedChatModel, modelChoice: chat.selectedChatModelChoice } : catalogSelectedChatModel
  const selectedRunModelChoice = chat.selectedChatRunChoice ?? chat.selectedChatModelChoice ?? selectedChatModel?.modelChoice
  /**
   * 4B.3. Execution routing used to read `selectedChatModel?.modelChoice?.harnessId`
   * on its own while the composer's display and the Send gate read a separate
   * readiness resolution — the separation
   * `codevalancheStudioComposerModelReadiness.ts` declares in its own header.
   * Three readers, two derivations, and nothing structural stopping them from
   * disagreeing about which model, which harness and which account a prompt is
   * about to run on. This is the ONE resolution all three now read.
   *
   * It resolves against the CURRENT option list, so a selection whose row is gone
   * (a revoked credential, a disabled provider, a catalog refresh) resolves to
   * nothing rather than to another row — the selection is not silently moved, and
   * a refused selection carries no binding for routing to dispatch with.
   */
  const resolvedModelSelection = resolveCodevalancheStudioModelSelection({
    requestedModelId: chat.selectedChatModelId,
    options: accountAdjustedChatModelOptions,
    connections: chat.chatModelConnections,
  })
  /**
   * The resolution's binding first. The fallback is DISPLAY continuity, not a
   * dispatch path: a row that cannot run still has a harness worth naming in the
   * permissions panel and the follow-up capability, and the submit gate reads the
   * SAME resolution (`hasRunnableModel`), so a selection this resolver refuses
   * cannot be sent regardless of what is displayed beside it.
   */
  const selectedHarnessId = selectedRunModelChoice?.harnessId ?? resolvedModelSelection.harnessId ?? null
  // Primitives, not the `selectedChatModel` object itself (worker5,
  // 20260903 — "Checking permissions…" lingering). `selectedChatModel` is
  // re-derived via `.find()` on every render, including every streamed
  // event while a run is going, so a NEW object reference is common even
  // when the selected model has not actually changed. The effect below used
  // to depend on that object directly: each such render re-fired it, aborted
  // the in-flight fetch, and started a new one, which on a run whose events
  // arrive faster than one round trip could starve the fetch of a chance to
  // ever resolve — stuck on "Checking permissions…" for the run's whole
  // lifetime. This binding key already reduces every field the effect
  // actually reads to one primitive string; the effect below depends on it
  // (plus the two fields the fetch call needs directly) instead of the
  // object, which can only fire the effect the SAME number of times or fewer.
  const selectedChatModelId = selectedChatModel?.id ?? null
  useAgentChatVoiceModelReport({ input, chat, selectedChatModelId, isActiveConversationChatStateCurrent })
  const selectedChatModelConnectionId = selectedRunModelChoice?.connectionId ?? null
  const nativeDiscovery = useAgentChatNativePermissionDiscovery({
    input, selectedChatModelId, selectedHarnessId, selectedChatModelConnectionId, selectedRunModelChoice,
    // N29, 13 Oct: lets the first render bind the durable model's own row.
    chatModelOptions: accountAdjustedChatModelOptions,
    modelAuthorityEpoch, modelAuthorityIdentity,
  })
  const { codevalancheFirstSurface, permissionDiscovery, nativePermissionCatalog,
    nativePermissionDiscoveryStatus, runtimeInventory } = nativeDiscovery
  const chatModelHarnessAvailability = useMemo(
    () => listCodevalancheStudioHarnessAvailability(selectCodevalancheStudioStartHarness({
      inventory: runtimeInventory.inventory,
      loaded: runtimeInventory.loaded,
    })),
    [runtimeInventory.inventory, runtimeInventory.loaded],
  )
  // The harness's own display name, so the composer notice can say WHO hears
  // the message rather than "the agent".
  const selectedHarnessLabel = findCodevalancheHarness(selectedHarnessId ?? "")?.label ?? null
  // A task with no project starts at the harness default; a conversation in a
  // project inherits that project's last used mode, then the app-wide one.
  const nativePermissionEntryPoint = input.conversation?.projectlessTask === true
    ? "projectless-task" as const
    : "project" as const
  const { nativePermission, nativePermissionPreferredProfileId, nativePermissionAdmission, nativePermissionHasPendingSelection, shouldSuppressNativePermissionReport,
    handleSelectNativePermission, readNativePermissionForSubmit, finalizeNativePermissionForSubmit, adoptNativePermissionSelectionsForConversation } = useAgentChatNativePermissionPreference({
    input, selectedHarnessId, nativePermissionEntryPoint, modelAuthorityIdentity, discovery: nativeDiscovery, runningPrompt: chat.pendingPrompt,
    readReportedRunId: () => readDesktopAgentProjection(activeConversationKey)?.runId ?? null, coordinator: Boolean(coordinatorSurface), coordinatorOwn: !!coordinatorSurface && coordinatorSurface.conversationId === input.conversationId,
  })
  const selectedChatModelIntelligence = chat.selectedChatRunChoice ? null : coerceChatModelIntelligence(
    adaptCodevalancheChatModelOptionToPolicy(selectedChatModel),
    selectedChatModelReasoning,
  )
  const {
    conversationGoals,
    activeGoal,
    resolveRunnableActiveGoalForRun,
    goalListVisible,
    goalActionPending,
    setGoalActionPending,
    goalControlState, captureGoalScope, isGoalScopeCurrent,
    goalNowMs,
    postGoalActionForConversation,
  } = useAgentChatGoalRegistry({
    authorityIdentity: modelAuthorityIdentity,
    workspaceId: input.selectedWorkspace.id,
    conversationId: input.conversationId,
    activeConversationKeyRef,
    setError: input.setError,
  })

  const activeGoalRef = useAgentChatActiveGoalRef(activeGoal)

  // Standing usage-limit banner for the selected model's subscription
  // provider (the composer card above the goal card). Derivation and
  // dismissal live in codevalancheDesktopUsageLimitWarning.ts.
  const usageLimitWarning = useCodevalancheDesktopUsageLimitWarning({
    selectedModelId: chat.selectedChatModelId ?? "",
    isRunningAgent: chat.isRunningAgent,
  })

  const {
    composerDraftRef,
    captureComposerDraftHydrationState,
    captureComposerDraftSubmissionState,
    takeMaterializedDraftEdit, writeMaterializedComposerDraft, isMaterializedContentCurrent,
    restoreComposerDraftContent,
    buildComposerDraftFromCurrentChat,
    patchActiveComposerDraft,
    patchStoredComposerDraft,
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
      reasoningEffort: getChatModelRequestReasoningEffort(adaptCodevalancheChatModelOptionToPolicy(selectedChatModel), selectedChatModelIntelligence) ?? null,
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
  const readComposerFollowUpAttachments = (state = getConversationChatState(activeConversationKey), isRunning = readWorkingRun().isRunning) =>
    selectAgentChatFollowUpAttachments({ isRunning, pendingChatAttachments: state.pendingChatAttachments, runningPrompt: state.pendingPrompt })
  const {
    attachmentFeedback,
    attachmentCapabilityNotice,
    setAttachmentCapabilityNotice,
    setAttachmentFeedback,
    handleAddChatAttachmentFiles,
    uploadTransientChatAttachmentFile,
    handleRemoveChatAttachment,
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
    updateActiveComposerDraftAttachments,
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
    patchStoredComposerDraft(input.conversationId, { body: restored, pendingAdmissionKey: undefined })
    return restored
  }
  const { dictationOwner, handleAppendVoiceTranscript, handleApplyVoiceDictation } = useAgentChatDictationOwner({ input, activeConversationKey,
    activeConversationKeyRef, chatInputRef, getConversationChatState, dispatchChatActionForConversation, patchStoredComposerDraft,
    // Read when called: the guard is declared further down this component.
    readSubmittedPromptGuard: () => submittedPromptGuard,
    chat, selectedRunModelChoice, selectedChatModelIntelligence, selectedChatModel, workspaceRevisionRef, dispatch, forgetAnnotationChips, setAttachmentFeedback })
  useAgentChatPullRequestFixEvents({ input, chat, dispatch, patchActiveComposerDraft, chatInputRef })
  useAgentChatQuickAskEvent({ input, chat, dispatch, patchActiveComposerDraft, chatInputRef }) // W6-TRAY: Quick Ask into the draft on screen
  const applyQueueAuthoritySnapshot = (snapshot: QueueAuthoritySnapshot) => {
    if (!hasCurrentModelAuthority()) return
    const snapshotAuthorityTicket = captureModelAuthorityTicket()
    if (!isModelAuthorityTicketCurrent(snapshotAuthorityTicket)) return
    replaceQueuedPrompts(projectQueueSnapshotToPrompts(snapshot))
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
    selectedChatModel,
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
    readHandleStopAgentRun: () => handleStopAgentRun,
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
    dispatchChatActionForConversation, setDesktopAgentProjectionForConversation, setStudioFeedbackToast,
    onTurnSettled: annotationChips.settleSent,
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
    input: { ...input, requestedNativeRunId: input.requestedNativeRunId ?? linkedNativeRunId, observeCoordinatorWorkerRun }, activeConversationKey, activeConversationKeyRef, modelAuthorityEpoch, modelAuthorityIdentity,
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
  useEffect(() => {
    if (!chat.chatModelPickerOpen) {
      return
    }
    function handlePointerDown(event: PointerEvent) {
      const container = chatModelPickerRef.current
      const target = event.target
      const targetNode = target instanceof Node ? target : null
      const isModelPickerOverlay = target instanceof Element &&
        Boolean(target.closest("[data-codevalanche-model-picker-overlay='true']"))
      if (container && targetNode && !container.contains(targetNode) && !isModelPickerOverlay) {
        noteCodevalancheModelPickerClose("outside-press")
        dispatch({ type: "chat/setModelPickerOpen", open: false })
      }
    }
    function handleKeydown(event: KeyboardEvent) {
      // shortcut: model-picker-close
      if (event.key === "Escape") {
        noteCodevalancheModelPickerClose("escape")
        dispatch({ type: "chat/setModelPickerOpen", open: false })
      }
    }
    document.addEventListener("pointerdown", handlePointerDown)
    document.addEventListener("keydown", handleKeydown)
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown)
      document.removeEventListener("keydown", handleKeydown)
    }
  }, [chat.chatModelPickerOpen])
  useEffect(() => {
    if (chat.isRunningAgent) {
      if (chat.chatModelPickerOpen) noteCodevalancheModelPickerClose("run-started")
      dispatch({ type: "chat/setModelPickerOpen", open: false })
    }
  }, [chat.isRunningAgent])
  // Performance & Power: a running agent is qualifying work. This only REPORTS
  // it — whether Windows is asked to stay awake is decided by the setting, in
  // Electron main. When the run ends, or this view unmounts, the claim is
  // retracted immediately.
  useCodevalancheDesktopPowerActivity({
    kind: "agent_run",
    workId: activeConversationKey,
    active: chat.isRunningAgent === true,
  })
  useAgentChatWorkspaceRevisionContinuity({
    input, chat, activeConversationKey, activeConversationKeyRef, modelAuthorityIdentity,
    isActiveConversationChatStateCurrent, workspaceRevisionRef, workspaceRevisionWorkspaceIdRef,
    latestObservedWorkspaceRevisionRef, getActiveComposerDraftWorkspaceRevision, getWorkspaceRevisionSensitiveBaseline,
    setWorkspaceRevisionNotice, setActiveComposerDraftWorkspaceRevision, raiseWorkspaceRevisionNotice,
  })
  useEffect(() => {
    if (!chat.chatModelPickerOpen) {
      dispatch({ type: "chat/setModelPickerView", view: "root" })
    }
  }, [chat.chatModelPickerOpen])
  useEffect(() => {
    if (!chat.chatModelPickerOpen) {
      dispatch({ type: "chat/setModelPickerAnchor", anchor: null })
      return
    }
    function updateChatModelPickerAnchor() {
      const container = chatModelPickerRef.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      dispatch({
        type: "chat/setModelPickerAnchor",
        anchor: resolveCodevalancheStudioModelPickerAnchor({
          trigger: rect,
          viewport: { width: window.innerWidth, height: window.innerHeight },
          direction: textDirection,
        }),
      })
    }
    updateChatModelPickerAnchor()
    window.addEventListener("resize", updateChatModelPickerAnchor)
    window.addEventListener("scroll", updateChatModelPickerAnchor, true)
    return () => {
      window.removeEventListener("resize", updateChatModelPickerAnchor)
      window.removeEventListener("scroll", updateChatModelPickerAnchor, true)
    }
  }, [chat.chatModelPickerOpen, textDirection])
  useEffect(() => {
    if (!isActiveConversationChatStateCurrent) return
    if (!claimStudioChatLocalEntriesAuthority(
      modelAuthorityIdentity,
      input.selectedWorkspace.id,
      input.conversationId,
    )) return
    const storedEntries = readStoredStudioChatLocalEntries(input.selectedWorkspace.id, input.conversationId)
    if (storedEntries.length === 0) return
    dispatch({ type: "chat/addLocalEntries", entries: storedEntries })
    void migrateStoredStudioChatLocalEntries(input.selectedWorkspace.id, input.conversationId, storedEntries)
  }, [activeConversationKey, input.conversationId, input.selectedWorkspace.id, isActiveConversationChatStateCurrent, modelAuthorityIdentity])
  useAgentChatComposerDraftHydration({
    input, chat, dispatch, activeConversationKey, activeConversationKeyRef, modelAuthorityIdentity,
    isActiveConversationChatStateCurrent, workspaceRevisionRef, composerDraftRef, locallyRestoredComposerModelRef,
    getComposerDraftWorkspaceRevision, captureComposerDraftHydrationState, patchActiveComposerDraft,
    setSelectedChatModelReasoning, terminalDefaultChatModelId,
    takeLeavingComposerCarry: (openedBody) => {
      const taken = consumePendingLeavingComposerCarry({ workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId }, openedBody, Date.now())
      if (!taken) return null
      // The conversation the words were typed into gets back what it had.
      if (taken.source.workspaceId === input.selectedWorkspace.id) patchStoredComposerDraft(taken.source.conversationId, { body: taken.sourceBody })
      return taken.body
    },
  })
  useAgentChatAiReviewLedger(input, aiReviewState)
  const streamingContentLength = chat.localEntries.reduce((total, entry) => total + entry.body.length, 0)
  const {
    chatScrollRef,
    anchorSpacerRef,
    scrollChatToBottom,
    primeSubmittedTurnAutoFollow,
    cancelSubmittedTurnAutoFollow,
    handleChatScroll,
    handleChatWheel,
  } = useAgentChatScrollController({
    workspaceId: input.selectedWorkspace.id,
    conversationId: input.conversationId,
    conversationEntryCount: input.conversation?.entries.length || 0,
    // Used only to tell "the older page has not arrived yet" from "that message
    // is gone", when a saved scroll position names a turn that is not rendered.
    transcriptMessageIds: input.conversation?.entries.map((entry) => entry.id),
    latestRunId: chat.latestRun?.id || null,
    pendingPromptId: chat.pendingPrompt?.id || null,
    pendingPromptCreatedAt: chat.pendingPrompt?.createdAt || null,
    streamingContentLength,
    noticeCount: chatModelNotices.notices.length,
    isRunningAgent: chat.isRunningAgent,
    // Lot fidelity F-C: stated only when it changes, not on every scroll decision.
    showScrollToBottom: chat.showScrollToBottom,
    onRequestOlderHistory: input.onRequestOlderHistory,
    olderHistoryRemaining: input.historyOlderRemaining,
    dispatch,
  })
  // The running-progress counter is a DISPLAY clock, not a poll: it turns the
  // wall clock into an elapsed label and touches no network. It therefore
  // shares the app's single 1s ticker (V-272) instead of owning a private
  // interval, and unsubscribes the moment no run is in flight.
  const runningProgressClockActive = Boolean(chat.isRunningAgent && chat.pendingPrompt)
  const runningProgressNowMs = useNowMs(1000, { enabled: runningProgressClockActive })
  // Q51: a run re-entered from elsewhere counts from ITS start, on the same shared ticker.
  const watchedRunClockEnabled = Boolean(!chat.isRunningAgent && agentChatRunActivity.isRunning && watchedRunEvidence?.startedAt)
  const watchedRunNowMs = useNowMs(1000, { enabled: watchedRunClockEnabled })
  const watchedRun = resolveAgentChatWatchedRunPresentation({
    evidence: watchedRunEvidence,
    projectionRunId: desktopAgentProjection?.runId,
    projectionRunning: agentChatRunActivity.isRunning,
    lifecycleAttached: chat.isRunningAgent || activeStudioRunRegistry.isActive(activeConversationKey),
    nowMs: watchedRunNowMs,
  })
  useEffect(() => {
    if (!runningProgressClockActive) {
      dispatch({ type: CHAT_RESET })
      return
    }
    const startedAtMs = chat.runningStartedAtMs
    dispatch({
      type: "chat/setRunningProgress",
      elapsedMs: startedAtMs === null ? 0 : Math.max(0, runningProgressNowMs - startedAtMs),
    })
  }, [runningProgressClockActive, chat.runningStartedAtMs, runningProgressNowMs])
  async function materializeDraftConversationForSubmit(draft: StudioChatPromptDraft, isAuthorityCurrent: () => boolean) {
    const materialized = await materializeAgentChatDraftConversationForSubmit({
      draft,
      workspaceId: input.selectedWorkspace.id,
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
      current, activeConversationKey, attempt, { state: "unconfirmed", retry: () => { void submitEntryActions.retryUnconfirmedSteer(attempt) } })),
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
  const { queueFollowUpPrompt, queueFollowUpForMaterializingConversation, readUnconfirmedFollowUp } = useAgentChatFollowUpQueueActions({
    input, activeConversationKey, activeConversationKeyRef, chatInputRef, getConversationChatState,
    agentChatRunActivity, isEditingQueuedPrompt, dispatchChatActionForConversation, patchActiveComposerDraft,
    patchStoredComposerDraft, failedSendRetryMarkersRef, unconfirmedFollowUpsRef,
    isSubmittingRef, queueHandOverChainRef, handleQueueAgentPrompt, readNativePermissionForSubmit, queueAuthority,
    setStudioFeedbackToast, modelAuthorityIdentity, latestModelAuthorityIdentityRef, committedFollowUpDoorsRef,
    readFollowUpBehavior: () => followUpCapability.effectiveBehavior,
  })
  const { clearSubmittedLocalChatAttachments, clearSubmittedComposerDraft, restoreSubmittedDraftToComposer, reconcileRestoredComposerAdmission } =
    createAgentChatSubmittedDraftLifecycleHandlers({
      input, getConversationChatState, dispatchChatActionForConversation, activeConversationKeyRef,
      patchActiveComposerDraft, patchStoredComposerDraft, chatInputRef, composerDraftRef, isMaterializedContentCurrent,
      clearComposerReferencesForConversation, failedSendRetryMarkersRef, setSelectedChatModelReasoning, dispatch,
    })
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
    patchActiveComposerDraft, createRunPresentationScope, materializeDraftConversationForSubmit, finalizeNativePermissionForSubmit, adoptNativePermissionSelectionsForConversation,
    restoreSubmittedDraftToComposer, runCodevalancheDesktopAgentProtocolDraft,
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
  useAgentChatQueuedRowsIntoLiveRun({ isRunningAgent: agentChatRunActivity.isRunning, runId: readWorkingRunId(), backgroundWorkState: harnessTelemetryByConversationRef.current.get(activeConversationKey)?.backgroundWork?.state, followUpBehavior: followUpCapability.effectiveBehavior, steerSupported: followUpCapability.steerSupported, runningModelId: chat.pendingPrompt?.modelId, queuedPrompts: chat.queuedPrompts, steer: handleSteerQueuedPrompt, resume: queueAuthority.resumeHeld })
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
  const { handleStopAgentRun, stopFeedbackRunId } = useAgentChatStopRunActions({
    captureGoalScope, isGoalScopeCurrent, getActiveRunContext, input, activeStudioRunRegistry,
    activeConversationKey, desktopAgentProjection, runningWorkReceipt, readDesktopAgentProjection, setDesktopAgentProjection,
    dispatchChatActionForConversation, router, admissionCancelLatchRef, refreshQueue: queueAuthority.refresh,
    recovery: { choices: pendingRecoveryChoices, stop: () => handleRecoverDesktopAgentRun("stop") }, readPendingHandoffRunId,
  })

  // Resolves whether the clipboard took the text: the Copy buttons ignore it, and `/copy` (QSV-04) keeps its draft on false.
  async function handleCopyChatMessage(messageId: string, content: string): Promise<boolean> {
    const copied = await copyChatMessageToClipboard(content)
    if (!copied) {
      input.setError(createCodevalancheStudioMessage("studio.core.copyIsBlockedInThisBrowserSelectTheMessageTextAndCopyItManually"))
      return false
    }
    input.setError(null)
    dispatch({ type: "chat/setCopiedMessageId", messageId })
    window.setTimeout(() => dispatch({ type: "chat/setCopiedMessageId", messageId: null }), 1600)
    return true
  }
  const { handleSubmitPreviewEvidencePrompt, revealComposerForAnnotationChips, submitAnnotatedComposerTurn } =
    createAgentChatPreviewAnnotationActions({
      input, chat, selectedHarnessId, nativePermission, readNativePermissionForSubmit, permissionDiscovery, nativePermissionAdmission,
      captureCurrentModelAuthorityTicket, resolveChatModelSelectionForSubmit, activeStudioRunRegistry, activeConversationKey,
      agentChatRunActivity, getActiveComposerDraftWorkspaceRevision, uploadTransientChatAttachmentFile, getActiveRunContext,
      dispatch, readQueuedPrompts, queueAuthority, runWithCurrentModelAuthority, runMaterializedChatDraft, chatInputRef,
      annotationChips, annotatedTurnInFlightRef, activeConversationKeyRef, submitDraftAfterPermission,
      dispatchChatActionForConversation, patchActiveComposerDraft, getConversationChatState,
    })
  const submitEntryActions = createAgentChatSubmitEntryActions({
    input, isEditingQueuedPrompt, selectedHarnessId, nativePermission, readNativePermissionForSubmit, permissionDiscovery, captureCurrentModelAuthorityTicket,
    isModelAuthorityTicketCurrent, materializingDraftsRef, activeConversationKey, chatInputRef, chat,
    queueFollowUpForMaterializingConversation, isSubmittingRef, annotationChips,
    submitAnnotatedComposerTurn, dispatch, patchActiveComposerDraft,
    pendingSteerAttemptRef, steerRunningAgent, setStudioFeedbackToast, followUpCapability,
    getConversationChatState, dispatchChatActionForConversation, patchStoredComposerDraft, setComposerSteerAttemptsByConversation, activeConversationKeyRef, // B2/B13
    activeStudioRunRegistry, desktopAgentProjection, readQueuedPrompts, queueHandOverChainRef,
    readLiveRunModelBinding: (runId) => runId === steerRunId ? steerBinding : undefined,
    failedSendRetryMarkersRef, resolveChatModelSelectionForSubmit, getActiveComposerDraftWorkspaceRevision,
    composerDraftRef, queueFollowUpPrompt, readUnconfirmedFollowUp, primeSubmittedTurnAutoFollow,
    submitDraftAfterPermission, cancelSubmittedTurnAutoFollow, stopAgentRun: (target) => { void handleStopAgentRun(undefined, target) },
    hasPendingInitialStart: () => admissionCancelLatchRef.current.hasPendingInitialStart(activeConversationKey) || !!readPendingHandoffRunId(),
    agentChatRunActivity,
    readRunHeldAfterAnswer: (runId) => {
      const telemetry = harnessTelemetryByConversationRef.current.get(activeConversationKey)
      return hasCurrentModelAuthority() && telemetry?.activityRunId === runId && telemetry.backgroundWork?.state === "held"
    },
    readLiveRun: readWorkingRun,
  })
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
            scrollContainerRef={chatScrollRef}
          />
          <AgentChatStopPresentation stop={handleStopAgentRun} feedbackRunId={!uiStateOverride && !pendingRunHandoff ? stopFeedbackRunId : null}>
          <CodevalancheStudioChatPanel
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
            chatModelsStatus={uiStateOverride?.chatModelsStatus ?? chat.chatModelsStatus}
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
            nativePermissionCatalog={nativePermissionCatalog}
            nativePermissionDiscoveryStatus={nativePermissionDiscoveryStatus}
            nativePermissionPolicyReady={permissionDiscovery.policyReady}
            nativePermissionVocabulary={permissionDiscovery.vocabulary}
            nativePermissionPreferredProfileId={nativePermissionPreferredProfileId}
            nativePermission={nativePermission}
            nativePermissionHasPendingSelection={nativePermissionHasPendingSelection || shouldSuppressNativePermissionReport(desktopAgentProjection?.runId)}
            onRetryNativePermissionDiscovery={permissionDiscovery.retry}
            onSelectNativePermission={withAgentChatLiveNativePermission(handleSelectNativePermission, readWorkingRunId, liveSettingNote.report)}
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
            renderWaitingMessageActions={uiStateOverride ? undefined : row => (
              <WaitingMessageActions key={JSON.stringify([activeConversationKey, modelAuthorityEpoch, row.queueRowId])}
                row={row} change={queueAuthority.changeWaitingMessage}
                warn={() => {
                  if (activeConversationKeyRef.current === activeConversationKey && hasCurrentModelAuthority()) {
                    setStudioFeedbackToast({ kind: "error", message: studioT("studio.queue.changeUnconfirmed") })
                  }
                }} />
            )}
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
              // An admitted New task has its own destination, independent of the address bar.
              if (!input.sideChatModelSource) writePendingLeavingComposerCarry(noteLeavingComposerEdit({ previous: readPendingLeavingComposerCarry(),
                bound: { workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId },
                address: typeof window === "undefined" || materializingDraftsRef.current.get(activeConversationKey)
                  ? null : readStudioConversationAddressFromSearch(window.location.search),
                bodyBefore: chat.agentPrompt, body: prompt, nowMs: Date.now() }))
              // A handover also empties the box. Only an editor change abandons the retry.
              if (!prompt.trim()) unconfirmedFollowUpsRef.current.delete(activeConversationKey)
              submittedPromptGuard.handleChangeAgentPrompt(prompt)
              if (!input.sideChatModelSource && isDraftWorkspaceConversationId(input.conversationId)) {
                materializingDraftsRef.current.noteEdit(activeConversationKey, composerDraftRef.current)
              }
              // Probe T03: the run's script is loaded before Send, not in its connection queue.
              warmAgentChatDesktopProtocolRunLifecycle(prompt)
            }}
            onRecoverRejectedComposerText={handleRecoverRejectedComposerText}
            onAppendVoiceTranscript={handleAppendVoiceTranscript}
            onApplyVoiceDictation={handleApplyVoiceDictation}
            dictationOwnerId={dictationOwner.token}
            onAddAttachmentFiles={handleAddChatAttachmentFiles}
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
    </AgentHandoffHeaderSlotProvider>
  )
}
