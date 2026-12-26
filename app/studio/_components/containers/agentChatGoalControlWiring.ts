"use client"

// Moved out of AgentChatContainer.tsx (chat split B, 3 Dec 2026): the active
// goal ref, the goal evidence refresh and the container's wiring of the four
// goal controls. Same code; values declared further down the container (the
// Stop action) are read through a reader at the moment of the call.
import { useRef } from "react"
import type { StudioChatState } from "../../_state/studioReducer.ts"
import type { coerceChatModelIntelligence } from "../../_components/CodevalancheStudioModelPicker.tsx"
import type { CodevalancheGoalRecord } from "../../../../lib/agent/codevalancheAgentRuntimeContracts.ts"
import { createEmptyCodevalancheChatKernelState } from "../../../../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { buildCodevalancheAgentStudioProjection } from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"
import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { buildCodevalancheWorkspaceRevisionToken } from "../../../../lib/codevalanche/workspace/workspaceRevision.ts"
import { isDraftWorkspaceConversationId } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import { canRequestGoalRunCancel } from "./agentChatCommandAndRunHelpers.ts"
import { buildStudioConversationHref } from "./agentChatContainerHelpers.ts"
import { createAgentChatGoalControl, type AgentChatGoalControlDeps } from "./agentChatGoalControl.ts"
import { createAgentChatGoalConversation, placeAgentChatGoalLineInComposer } from "./agentChatGoalConversation.ts"
import { buildAgentChatRunChoiceSelection } from "./agentChatNativeDefaultSelection.ts"
import type { createAgentChatWorkingRunReader } from "./agentChatRunActivity.ts"
import { buildStudioChatAttachmentBatchId } from "./studioChatAttachmentModel.ts"
import { writeStoredComposerRunDraftState } from "./studioComposerDraftStorage.ts"
import { buildStudioChatComposerRunDraft } from "./studioComposerRunDraftModel.ts"
import { buildStudioChatConversationKey } from "./studioConversationChatState.ts"
import type { useAgentChatGoalRegistry } from "./useAgentChatGoalRegistry.ts"
import type { useCodevalancheDesktopAgentRunActions } from "./useCodevalancheDesktopAgentRunActions.ts"
import type { StudioConversationChatAuthorityTicket } from "./useStudioConversationChatStates.ts"
import type { StudioActiveRunRegistry } from "./useStudioRunController.ts"

type GoalRegistry = ReturnType<typeof useAgentChatGoalRegistry>
type DesktopAgentRunActions = ReturnType<typeof useCodevalancheDesktopAgentRunActions>

export function useAgentChatActiveGoalRef<TGoal>(activeGoal: TGoal) {
  const activeGoalRef = useRef(activeGoal)
  activeGoalRef.current = activeGoal
  return activeGoalRef
}

export function createAgentChatActiveGoalEvidenceRefresh(deps: {
  input: Pick<AgentChatContainerProps, "conversationId">
  captureModelAuthorityTicket: () => StudioConversationChatAuthorityTicket
  isModelAuthorityTicketCurrent: (ticket: StudioConversationChatAuthorityTicket) => boolean
  activeGoalRef: { readonly current: CodevalancheGoalRecord | null }
  postGoalActionForConversation: GoalRegistry["postGoalActionForConversation"]
  requestSettledRunRefresh: (runId: string | null) => void
}) {
  const { input, captureModelAuthorityTicket, isModelAuthorityTicketCurrent, activeGoalRef, postGoalActionForConversation, requestSettledRunRefresh } = deps
  async function refreshActiveGoalEvidence(inputRefresh: {
    conversationId?: string
    runId?: string | null
    modelAuthorityTicket?: StudioConversationChatAuthorityTicket
  } = {}) {
    const modelAuthorityTicket = inputRefresh.modelAuthorityTicket ||
      captureModelAuthorityTicket()
    if (!isModelAuthorityTicketCurrent(modelAuthorityTicket)) return
    const conversationId = inputRefresh.conversationId || input.conversationId
    if (isDraftWorkspaceConversationId(conversationId)) return
    // Read before asking: whether this page showed an active goal here. The
    // evidence refresh only adds evidence to ACTIVE goals and the goal list
    // applies its answer itself, so "no active goal" is news only when one
    // was shown. RETIRED HERE (lane L2-A, round 6): a `router.refresh()` of
    // its own, outside the coalescer, whenever a run ended in a conversation
    // with no goal — the second navigation at every run end (probe flow 2).
    const goalShownActive = activeGoalRef.current?.conversationId === conversationId
    const result = await postGoalActionForConversation(conversationId, {
      action: "refresh_evidence",
      runId: inputRefresh.runId || undefined,
    })
    if (
      isModelAuthorityTicketCurrent(modelAuthorityTicket) &&
      result.ok &&
      goalShownActive &&
      result.activeGoal?.status !== "active"
    ) {
      requestSettledRunRefresh(inputRefresh.runId ?? null)
    }
  }
  return refreshActiveGoalEvidence
}

export function createAgentChatGoalControlWiring(deps: {
  input: Pick<AgentChatContainerProps, "selectedWorkspace" | "conversationId" | "setError" | "composerDraftStorageSubject">
  goalControlState: AgentChatGoalControlDeps["state"]
  captureGoalScope: AgentChatGoalControlDeps["captureScope"]
  isGoalScopeCurrent: AgentChatGoalControlDeps["isScopeCurrent"]
  activeGoalRef: { readonly current: ReturnType<AgentChatGoalControlDeps["readActiveGoal"]> }
  readWorkingRun: ReturnType<typeof createAgentChatWorkingRunReader>
  readWorkingRunId: () => string | null
  activeStudioRunRegistry: Pick<StudioActiveRunRegistry, "isActive" | "hasBlocking">
  activeConversationKey: string
  getConversationChatState: (conversationKey: string) => Pick<StudioChatState, "isRunningAgent">
  readDesktopAgentProjection: DesktopAgentRunActions["readDesktopAgentProjection"]
  handleCancelDesktopAgentRun: DesktopAgentRunActions["handleCancelDesktopAgentRun"]
  /** Read at the moment of the call: Stop is built further down the container. */
  readHandleStopAgentRun: () => AgentChatGoalControlDeps["stopActiveRun"]
  setGoalActionPending: AgentChatGoalControlDeps["setGoalActionPending"]
  setStudioFeedbackToast: AgentChatGoalControlDeps["setStudioFeedbackToast"]
  chatInputRef: { readonly current: HTMLTextAreaElement | null }
  postGoalActionForConversation: GoalRegistry["postGoalActionForConversation"]
  router: { push: (href: string) => void; refresh: () => void }
  chat: Pick<StudioChatState, "agentPrompt" | "selectedChatModelId">
  dispatch: (action: { type: "chat/setPrompt"; prompt: string }) => void
  patchActiveComposerDraft: (patch: { body: string }) => void
  selectedRunModelChoice: Parameters<typeof buildAgentChatRunChoiceSelection>[0] | null | undefined
  selectedChatModelIntelligence: ReturnType<typeof coerceChatModelIntelligence> | null
  workspaceRevisionRef: { readonly current: string }
}) {
  const {
    input, goalControlState, captureGoalScope, isGoalScopeCurrent, activeGoalRef, readWorkingRun, readWorkingRunId,
    activeStudioRunRegistry, activeConversationKey, getConversationChatState, readDesktopAgentProjection, handleCancelDesktopAgentRun,
    setGoalActionPending, setStudioFeedbackToast, chatInputRef, postGoalActionForConversation, router, chat, dispatch,
    patchActiveComposerDraft, selectedRunModelChoice, selectedChatModelIntelligence, workspaceRevisionRef,
  } = deps
  // The four goal controls live in agentChatGoalControl.ts (Lot 7A.1): one
  // place states the order — interrupt the run, cancel a cancellable desktop
  // run, only then move the goal — and one place raises the pending flag.
  const {
    setGoal: handleSetConversationGoal,
    pauseActiveGoal: handlePauseActiveGoal,
    resumeActiveGoal: handleResumeActiveGoal,
    stopActiveGoal: handleStopActiveGoal,
    completeActiveGoal: handleCompleteActiveGoal,
  } = createAgentChatGoalControl({
    state: goalControlState, captureScope: captureGoalScope, isScopeCurrent: isGoalScopeCurrent,
    readActiveGoal: () => activeGoalRef.current,
    readConversationId: () => input.conversationId,
    readIsRunningAgent: () => readWorkingRun().isRunning && (activeStudioRunRegistry.isActive(activeConversationKey) || getConversationChatState(activeConversationKey).isRunningAgent),
    readIsRunActive: () => readWorkingRun().isRunning,
    readDesktopRunId: readWorkingRunId,
    readCanCancelDesktopRun: () => {
      const runId = readWorkingRunId()
      if (!runId) return false
      const projection = readDesktopAgentProjection(activeConversationKey)
      // A reopened page can list a run before it has read it. Its id is enough to stop it.
      return projection?.runId !== runId || canRequestGoalRunCancel(projection.nativeRunStatus ?? projection.status)
    },
    hasBlockingExclusiveRun: () => activeStudioRunRegistry.hasBlocking({
      conversationKey: activeConversationKey,
      kind: "exclusive",
    }),
    // The Stop PROMISE, not a discarded one: the goal transition must wait for
    // the authoritative cancellation this resolves after (Lot D6, 18.1).
    stopActiveRun: (target) => deps.readHandleStopAgentRun()(target),
    cancelDesktopRun: async target => {
      const conversationKey = buildStudioChatConversationKey(target.scope.workspaceId, target.scope.conversationId)
      const shown = readDesktopAgentProjection(conversationKey)
      const isAuthorityCurrent = () => {
        if (!isGoalScopeCurrent(target.scope)) return false
        const workingRun = readWorkingRun()
        return !workingRun.isRunning || workingRun.runId === target.desktopRunId
      }
      if (!target.desktopRunId || !isAuthorityCurrent()) return { status: "not_required" }
      const unread = shown?.runId !== target.desktopRunId
      if (unread && !readWorkingRun().isRunning) return { status: "not_required" }
      const projection = shown && !unread ? shown
        : buildCodevalancheAgentStudioProjection({ state: { ...createEmptyCodevalancheChatKernelState(), runId: target.desktopRunId } })
      return handleCancelDesktopAgentRun({ projection, unread, conversationKey, isAuthorityCurrent, fetchImpl: codevalancheRouteFetch, setError: input.setError })
    },
    setGoalActionPending,
    setStudioFeedbackToast,
    setError: input.setError,
    focusComposer: (scope) => window.requestAnimationFrame(() => { if (isGoalScopeCurrent(scope)) chatInputRef.current?.focus() }),
    postGoalAction: (conversationId, action, scope) => postGoalActionForConversation(
      conversationId,
      action as Parameters<typeof postGoalActionForConversation>[1],
      scope,
    ),
    // Lane L2-C: a goal set from an empty draft first gets a conversation of
    // its own, titled from the goal, which opens once the goal is on it.
    createConversationForGoal: async (objective, idempotencyKey) => {
      const scope = captureGoalScope()
      const created = await createAgentChatGoalConversation({
        workspaceId: input.selectedWorkspace.id, objective, idempotencyKey, fetchImpl: codevalancheRouteFetch,
      })
      if (created.ok) return created.conversationId
      if (isGoalScopeCurrent(scope)) input.setError(created.error)
      return null
    },
    openConversation: (conversationId) => {
      router.push(buildStudioConversationHref(input.selectedWorkspace.id, conversationId))
      router.refresh()
    },
    // The saved goal as a visible "Goal: …" line the person sends themselves;
    // never over their own text (rules in agentChatGoalConversation.ts).
    placeGoalInComposer: (placement) => placeAgentChatGoalLineInComposer({ ...placement, port: {
      readBody: () => chatInputRef.current?.value ?? chat.agentPrompt,
      setBody: (body) => { dispatch({ type: "chat/setPrompt", prompt: body }); patchActiveComposerDraft({ body }) },
      getTextarea: () => chatInputRef.current,
      seedConversation: (conversationId, body) => writeStoredComposerRunDraftState(input.composerDraftStorageSubject, input.selectedWorkspace.id, conversationId, buildStudioChatComposerRunDraft({
        body, attachments: [], attachmentBatchId: buildStudioChatAttachmentBatchId(), ...(selectedRunModelChoice ? buildAgentChatRunChoiceSelection(selectedRunModelChoice, chat.selectedChatModelId) : { modelId: chat.selectedChatModelId ?? "" }), reasoningEffort: selectedChatModelIntelligence, mode: "chat",
        workspaceRevision: workspaceRevisionRef.current || buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace),
      })),
    } }),
  })
  return { handleSetConversationGoal, handlePauseActiveGoal, handleResumeActiveGoal, handleStopActiveGoal, handleCompleteActiveGoal }
}
