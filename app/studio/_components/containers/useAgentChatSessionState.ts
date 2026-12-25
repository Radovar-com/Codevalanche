"use client"
import { useAgentChatProjectsSurface } from "./useAgentChatProjectsSurface.ts"
import { useAgentChatSendLedgers, useAgentChatSubmitRefs } from "./useAgentChatSendLedgers.ts"
import { useCodevalancheStudioCoordinator } from "../codevalancheStudioCoordinatorContext.tsx"
import { useAgentChatBackgroundWorkDismissal } from "./useAgentChatBackgroundWork"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import { startTransition, useEffect, useRef, useReducer, useState } from "react"
import { useRouter } from "next/navigation"
import { useStableValue } from "@/hooks/useStableValue"
import { useCodevalancheTextDirection } from "@/lib/localization/codevalancheLocalizationRuntime"
import { useAgentChatConversationSelections } from "./useAgentChatConversationSelections"
import type { AgentChatBranchLifecycleAction } from "./agentChatBranchPrompt"
import type { useAgentChatFollowUpQueueActions } from "./agentChatFollowUpQueueActions"
import type { CodevalancheStudioWorkspaceRevisionNotice } from "@/app/studio/_components/workspaceRevisionNoticeModel"
import { useCodevalancheChatModelNotices } from "@/app/studio/_components/useCodevalancheChatModelNotices"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { createInitialStudioState, selectStudioChatState, studioReducer } from "@/app/studio/_state/studioReducer"
import { buildCodevalancheWorkspaceRevisionToken } from "@/lib/codevalanche/workspace/workspaceRevision.ts"
import { createCoalescedRouterRefresh } from "./coalescedRouterRefresh"
import { buildStudioChatAttachmentBatchId } from "./studioChatAttachmentModel"
import { useAgentChatAiReviewState } from "./useAgentChatAiReview"
import { type AgentChatSubmissionPresentation } from "./agentChatDraftConversationMaterialization"
import { useStudioAnnotationChips } from "./useStudioAnnotationChips"
import { resolveStudioChatBootstrapModels } from "./studioChatModelDiscovery"
import { useAgentChatSteerReceiptPresentation } from "./useAgentChatSteerReceiptPresentation"
import { buildStudioChatConversationKey } from "./studioConversationChatState"
import { resolveStudioConversationChatRenderBoundary, shouldRetractStudioConversationExternalRunState, useStudioConversationChatStates } from "./useStudioConversationChatStates"
import { useAgentChatSettledRunRefresh } from "./useAgentChatSettledRunRefresh.ts"
import { useStudioRunController } from "./useStudioRunController"
import { useAgentChatRunningReview } from "./useAgentChatRunningReview"
import { useAgentTurnPreparation } from "./useAgentTurnPreparation.ts"
import { dispatchCodevalancheStudioWorkspaceFilesChanged } from "@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent"

export function useAgentChatSessionState(
  input: AgentChatContainerProps,
  revealComposerForAnnotationChips: () => void,
) {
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
  const requestSettledRunRefresh = useAgentChatSettledRunRefresh(() => coalescedRouterRefreshRef.current?.refresh())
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
  useAgentTurnPreparation(input.selectedWorkspace.id, input.conversationId, chatInputRef)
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
  } = useAgentChatSendLedgers<ReturnType<typeof useAgentChatFollowUpQueueActions>["queueFollowUpPrompt"]>(modelAuthorityEpoch)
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
    projectContext: input.projectContext, admissionCancelLatchRef,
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

  return {
    textDirection, coordinatorSurface, router, requestSettledRunRefresh, requestProjectsActionRefresh,
    conversationWithAttention, observeCoordinatorWorkerRun, coordinatorWorkerKey, dispatch,
    activeConversationKey, setModelAuthoritySettingsRevision, modelAuthoritySettingsRevisionRef,
    modelAuthorityIdentity, modelAuthorityEpoch, selectedChatModelReasoning, setSelectedChatModelReasoning,
    setChatModelAccountMemory, chatModelAccountSelections, chatModelHarnessSelections,
    setChatModelHarnessMemory, workspaceRevisionNotice, setWorkspaceRevisionNotice, aiReviewState,
    aiReviewDecisions, aiReviewComments, chatLifecycleAction, setChatLifecycleAction, chatModelNotices,
    runningReviewHasAcceptedWrite, handleOpenRunningReviewChanges, handleUndoChangedFiles,
    setStudioFeedbackToast, runningReviewCompare, latestExplicitChatModelSelectionRef, chatModelPickerRef,
    chatInputRef, annotationChips, forgetAnnotationChips, annotatedTurnInFlightRef, isSubmittingRef,
    queueHandOverChainRef, steerReceipts, harnessTelemetryByConversationRef, pendingSteerAttemptRef,
    setComposerSteerAttemptsByConversation, dismissedBackgroundWorkKey, setDismissedBackgroundWorkKey,
    submissionPresentation, setSubmissionPresentation, workspaceRevisionWorkspaceIdRef,
    workspaceRevisionRef, latestObservedWorkspaceRevisionRef, queueClaimLedgerRef, admissionCancelLatchRef,
    failedSendRetryMarkersRef, unconfirmedFollowUpsRef, materializingDraftsRef, committedFollowUpDoorsRef,
    activeStudioRunRegistry, adoptActiveRunContext, getActiveRunContext, isAgentRunContextCurrent,
    isAgentRunContextRendered, abortAgentRunIfContextStale, throwIfAgentRunContextStale,
    activeConversationKeyRef, activeModelAuthorityIdentityRef, activeModelAuthorityEpochRef,
    getConversationChatState, dispatchChatActionForConversation, readQueuedPrompts, replaceQueuedPrompts,
    isActiveConversationChatStateCurrent, chat,
  }
}
