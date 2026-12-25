import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import type { CodevalancheGoalRecord } from "@/lib/agent/codevalancheAgentRuntimeContracts.ts"
import { startCodevalancheAgentStudioExternalRun } from "@/lib/agent/codevalancheAgentStudioClient"
import { isCodevalancheDesktopClaudeCliModelId } from "@/lib/desktop/codevalancheDesktopModelPickerUiBridge"
import { resolveCodevalancheDesktopStudioWorkspaceRoot } from "@/lib/desktop/codevalancheDesktopStudioWorkspace"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { emitCodevalancheDesktopUserQuestionNotification } from "./codevalancheDesktopUserQuestionNotification"
import { isCodevalancheDesktopCodexModelId } from "./codevalancheDesktopHarnessPresentation"
import { watchCodevalancheRunningWorkRun } from "../useCodevalancheRunningWork"
import { openAgentChatRunStreamSeat } from "./agentChatRunStreamSeat.ts"
import { writeStoredDesktopAgentRunId } from "./codevalancheDesktopAgentRunStorage"
import { appendStoredStudioChatLocalEntries, persistStudioChatLocalEntries, removeStoredStudioChatLocalEntriesByIds } from "./studioChatLocalEntriesStorage"
import { claimStudioChatLocalEntriesAuthority } from "./agentChatLocalEntriesOwner"
import type { AgentChatContainerProps } from "./AgentChatContainer"
import type { RunAgentChatDesktopProtocolLifecycleInput } from "./agentChatDesktopProtocolRunLifecycle"
import type { AgentChatRunPresentationScope } from "./agentChatRunPresentationScope"
import type { AgentChatRunSettlementOptions } from "./agentChatRunReceipts.ts"
import type { StudioConversationChatAuthorityTicket } from "./useStudioConversationChatStates"
import type { StudioActiveRunKind, StudioAgentRunContext, StudioRunAuthorityFence } from "./useStudioRunController"
import type { StudioFeedbackToastState } from "./useAgentChatRunningReview"
import type { createAgentChatAdmissionCancelLatch } from "./agentChatStopRunActions"
import { resolveAlternateModelContinuationGoal } from "./agentChatAlternateModelContinuation"

type Lifecycle = RunAgentChatDesktopProtocolLifecycleInput

type Ports = Pick<Lifecycle,
  | "activeStudioRunRegistry" | "getConversationChatState" | "dispatchChatActionForConversation"
  | "refreshDesktopAgentRunHistory" | "publishDesktopAgentRunHistoryItem" | "abortAgentRunIfContextStale" | "throwIfAgentRunContextStale"
  | "isAgentRunContextCurrent" | "isAbortError" | "clearSubmittedLocalChatAttachments"
  | "removeTransientLocalChatEntries" | "restoreSubmittedDraftToComposer" | "handleStreamEvent"
> & {
  input: Pick<AgentChatContainerProps, "selectedWorkspace" | "onConversationRunStateChange">
  getActiveRunContext: () => StudioAgentRunContext
  createRunPresentationScope: (runContext: StudioAgentRunContext) => AgentChatRunPresentationScope<StudioFeedbackToastState>
  captureComposerDraftHydrationState: () => { isContentCurrent: () => boolean }
  clearDesktopAgentProjectionForNewRun: (conversationId: string) => void
  isRunModelAuthorityCurrent: StudioRunAuthorityFence["isRunModelAuthorityCurrent"]
  beginModelAuthorityContinuation: StudioRunAuthorityFence["beginModelAuthorityContinuation"]
  resolveRunnableActiveGoalForRun: (goal?: CodevalancheGoalRecord | null) => CodevalancheGoalRecord | null
  notifyCodevalancheDesktopRunCompleted: Lifecycle["notifyRunCompleted"]
  notifyCodevalancheDesktopRunFailed: Lifecycle["notifyRunFailed"]
  setDesktopAgentProjectionForConversation: (conversationKey: string, projection: Parameters<Lifecycle["setDesktopAgentProjection"]>[0]) => void
  setLiveContextOccupancyForConversation: (conversationKey: string, occupancy: Parameters<NonNullable<Lifecycle["setLiveContextOccupancy"]>>[0]) => void
  clearSubmittedComposerDraft: ReturnType<typeof import("./agentChatSubmittedDraftLifecycleOwner").createAgentChatSubmittedDraftLifecycleHandlers>["clearSubmittedComposerDraft"]
  latestModelAuthorityIdentityRef: { current: string }
  modelAuthorityIdentity: string
  persistLocalChatEntriesAndReplaceRegeneratedTurn: (draft: StudioChatRunPromptDraft, context: StudioAgentRunContext, entries: Parameters<Lifecycle["persistLocalChatEntriesAndReplaceRegeneratedTurn"]>[2], ticket: StudioConversationChatAuthorityTicket) => Promise<boolean>
  requestSettledRunRefresh: (runId: string | null, options?: { answerOnScreen?: boolean }) => void
  requestProjectsActionRefresh?: () => void
  reportRunOutcome: (context: StudioAgentRunContext, completed: boolean, settledAs?: "failed" | "cancelled", options?: AgentChatRunSettlementOptions) => void | Promise<unknown>
  markQueuedClaimStarted: (context: StudioAgentRunContext, runId: string, kind: "desktop_agent") => Promise<unknown>
  admissionCancelLatchRef: { current: ReturnType<typeof createAgentChatAdmissionCancelLatch> }
  postGoalActionForConversation: (conversationId: string, action: { action: "attach_run"; goalId: string; runId: string }) => Promise<unknown>
  refreshActiveGoalEvidence: (input: { conversationId: string; runId?: string | null; modelAuthorityTicket: StudioConversationChatAuthorityTicket }) => Promise<void>
}

export function createAgentChatDesktopProtocolDraftActions(ports: Ports) {
  const {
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
    persistLocalChatEntriesAndReplaceRegeneratedTurn, requestSettledRunRefresh, reportRunOutcome,
    markQueuedClaimStarted, admissionCancelLatchRef, postGoalActionForConversation, refreshActiveGoalEvidence,
  } = ports
  async function runCodevalancheDesktopAgentProtocolDraft(
    draft: StudioChatRunPromptDraft,
    runContext = getActiveRunContext(),
    options: {
      isPermissionPolicyCurrent?: () => boolean
      activeRunKind?: StudioActiveRunKind
      activeGoalOverride?: CodevalancheGoalRecord | null
      ensureSubmittedConversationRoute?: () => void
      modelAuthorityTicket: StudioConversationChatAuthorityTicket
      originatesFromQueueDrain?: boolean
      initialStartAttempt?: symbol
    },
  ) {
    // Browser annotations enter here without the composer's attempt token.
    // They need the same admission lifetime so Stop cannot leak to a later run.
    const startAttempt = options.initialStartAttempt ?? Symbol("desktop-protocol-admission")
    if (!options.initialStartAttempt) {
      admissionCancelLatchRef.current.clear(runContext.conversationKey)
      admissionCancelLatchRef.current.markAttempt(runContext.conversationKey, startAttempt)
    }
    const clearInitialStartAttempt = () => {
      admissionCancelLatchRef.current.clearAttempt(startAttempt)
      admissionCancelLatchRef.current.clear(runContext.conversationKey)
    }
    if (options.isPermissionPolicyCurrent && !options.isPermissionPolicyCurrent()) {
      clearInitialStartAttempt()
      return
    }
    const presentation = createRunPresentationScope(runContext)
    const composerOwnership = captureComposerDraftHydrationState()
    const isRunAuthorityCurrent = () => isRunModelAuthorityCurrent(options.modelAuthorityTicket, runContext)
    const canStartRun = () => isRunAuthorityCurrent() && (options.isPermissionPolicyCurrent?.() ?? true)
    const authorityContinuation = beginModelAuthorityContinuation(options.modelAuthorityTicket, isRunAuthorityCurrent)
    if (!authorityContinuation) {
      clearInitialStartAttempt()
      return
    }
    let canDeliverStop = () => canStartRun() && !authorityContinuation.controller.signal.aborted
    // P03 S6: the start guards travel as data; the lifecycle checks them and then calls the Studio client itself.
    const markExternalRunDispatched = (signal: AbortSignal) => {
      // A dispatched attempt keeps its Stop across model changes within the same identity.
      canDeliverStop = () => !signal.aborted
        && latestModelAuthorityIdentityRef.current === options.modelAuthorityTicket.modelAuthorityIdentity
    }
    const hasPendingAuthorizedStop = () => canDeliverStop()
      && admissionCancelLatchRef.current.hasPendingStop(startAttempt)
    try {
      // Audit TR-15: the send was already reported accepted, so a lifecycle that
      // cannot load (a chunk that failed to fetch) says so and gives the words
      // back, instead of an unhandled rejection and a Send that did nothing.
      let lifecycleModule: typeof import("./agentChatDesktopProtocolRunLifecycle")
      try {
        lifecycleModule = await import("./agentChatDesktopProtocolRunLifecycle")
      } catch {
        if (isRunAuthorityCurrent()) {
          presentation.setError(studioT("studio.start.couldNotStartTask"))
          if (!options.originatesFromQueueDrain) restoreSubmittedDraftToComposer(draft, runContext)
        }
        return
      }
      const { runAgentChatDesktopProtocolLifecycle } = lifecycleModule
      if (!isRunAuthorityCurrent() || (options.isPermissionPolicyCurrent && !options.isPermissionPolicyCurrent())) return
      const workspaceRoot = resolveCodevalancheDesktopStudioWorkspaceRoot({
        id: input.selectedWorkspace.id,
        rootDir: input.selectedWorkspace.rootDir,
      })
      clearDesktopAgentProjectionForNewRun(runContext.conversationId)
      await runAgentChatDesktopProtocolLifecycle({
      authoritySignal: authorityContinuation.controller.signal,
      isModelAuthorityCurrent: isRunAuthorityCurrent,
      draft,
      runContext,
      // Lot E — E1 (decision 1, B9): a new turn is a direct turn. A queue claim this
      // window still holds belongs to a queued run the server started and settles;
      // sent with a new turn, it made the run-start route refuse it (409).
      queueClaim: null,
      workspaceRoot,
      workspaceName: input.selectedWorkspace.name,
      activeGoal: resolveAlternateModelContinuationGoal(draft, options.activeGoalOverride, resolveRunnableActiveGoalForRun),
      startExternalRun: startCodevalancheAgentStudioExternalRun,
      openRunStreamSeat: seat => openAgentChatRunStreamSeat({ ...seat, watchRun: watchCodevalancheRunningWorkRun }),
      startGuards: { canStart: canStartRun, onDispatched: markExternalRunDispatched, hasPendingAuthorizedStop },
      isCodexOrClaudeModel: (modelId) =>
        isCodevalancheDesktopCodexModelId(modelId) || isCodevalancheDesktopClaudeCliModelId(modelId),
      writeDesktopAgentRunId: (workspaceId, conversationId, workspaceRoot, runId) =>
        writeStoredDesktopAgentRunId(
          workspaceId,
          conversationId,
          workspaceRoot,
          runId,
          options.modelAuthorityTicket.modelAuthorityIdentity,
        ),
      notifyRunCompleted: notifyCodevalancheDesktopRunCompleted,
      notifyRunFailed: notifyCodevalancheDesktopRunFailed,
      notifyRunNeedsInput: emitCodevalancheDesktopUserQuestionNotification,
      activeRunKind: options.activeRunKind || "exclusive",
      activeStudioRunRegistry,
      getConversationChatState,
      dispatchChatActionForConversation,
      clearSubmittedComposerDraft: (submitted, context, phase) => clearSubmittedComposerDraft(submitted, context, {
        phase,
        isContentCurrent: composerOwnership.isContentCurrent,
        originatesFromQueueDrain: options.originatesFromQueueDrain,
      }),
      setError: presentation.setError,
      setStudioFeedbackToast: presentation.setToast,
      setDesktopAgentProjection: (projection) =>
        setDesktopAgentProjectionForConversation(runContext.conversationKey, projection),
      setLiveContextOccupancy: (occupancy) =>
        setLiveContextOccupancyForConversation(runContext.conversationKey, occupancy),
      refreshDesktopAgentRunHistory,
      publishDesktopAgentRunHistoryItem,
      onConversationRunStateChange: input.onConversationRunStateChange,
      abortAgentRunIfContextStale,
      throwIfAgentRunContextStale,
      isAgentRunContextCurrent,
      isAbortError,
      handleStreamEvent: handleCodevalancheDesktopProtocolStreamEvent,
      checkpointLocalChatEntries: (entries, options) => {
        if (latestModelAuthorityIdentityRef.current !== modelAuthorityIdentity) return
        if (!claimStudioChatLocalEntriesAuthority(
          modelAuthorityIdentity,
          runContext.workspaceId,
          runContext.conversationId,
        )) return
        // #86: an entry the server must hold now goes through the outbox to it (kept there until accepted).
        if (options?.persist) void persistStudioChatLocalEntries(runContext.workspaceId, runContext.conversationId, entries).catch(() => false)
        else appendStoredStudioChatLocalEntries(runContext.workspaceId, runContext.conversationId, entries)
      },
      clearCheckpointLocalChatEntries: (entryIds) => {
        if (latestModelAuthorityIdentityRef.current !== modelAuthorityIdentity) return
        if (!claimStudioChatLocalEntriesAuthority(
          modelAuthorityIdentity,
          runContext.workspaceId,
          runContext.conversationId,
        )) return
        removeStoredStudioChatLocalEntriesByIds(runContext.workspaceId, runContext.conversationId, entryIds)
      },
      clearSubmittedLocalChatAttachments,
      removeTransientLocalChatEntries,
      restoreSubmittedDraftToComposer: (submitted, context, retryAdmittedRunId) => {
        if (retryAdmittedRunId && (options.originatesFromQueueDrain
          || latestModelAuthorityIdentityRef.current !== options.modelAuthorityTicket.modelAuthorityIdentity)) return
        return restoreSubmittedDraftToComposer(submitted, context, retryAdmittedRunId)
      },
      ensureConversationRoute: options.ensureSubmittedConversationRoute,
      persistLocalChatEntriesAndReplaceRegeneratedTurn: (nextDraft, nextRunContext, entries) =>
        persistLocalChatEntriesAndReplaceRegeneratedTurn(
          nextDraft,
          nextRunContext,
          entries,
          options.modelAuthorityTicket,
        ),
      routerRefresh: (refreshOptions, admittedRunId) => requestSettledRunRefresh(admittedRunId, refreshOptions),
      onProjectsActionChanged: ports.requestProjectsActionRefresh,
      onProjectionRestored: (projection) => setDesktopAgentProjectionForConversation(runContext.conversationKey, projection),
      reportRunOutcome: (nextRunContext, completed, outcome) =>
        reportRunOutcome(nextRunContext, completed, undefined, { ...outcome, directTurn: true, turnId: draft.id }), // Lot E — E1 (B9 part 2)
      onServerRunStarted: async ({ runContext: startedRunContext, runId }) => {
        await markQueuedClaimStarted(startedRunContext, runId, "desktop_agent")
        if (canDeliverStop()) {
          await admissionCancelLatchRef.current.consumeAttempt(startAttempt, runId, startedRunContext)
        }
      },
      onStopRetryAdmittedSend: async ({ runContext: startedRunContext, runId }) => {
        const latch = admissionCancelLatchRef.current
        if (!canDeliverStop() || !latch.hasPendingStop(startAttempt)) return false
        await latch.consumeAttempt(startAttempt, runId, startedRunContext)
        return true
      },
      onGoalRunStarted: ({ goalId, runId }) => postGoalActionForConversation(runContext.conversationId, {
        action: "attach_run",
        goalId,
        runId,
      }).then(() => undefined),
      onGoalRunEvidenceRefresh: ({ runId }) => refreshActiveGoalEvidence({
        conversationId: runContext.conversationId,
        runId,
        modelAuthorityTicket: options.modelAuthorityTicket,
      }),
      })
    } finally {
      clearInitialStartAttempt()
      authorityContinuation.finish()
    }
  }
  return { runCodevalancheDesktopAgentProtocolDraft }
}
