import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { restoreAgentChatAdmittedRetry, settleAgentChatDesktopFailedDraft } from "./agentChatFailedDraftSettlement.ts"
import type { AgentChatSendAdmissionReceipt } from "./agentChatRunReceipts.ts"
import { buildAgentChatRefusedStartSend, isAgentChatQueueClaimActiveRefusal, queueAgentChatRefusedStart } from "./agentChatLostFollowUps.ts"
import { readGithubTaskContext } from "../../../../lib/codevalanche/workspace/git/githubTaskInput.ts"
import { visualProofChangesForProjection } from "../../../../lib/codevalanche/workspace/workspaceVisualProofPolicy.ts"
import { requestCompletedVisualProof } from "../codevalancheVisualProofClient.ts"
import { localizeCodevalancheRunStatusBody } from "../../../../lib/localization/codevalancheRunStatusCopy.ts"
import { getCodevalancheLocalizationSnapshot } from "../../../../lib/localization/codevalancheLocalizationRuntime.ts"
import type { CodevalancheAgentEvent } from "../../../../lib/agent/codevalancheAgentWireTypes.ts"
import type { CodevalancheProjectsActionChange } from "../../../../lib/projects/codevalancheProjectsActionChanges.ts"
import { recordDesktopAccountEvent } from "../../../../lib/codevalanche/session/codevalancheDesktopAccountAnalytics.ts"
import { recordCodevalancheError } from "../../../../lib/codevalanche/errorReports/codevalancheErrorReports.ts"
import { classifyCodevalancheRunFailure, codevalancheErrorReportAiKindFor } from "../../../../lib/codevalanche/errorReports/codevalancheErrorReportCatalog.ts"
import type { CodevalancheGoalRecord } from "../../../../lib/agent/codevalancheAgentRuntimeContracts.ts"
import type { CodevalancheAgentStudioProjection } from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"
import { readCodevalancheAgentRunStatusOutcome, type CodevalancheAgentRunStatusOutcome } from "../../../../lib/agent/codevalancheAgentRunStatusTable.ts"
import type { CodevalancheSubscriptionQuotaCheckpointProjection } from "../../../../lib/ai/subscriptionQuota.ts"
import { isCodevalancheContinueLocalFailure } from "../codevalancheStudioContinueLocalOfferModel.ts"
import { readStudioComposerReferenceSpellings } from "../codevalancheStudioComposerReferenceModel.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import {
  CODEVALANCHE_STUDIO_COMPOSER_REFERENCE_DELIVERY_REFUSAL,
  harnessDeclaresNativeComposerReferenceDelivery,
} from "../codevalancheStudioComposerReferenceDelivery.ts"
import { buildAgentChatDesktopProtocolRunSelection, type AgentChatDesktopProtocolRunSelection } from "./agentChatDesktopProtocolRunSelection.ts"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import { createAgentChatDesktopRunTranscript } from "./agentChatDesktopRunTranscript.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import type { StudioAction, StudioChatRunLocalEntry, StudioChatPromptDraft, StudioChatState } from "../../_state/studioReducer.ts"
import {
  buildAgentChatDesktopProtocolEntryIds,
  buildAgentChatDesktopProtocolFailureCleanupIds,
  buildAgentChatDesktopProtocolFailureDecision,
  buildAgentChatDesktopProtocolInitialEntries,
  buildAgentChatDesktopProtocolSuccessDecision,
  chooseAgentChatDesktopProtocolAnswerBody,
} from "./agentChatDesktopProtocolLifecycle.ts"
import { formatStudioActiveRunConflictMessage } from "./agentChatCommandAndRunHelpers.ts"
import { applyAgentChatDesktopServerRunHeartbeatClock } from "./agentChatDesktopRunHeartbeatClock.ts"
import { followAgentChatDesktopRunToTerminal, isAgentChatDesktopRunLiveStatus } from "./agentChatDesktopRunFollow.ts"
import {
  planAgentChatDesktopRunAdoption,
  planAgentChatDesktopRunReattachment,
  readAgentChatDesktopRunServerAnswerBody,
} from "./agentChatDesktopRunReattachment.ts"
import type { CodevalancheAgentRunStreamHeartbeat } from "../../../../lib/agent/codevalancheAgentRunStreamHeartbeat.ts"
import { restoreCodevalancheAgentStudioRun, type CodevalancheAgentStudioSendResult } from "../../../../lib/agent/codevalancheAgentStudioClient.ts"
import { continueAgentChatPersistenceInBackground } from "./agentChatEntryPersistence.ts"
import {
  abortAgentChatLifecycleIfModelAuthorityStale,
  bindAgentChatModelAuthorityLifecycleController,
  type AgentChatModelAuthorityLifecycleFence,
} from "./agentChatModelAuthorityLifecycle.ts"
// Lot E — E4 (Q103): the turn a person stopped stays as they saw it.
// Lot fidelity F-C: an ended turn stays as it was read until the server's copy is on screen (Settled).
import { buildAgentChatFailedTurnAssistantEntryId, bindAgentChatLifecycleAssistantRun, keepAgentChatDesktopFailedTurn, keepAgentChatDesktopSettledTurn, keepAgentChatDesktopStoppedTurn, readAgentChatDraftDisplayBody } from "./agentChatRunLifecycleEntries.ts"
import { matchesPersistedAssistantBody } from "./agentChatPersistedAssistantBodyDigest.ts"
import {
  readCodevalancheDesktopRateLimitNoticeForSession,
  type CodevalancheDesktopRateLimitNotice,
} from "./codevalancheDesktopRateLimitNotice.ts"
import {
  buildCodevalancheDesktopRateLimitConversationEntry,
  buildCodevalancheDesktopRateLimitConversationEntryId,
  buildCodevalancheDesktopRateLimitConversationNotice,
} from "./codevalancheDesktopRateLimitConversationNotice.ts"
import type {
  StudioActiveRunKind,
  StudioActiveRunRegistry,
  StudioAgentRunContext,
} from "./useStudioRunController.ts"
import type { WorkspacePromptQueueRunBinding } from "../../../../lib/codevalanche/workspace/workspacePromptQueueRunBinding.ts"
import { announceAlternateModelQuotaPause, announceAlternateModelUsageFailure } from "./agentChatAlternateModelContinuation.ts"
import { isCodevalancheVoiceHandsFreeConversation, withVoicePlaybackPlace } from "../../../../lib/codevalanche/voice/codevalancheVoiceHandsFreeConversations.ts"

type AgentChatDesktopProtocolRunResult = {
  runId?: string | null
  projection: CodevalancheAgentStudioProjection
  ok: boolean
  error?: string | null
  /** n10-NATIV T6: a start refused as busy names the run holding the conversation. */
  holdingRunId?: string
  retryAdmittedSend?: { runId: string }
  finalText?: string
  restoreSend?: CodevalancheAgentStudioSendResult["restoreSend"]
  sendStream?: true
  assistantBodySha256?: string
  runHistoryItem?: CodevalancheAgentStudioSendResult["runHistoryItem"]
  quotaCheckpoint?: CodevalancheSubscriptionQuotaCheckpointProjection | null
  /** Lot G — G1 (TR-03): the connection to the run was lost; nothing is known about the run. */
  transportLost?: boolean
}

export type AgentChatDesktopProtocolRunStartInput = AgentChatDesktopProtocolRunSelection & {
  workspaceRoot: string
  workspaceId?: string | null
  admissionKey: string
  incidentId: string
  prompt: string
  displayPrompt?: string | null
  /** A hands-free turn: the harness also receives the hidden voice instruction. */
  voiceTurn?: boolean
  promptCreatedAt?: string | null
  promptWorkspaceRevision?: string | null
  conversationId: string
  goal?: import("../../../../lib/agent/codevalancheAgentWireTypes.ts").CodevalancheAgentRunStartedPayload["goal"] | null
  reasoningEffort: StudioChatPromptDraft["reasoningEffort"]
  mode: StudioChatPromptDraft["mode"]
  queuePayloadVersion?: 2
  nativePermission?: StudioChatPromptDraft["nativePermission"]
  nativeParameter?: StudioChatPromptDraft["nativeParameter"]
  executionContext?: StudioChatPromptDraft["executionContext"]
  attachmentBatchId?: string | null
  attachmentIds?: string[] | null
  fetchImpl: typeof fetch
  signal: AbortSignal
  onEvent: (event: CodevalancheAgentEvent, skipApprovalWaitingLabel?: true) => void
  /** Liveness frames from the run stream; carry the run's server-derived age. */
  onHeartbeat?: (heartbeat: CodevalancheAgentRunStreamHeartbeat) => void
  /** Highest event seq the stream delivered, kept as the reattachment cursor. */
  onEventCursor?: (seq: number) => void
  onRunStarted?: (runId: string) => void | Promise<void>
  onProjection?: (projection: CodevalancheAgentStudioProjection) => void
  onProjectsAction?: (change: CodevalancheProjectsActionChange) => void
  onContextOccupancy?: (occupancy: CodevalancheAgentStudioProjection["contextOccupancy"]) => void
  queueClaim?: WorkspacePromptQueueRunBinding | null
  /** A Stop pressed before the engine named the run is waiting to be delivered (from `startGuards`). */
  hasPendingAuthorizedStop?: () => boolean
}

/**
 * P03 S6: the checks around the start request, as data. The lifecycle runs them
 * and then calls `startExternalRun` (the Studio client) itself.
 */
export type AgentChatDesktopProtocolRunStartGuards = {
  /** Checked right before the start request; false aborts the start (AbortError), nothing is sent. */
  canStart: () => boolean
  /** The start request is leaving (not for a hands-free voice turn): the attempt keeps its Stop from here on. */
  onDispatched: (signal: AbortSignal) => void
  /** Whether a Stop pressed before admission waits to be delivered to this attempt. */
  hasPendingAuthorizedStop: () => boolean
}

export type AgentChatDesktopProtocolRunContext = StudioAgentRunContext

export type RunAgentChatDesktopProtocolLifecycleInput = AgentChatModelAuthorityLifecycleFence & {
  draft: StudioChatRunPromptDraft
  runContext: AgentChatDesktopProtocolRunContext
  workspaceRoot: string | null
  workspaceName: string
  activeGoal?: CodevalancheGoalRecord | null
  queueClaim?: WorkspacePromptQueueRunBinding | null
  startExternalRun: (input: AgentChatDesktopProtocolRunStartInput) => Promise<AgentChatDesktopProtocolRunResult>
  startGuards?: AgentChatDesktopProtocolRunStartGuards
  isCodexOrClaudeModel: (modelId: string) => boolean
  writeDesktopAgentRunId: (workspaceId: string, conversationId: string, workspaceRoot: string, runId: string) => void
  /**
   * Invoked exactly when this run's assistant outcome COMMITS successfully
   * (assistant text or an external diff awaiting decision). The container
   * settles `lastSubmittedRunBindingRef` here and ONLY here: a run that
   * fails or aborts must not move the last-successful binding, or the retry
   * would assume native continuity that the failed run never established
   * and skip the handoff transcript (owner verdict 2026-08-18).
   */
  notifyRunCompleted: (input: {
    workspaceId: string
    conversationId: string
    providerTaskId: string
    workspaceName: string
  }) => Promise<void>
  notifyRunFailed: (input: {
    workspaceId: string
    conversationId: string
    providerTaskId: string
    workspaceName: string
  }) => Promise<void>
  notifyRunNeedsInput?: (input: { conversationId: string; workspaceName: string; runId: string; requestId: string }) => void
  activeRunKind: StudioActiveRunKind
  activeStudioRunRegistry: StudioActiveRunRegistry
  getConversationChatState: (conversationKey: string) => StudioChatState
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
  clearSubmittedComposerDraft: (
    draft: StudioChatRunPromptDraft,
    runContext: AgentChatDesktopProtocolRunContext,
    phase?: "before-admission" | "admitted",
  ) => void
  setError: (message: string | null) => void
  setStudioFeedbackToast: (toast: { kind: "success" | "error"; message: string }) => void
  /**
   * TEST SEAM ONLY. Reads the freshest known subscription rate-limit signal
   * for the model just used and returns a conversation notice if the status
   * just transitioned into "approaching" or "reached" a limit. When omitted —
   * which is what production does — the lifecycle uses the real session
   * reader, which reads the same usage store the settings usage panel reads.
   * Production must NOT pass this: an injected-only hook is a wire that can
   * be cut without any test going red.
   */
  readCodevalancheDesktopRateLimitNotice?: (modelId: string) => Promise<CodevalancheDesktopRateLimitNotice | null>
  /** Null clears the conversation's live projection (a new run is starting). */
  setDesktopAgentProjection: (projection: CodevalancheAgentStudioProjection | null) => void
  setLiveContextOccupancy?: (occupancy: CodevalancheAgentStudioProjection["contextOccupancy"]) => void
  refreshDesktopAgentRunHistory: () => void
  publishDesktopAgentRunHistoryItem?: (item: NonNullable<CodevalancheAgentStudioSendResult["runHistoryItem"]>) => void
  onConversationRunStateChange?: (conversationId: string, state: "running" | "completed" | "idle") => void
  abortAgentRunIfContextStale: (runContext: AgentChatDesktopProtocolRunContext, controller: AbortController) => boolean
  throwIfAgentRunContextStale: (runContext: AgentChatDesktopProtocolRunContext, controller: AbortController) => void
  isAgentRunContextCurrent: (runContext: AgentChatDesktopProtocolRunContext) => boolean
  isAbortError: (error: unknown) => boolean
  handleStreamEvent: (
    conversationKey: string,
    assistantEntryId: string,
    event: CodevalancheAgentEvent,
    skipApprovalWaitingLabel?: true,
  ) => { text: string; done: boolean } | null
  checkpointLocalChatEntries: (entries: StudioChatRunLocalEntry[], options?: { persist?: true }) => void // persist: to the server now (#86)
  clearCheckpointLocalChatEntries: (entryIds: string[]) => void
  clearSubmittedLocalChatAttachments: (
    draft: StudioChatRunPromptDraft,
    runContext: AgentChatDesktopProtocolRunContext,
  ) => void
  removeTransientLocalChatEntries: (conversationKey: string, entryIds: string[]) => void
  restoreSubmittedDraftToComposer: (
    draft: StudioChatRunPromptDraft,
    runContext: AgentChatDesktopProtocolRunContext,
    retryAdmittedRunId?: string,
  ) => void
  ensureConversationRoute?: () => void
  persistLocalChatEntriesAndReplaceRegeneratedTurn: (
    draft: StudioChatRunPromptDraft,
    runContext: AgentChatDesktopProtocolRunContext,
    entries: StudioChatRunLocalEntry[],
  ) => Promise<boolean>
  /**
   * The run's one route refresh at its end (lane L2-A, round 6). `answerOnScreen`
   * says the transcript already shows this run's answer from its own events,
   * so the refresh only reconciles the rest of the page and need not land in
   * the same frame as the answer.
   */
  routerRefresh: (options: { answerOnScreen?: boolean } | undefined, admittedRunId: string | null) => void
  /** A persisted Projects activity changed while this run is still live; independent of terminal refresh. */
  onProjectsActionChanged?: () => void
  /**
   * Receives every projection read while following a run whose stream ended
   * before the run did (approvals, questions and the final state arrive here).
   * Optional: a caller without a projection slot still gets the refresh.
   */
  onProjectionRestored?: (projection: CodevalancheAgentStudioProjection) => void
  /**
   * `startHandedToQueue`: the start was refused because the conversation was busy and the words
   * were handed to its queue. Nothing ran and nothing failed, so the queue is not paused.
   */
  reportRunOutcome: (runContext: AgentChatDesktopProtocolRunContext, completed: boolean, options?: AgentChatSendAdmissionReceipt) => void | Promise<unknown>
  onServerRunStarted?: (input: { runContext: AgentChatDesktopProtocolRunContext; runId: string }) => Promise<void> | void
  onStopRetryAdmittedSend?: (input: { runContext: AgentChatDesktopProtocolRunContext; runId: string }) => Promise<boolean>
  onGoalRunStarted?: (input: { goalId: string; runId: string }) => Promise<void> | void
  onGoalRunEvidenceRefresh?: (input: { runId?: string | null }) => Promise<void> | void
}

export async function runAgentChatDesktopProtocolLifecycle(
  input: RunAgentChatDesktopProtocolLifecycleInput,
) {
  const { runContext } = input
  const draft = isCodevalancheAgentDefaultRunChoice(input.draft.modelChoice) ? structuredClone(input.draft) : input.draft
  const activeRunCandidate = {
    conversationKey: runContext.conversationKey,
    kind: input.activeRunKind,
  }
  if (input.activeStudioRunRegistry.hasBlocking(activeRunCandidate)) {
    input.setError(formatStudioActiveRunConflictMessage(input.activeRunKind))
    return
  }
  if (!input.workspaceRoot) {
    input.setError(studioT("studio.runFlow.openWorkspaceFirst"))
    return
  }
  // Native CLI inputs support attachments and declared skills, but not
  // Codevalanche-authored prompt reference expansion. Refuse before clearing the
  // draft instead of silently decorating the user's bytes.
  //
  // The composer now asks the SAME question before Send is even live (audit
  // #14: the draft used to be accepted and then handed back). This stays as the
  // fail-closed half — the queue and any future entrance reach this route too —
  // and both read one sentence from one place.
  if (
    readStudioComposerReferenceSpellings(draft).length > 0
    && !harnessDeclaresNativeComposerReferenceDelivery(draft.modelChoice?.harnessId ?? null)
  ) {
    input.setError(CODEVALANCHE_STUDIO_COMPOSER_REFERENCE_DELIVERY_REFUSAL)
    return
  }
  const controller = new AbortController()
  let runRegistered = false
  const lifecycleFence = {
    ...input,
    isRunOwned: () => runRegistered,
  }
  const detachAuthorityAbort = bindAgentChatModelAuthorityLifecycleController(lifecycleFence, controller)
  if (abortAgentChatLifecycleIfModelAuthorityStale(lifecycleFence, controller)) {
    detachAuthorityAbort()
    return
  }
  if (!input.activeStudioRunRegistry.register(runContext, {
    kind: input.activeRunKind,
    controller,
  })) {
    detachAuthorityAbort()
    input.setError(formatStudioActiveRunConflictMessage(input.activeRunKind))
    return
  }
  runRegistered = true
  input.onConversationRunStateChange?.(runContext.conversationId, "running")
  input.dispatchChatActionForConversation(runContext.conversationKey, { type: "chat/setPendingPrompt", prompt: draft })
  // Hide the submitted words while Send is pending. The composer owner keeps
  // its existing draft and admission key until native admission is confirmed.
  input.clearSubmittedComposerDraft(draft, runContext, "before-admission")
  input.dispatchChatActionForConversation(runContext.conversationKey, { type: "chat/resetRunningProgress" })
  input.dispatchChatActionForConversation(runContext.conversationKey, {
    type: "chat/setRunningProgress",
    elapsedMs: 0,
    label: "Starting desktop agent...",
  })
  input.dispatchChatActionForConversation(runContext.conversationKey, {
    type: "chat/setRunning",
    isRunning: true,
    startedAtMs: Date.now(),
  })
  input.setError(null)
  // The live timeline under the transcript is driven by this conversation's
  // CURRENT projection. Until the new run publishes its first one, that was
  // still the previous turn's -- with its externalDiff, so the previous turn's
  // "Proposed changes" card sat under the new prompt (D3, 0.2.7040). The run
  // that is starting has nothing to show yet, and says so.
  input.setDesktopAgentProjection(null)
  let completed = false
  let runOutcomeKnown = true
  let pausedForUserQuestion = false
  let startHandedToQueue = false
  const entryIds = buildAgentChatDesktopProtocolEntryIds(draft.id)
  const streamedStartedAt = new Date().toISOString()
  const transcript = createAgentChatDesktopRunTranscript(input, draft, entryIds.assistantEntryId)
  const { extraLocalEntryIds } = transcript
  // Item 2: where steered messages cut the streamed answer, read off the entry
  // BEFORE a stop or a failure removes it, so the turn it is rebuilt as keeps them.
  const readStreamedSteerSegments = () => {
    // Display bookkeeping only: a state without entries yields no cut, never a throw.
    const live = input.getConversationChatState(runContext.conversationKey)?.localEntries
      ?.find((entry) => entry.id === entryIds.assistantEntryId)
    return live && live.body === transcript.streamedBody ? live.steerSegments : undefined
  }
  let startedServerRunId: string | null = null
  let externalRunStartRequested = false
  const initialEntries = buildAgentChatDesktopProtocolInitialEntries({
    draft,
    entryIds,
    assistantCreatedAt: streamedStartedAt,
  })
  const recordStartedServerRun = async (runId: string) => {
    if (abortAgentChatLifecycleIfModelAuthorityStale(lifecycleFence, controller)) return
    const safeRunId = runId.trim()
    if (!safeRunId || startedServerRunId === safeRunId) return
    startedServerRunId = safeRunId
    input.clearSubmittedComposerDraft(draft, runContext, "admitted")
    // Bind the visible prompt to the native transcript as soon as the
    // admission receipt gives it a run id.
    const boundUserEntries = initialEntries
      .filter((entry) => entry.role === "user")
      .map((entry) => ({ ...entry, runId: safeRunId }))
    if (boundUserEntries.length > 0) {
      input.dispatchChatActionForConversation(runContext.conversationKey, {
        type: "chat/addLocalEntries",
        entries: boundUserEntries,
      })
    }
    bindAgentChatLifecycleAssistantRun(initialEntries, input.getConversationChatState(runContext.conversationKey)?.localEntries, safeRunId, entries => input.dispatchChatActionForConversation(runContext.conversationKey, { type: "chat/addLocalEntries", entries }))
    input.activeStudioRunRegistry.setServerRunId(runContext.conversationKey, safeRunId)
    await input.onServerRunStarted?.({ runContext, runId: safeRunId })
    input.writeDesktopAgentRunId(
      runContext.workspaceId,
      runContext.conversationId,
      input.workspaceRoot!,
      safeRunId,
    )
    // Store the run ID before navigation so the next route can restore its approval.
    // The stream provides the initial projection without a separate journal read.
    input.ensureConversationRoute?.()
    if (input.activeGoal?.id) {
      void input.onGoalRunStarted?.({ goalId: input.activeGoal.id, runId: safeRunId })
    }
  }
  input.dispatchChatActionForConversation(runContext.conversationKey, {
    type: "chat/addLocalEntries",
    entries: initialEntries,
  })
  try {
    const displayPrompt = readAgentChatDraftDisplayBody(draft)
    if (abortAgentChatLifecycleIfModelAuthorityStale(lifecycleFence, controller)) return
    externalRunStartRequested = true
    const voiceTurn = !input.queueClaim && isCodevalancheVoiceHandsFreeConversation({
      workspaceId: runContext.workspaceId, conversationIds: [runContext.conversationId, draft.conversationId], conversationKeys: [(runContext as { presentationConversationKey?: string | null }).presentationConversationKey],
    })
    const startGuards = input.startGuards
    if (startGuards && !startGuards.canStart()) {
      throw new DOMException("Model authority changed before external agent start.", "AbortError")
    }
    if (startGuards && !voiceTurn) startGuards.onDispatched(controller.signal)
    const result = await input.startExternalRun({
      ...(startGuards ? { hasPendingAuthorizedStop: startGuards.hasPendingAuthorizedStop } : {}),
      workspaceRoot: input.workspaceRoot,
      workspaceId: runContext.workspaceId,
      admissionKey: draft.id,
      incidentId: draft.id,
      // A claimed row binds its accepted model-facing body independently of
      // the transcript label; substituting the display text breaks that claim.
      prompt: input.queueClaim || readGithubTaskContext(draft.body) ? draft.body
        : voiceTurn ? withVoicePlaybackPlace(displayPrompt, draft.playbackPlace) : displayPrompt,
      displayPrompt,
      // A queued row is bound to the words it was accepted with: a hands-free
      // one took the voice instruction into its body when it was queued
      // (`agentChatQueueAuthorityHook.ts`), so only a turn sent straight to the
      // harness gets it here.
      ...(voiceTurn ? { voiceTurn: true } : {}),
      promptCreatedAt: draft.createdAt,
      // The drained draft is the projection of the durable row, so its
      // recorded workspace revision is the one the binding holds the run to.
      promptWorkspaceRevision: input.queueClaim ? draft.workspaceRevision || null : null,
      conversationId: runContext.conversationId,
      ...(input.activeGoal?.id
        ? {
          goal: {
            id: input.activeGoal.id,
            objective: input.activeGoal.objective,
            conversationId: runContext.conversationId,
            statusAtStart: "active" as const,
            evidencePolicyVersion: 1 as const,
          },
        }
        : {}),
      ...buildAgentChatDesktopProtocolRunSelection(draft, Boolean(input.queueClaim)),
      // A hands-free turn thinks as hard as the person chose, like any other
      // (owner, 11 Nov 2026: the agent is never held back because it is heard).
      reasoningEffort: draft.reasoningEffort,
      mode: draft.mode,
      ...(draft.queuePayloadVersion === 2 ? { queuePayloadVersion: 2 as const, nativePermission: draft.nativePermission ?? null } :
        draft.nativePermission ? { nativePermission: draft.nativePermission } : {}),
      ...(draft.nativeParameter ? { nativeParameter: draft.nativeParameter } : {}),
      ...(draft.executionContext ? { executionContext: draft.executionContext } : {}),
      attachmentBatchId: draft.attachmentBatchId || null,
      attachmentIds: draft.attachments
        .filter((attachment) => attachment.status === "ready" && attachment.id)
        .map((attachment) => attachment.id!),
      fetchImpl: codevalancheRouteFetch,
      signal: controller.signal,
      onRunStarted: recordStartedServerRun,
      onProjection: (projection) => {
        if (runRegistered && !controller.signal.aborted && projection.runId === startedServerRunId
          && input.activeStudioRunRegistry.isActive(runContext.conversationKey, controller)) input.setDesktopAgentProjection(projection)
      },
      onContextOccupancy: (occupancy) => input.setLiveContextOccupancy?.(occupancy),
      onProjectsAction: (change) => {
        if (!runRegistered || controller.signal.aborted || change.runId !== startedServerRunId
          || !input.isAgentRunContextCurrent(runContext)
          || !input.activeStudioRunRegistry.isActive(runContext.conversationKey, controller)
          || abortAgentChatLifecycleIfModelAuthorityStale(lifecycleFence, controller)) return
        input.onProjectsActionChanged?.()
      },
      queueClaim: input.queueClaim,
      onEvent: (event, skipApprovalWaitingLabel) => {
        if (abortAgentChatLifecycleIfModelAuthorityStale(lifecycleFence, controller)) return
        if (input.abortAgentRunIfContextStale(runContext, controller)) return
        transcript.append(event, skipApprovalWaitingLabel)
      },
      onEventCursor: transcript.advanceCursor,
      onHeartbeat: (heartbeat) => {
        // Even a silent run is live. At most every 10 s, the engine sends its
        // run age, which survives reattachment (D12).
        if (abortAgentChatLifecycleIfModelAuthorityStale(lifecycleFence, controller)) return
        if (!input.isAgentRunContextCurrent(runContext)) return
        applyAgentChatDesktopServerRunHeartbeatClock(input, runContext, heartbeat)
      },
    })
    if (abortAgentChatLifecycleIfModelAuthorityStale(lifecycleFence, controller)) return
    input.throwIfAgentRunContextStale(runContext, controller)
    if (result.retryAdmittedSend && !startedServerRunId && !input.queueClaim) {
      runOutcomeKnown = false
      await restoreAgentChatAdmittedRetry(input, draft, runContext, entryIds, result.retryAdmittedSend.runId)
      return
    }
    if (result.runId) {
      await recordStartedServerRun(result.runId)
    }
    let projection = result.projection
    let runOutcome: CodevalancheAgentRunStatusOutcome | null = projection.nativeTerminalOutcome
      ?? (projection.nativeRunStatus === "failed" ? "failed" : null)
    let runError = result.error ?? (runOutcome === "failed" ? projection.summary : undefined)
    let quotaCheckpoint = isCodevalancheAgentDefaultRunChoice(draft.modelChoice) ? null : result.quotaCheckpoint || null
    input.throwIfAgentRunContextStale(runContext, controller)
    // Lot G — G1 (TR-03 🔴): a lost connection carries no status of the run's
    // own to show; the run's last projection stays until the follow reads it.
    if (!result.transportLost) input.setDesktopAgentProjection(projection)
    if (result.runHistoryItem && input.publishDesktopAgentRunHistoryItem) input.publishDesktopAgentRunHistoryItem(result.runHistoryItem)
    else if (!result.transportLost) void input.refreshDesktopAgentRunHistory()
    const refreshGoalEvidence = (runId: string | null) => {
      if (!result.sendStream || input.activeGoal) void input.onGoalRunEvidenceRefresh?.({ runId })
    }
    const reattachment = quotaCheckpoint || projection.nativeTerminalOutcome ? null : planAgentChatDesktopRunReattachment({
      runId: result.runId || projection.runId || startedServerRunId,
      status: projection.status,
      cursorSeq: transcript.cursorSeq,
    })
    if (reattachment?.kind === "follow") {
      // Keep the run's controller and id after EOF so background updates and Stop retain their owner.
      const canPublishFollow = () => !abortAgentChatLifecycleIfModelAuthorityStale(lifecycleFence, controller)
        && !controller.signal.aborted && runRegistered && input.isAgentRunContextCurrent(runContext)
      let lastFollowedStatus: string | null = null
      const presentFollow = (restored: CodevalancheAgentStudioProjection, source: "stream" | "restore") => {
        if (!canPublishFollow()) return
        // The stream result was already published above. Only a fresh read
        // counts as evidence that the followed run is still live.
        if (source === "restore") {
          lastFollowedStatus = restored.nativeRunStatus ?? restored.status
          input.setDesktopAgentProjection(restored)
        }
        transcript.showPreview(restored)
        input.onProjectionRestored?.(restored)
        if (restored.status === "waiting_user_input" && restored.pendingUserQuestion) {
          transcript.publishQuestion(reattachment.runId, restored.pendingUserQuestion)
        }
      }
      if (!result.transportLost) presentFollow(projection, "stream")
      let terminalProjection: CodevalancheAgentStudioProjection | null = null
      const onReattachedEvents = (events: readonly CodevalancheAgentEvent[]) =>
        transcript.replay(reattachment.runId, events, canPublishFollow)
      const outcome = await followAgentChatDesktopRunToTerminal({
        runId: reattachment.runId,
        signal: controller.signal,
        nativeTextSend: result.sendStream && !voiceTurn && !input.queueClaim,
        restore: (runId) => result.restoreSend?.(onReattachedEvents)
          ?? restoreCodevalancheAgentStudioRun({ runId, signal: controller.signal, onEvents: onReattachedEvents }),
        isCurrent: () => runRegistered && input.isAgentRunContextCurrent(runContext),
        onProjection: (restored) => presentFollow(restored, "restore"),
        onTerminal: (restored) => { terminalProjection = restored },
      })
      if (!canPublishFollow()) {
        runOutcomeKnown = false
        return
      }
      if (outcome !== "terminal" || !terminalProjection) {
        runOutcomeKnown = false
        // The follow's budget (about an hour) ends, the run does not: while the
        // last projection it read is still live, the watched-run poll (no time
        // limit) takes the conversation over once this lifecycle lets go, so
        // there is nothing to say. Only a follow that read nothing is unconfirmed.
        if (outcome === "gone" || (outcome === "exhausted" && !isAgentChatDesktopRunLiveStatus(lastFollowedStatus))) input.setError(studioT("studio.runFlow.outcomeUnconfirmed"))
        return
      }
      projection = terminalProjection as CodevalancheAgentStudioProjection
      runOutcome = projection.nativeTerminalOutcome ?? readCodevalancheAgentRunStatusOutcome(projection.status)
      runError = projection.summary
      if (runOutcome === "failed") {
        // Opt-in error report (no-op unless "Help improve the app" is on): the code only, never the reason's words.
        recordCodevalancheError({ code: classifyCodevalancheRunFailure(projection.failedReason ?? runError, true), screen: "conversation", step: "receive_answer",
          ai: codevalancheErrorReportAiKindFor(projection.runProviderDriverId ?? draft.modelId) })
        void input.notifyRunFailed({ workspaceId: runContext.workspaceId, conversationId: runContext.conversationId, providerTaskId: reattachment.runId, workspaceName: input.workspaceName })
      }
      const serverAnswerBody = readAgentChatDesktopRunServerAnswerBody(projection)
      const adoption = planAgentChatDesktopRunAdoption({ status: projection.status, entryIds, extraLocalEntryIds, serverAnswerBody })
      const droppedIds = [...new Set([...adoption.dropLocalEntryIds, ...extraLocalEntryIds])]
      if (runOutcome === "succeeded" && serverAnswerBody) {
        // Lot fidelity F-C: the answered turn stays as it was read -- never less -- until the server's copy is on screen.
        keepAgentChatDesktopSettledTurn(input, {
          runContext, draft, entryIds, runId: reattachment.runId, dropIds: droppedIds, streamedAssistantBody: transcript.streamedBody,
          shownBody: chooseAgentChatDesktopProtocolAnswerBody({ streamedBody: transcript.shownBody, finalMessage: serverAnswerBody }),
          assistantCreatedAt: streamedStartedAt, status: "done",
        })
      } else if (extraLocalEntryIds.length > 0) {
        // Stop/failure below reads the answer's steer cuts before rebuilding
        // that pair. Retire answered question cards here, retaining the pair
        // until its terminal branch has captured what the person read.
        input.clearCheckpointLocalChatEntries(extraLocalEntryIds)
        input.removeTransientLocalChatEntries(runContext.conversationKey, extraLocalEntryIds)
      }
      if (adoption.shouldRefresh) input.routerRefresh(undefined, startedServerRunId)
      if (runOutcome === "succeeded" && serverAnswerBody) {
        completed = true
        input.clearSubmittedLocalChatAttachments(draft, runContext)
        void input.notifyRunCompleted({ workspaceId: runContext.workspaceId, conversationId: runContext.conversationId, providerTaskId: reattachment.runId, workspaceName: input.workspaceName })
        refreshGoalEvidence(reattachment.runId)
        void requestCompletedVisualProof({ workspaceId: runContext.workspaceId, conversationId: runContext.conversationId,
          runId: reattachment.runId, changedPaths: visualProofChangesForProjection(projection),
        })
        return
      }
    }
    const runOk = runOutcome ? runOutcome === "succeeded" : reattachment?.kind !== "follow" && result.ok
    const wasStopped = runOutcome === "stopped" || (!runOutcome && projection.status === "cancelled")
    if (!runOutcome && projection.status === "waiting_user_input" && projection.pendingUserQuestion && result.runId) {
      pausedForUserQuestion = true
      transcript.publishQuestion(result.runId, projection.pendingUserQuestion,
        () => input.clearSubmittedLocalChatAttachments(draft, runContext))
      input.setError(null)
      input.dispatchChatActionForConversation(runContext.conversationKey, {
        type: "chat/setRunning",
        isRunning: false,
      })
      input.onConversationRunStateChange?.(runContext.conversationId, "idle")
    } else if (runOutcome === "interrupted" || (!runOutcome && projection.status === "interrupted") || (wasStopped && projection.recovery?.handoffRunId)) {
      // Lot G — G1 (TR-12 🟡): the run was interrupted and waits for the
      // person's Continue, Verify, Repeat or Stop -- its row is drawn from this
      // projection -- or its Continue already went to a new run. Neither is a
      // Stop or a failure: the server wrote the turn as it ended ("interrupted",
      // or "continued in a new run"), and that turn replaces the view's copy.
      // Lot fidelity F-C: ...once it is on screen; until then the turn stays as it was read.
      keepAgentChatDesktopSettledTurn(input, {
        runContext, draft, entryIds, runId: result.runId || projection.runId || startedServerRunId,
        dropIds: [...buildAgentChatDesktopProtocolFailureCleanupIds(entryIds), ...extraLocalEntryIds],
        streamedAssistantBody: transcript.streamedBody, shownBody: transcript.shownBody, assistantCreatedAt: streamedStartedAt,
      })
      input.clearSubmittedLocalChatAttachments(draft, runContext)
      input.clearSubmittedComposerDraft(draft, runContext)
      input.setError(null)
      input.routerRefresh(undefined, startedServerRunId)
    } else if (wasStopped) {
      const streamedSteerSegments = readStreamedSteerSegments()
      input.clearCheckpointLocalChatEntries(buildAgentChatDesktopProtocolFailureCleanupIds(entryIds))
      input.removeTransientLocalChatEntries(
        runContext.conversationKey,
        buildAgentChatDesktopProtocolFailureCleanupIds(entryIds),
      )
      // Lot E — E4 (Q103): the stream ended on the run's own stop; the turn stays.
      keepAgentChatDesktopStoppedTurn(input, {
        runContext, draft, entryIds, streamedAssistantBody: transcript.shownBody,
        streamedSteerSegments, assistantCreatedAt: streamedStartedAt,
        runId: result.runId || projection.runId || startedServerRunId,
      })
      input.clearSubmittedLocalChatAttachments(draft, runContext)
      input.clearSubmittedComposerDraft(draft, runContext)
      input.setError(null)
      const cancellation = buildAgentChatDesktopProtocolFailureDecision({
        error: new DOMException("Stopped before completion.", "AbortError"),
        isAbortError: true,
      })
      if (cancellation.kind === "abort") {
        input.setStudioFeedbackToast(cancellation.toast)
      }
    } else if (quotaCheckpoint) {
      // An agent-default run (no concrete model) has no model to continue from or switch away from.
      if (draft.modelId !== undefined) announceAlternateModelQuotaPause({ draft, runContext, activeGoal: input.activeGoal, runId: result.runId || projection.runId || startedServerRunId, checkpoint: quotaCheckpoint })
      const message = buildCodevalancheDesktopRateLimitConversationNotice({
        providerId: quotaCheckpoint.provider, modelId: draft.modelId ?? null, kind: "reached", status: "rejected",
        resetAtIso: quotaCheckpoint.resetAt, resetsAtUnixSeconds: null, rateLimitType: quotaCheckpoint.rateLimitType,
        observedAtMs: Date.now(), nowMs: Date.now(),
      })?.body ?? studioT("studio.conversationAdvisory.resetUnknown")
      const displayMessage = localizeCodevalancheRunStatusBody(message, getCodevalancheLocalizationSnapshot().translator)
      const runId = result.runId || projection.runId || startedServerRunId
      const failedModelId = draft.modelId
      const localRetry = failedModelId !== undefined && quotaCheckpoint.status === "paused_quota"
        && isCodevalancheContinueLocalFailure({ failedModelId, failedReason: "subscription_quota_exhausted" })
      if (localRetry) {
        const streamedSteerSegments = readStreamedSteerSegments()
        input.clearCheckpointLocalChatEntries(buildAgentChatDesktopProtocolFailureCleanupIds(entryIds))
        input.removeTransientLocalChatEntries(runContext.conversationKey, buildAgentChatDesktopProtocolFailureCleanupIds(entryIds))
        keepAgentChatDesktopFailedTurn(input, {
          runContext, draft, entryIds, streamedAssistantBody: transcript.streamedBody, streamedSteerSegments,
          assistantCreatedAt: streamedStartedAt, runId,
        })
        input.restoreSubmittedDraftToComposer(draft, runContext)
        buildAgentChatDesktopProtocolFailureDecision({
          error: displayMessage, isAbortError: false, failedReason: "subscription_quota_exhausted",
          continueLocal: { ...runContext, failedModelId, runId: runId || draft.id },
        })
      }
      input.setError(displayMessage)
      input.setStudioFeedbackToast({ kind: "error", message: displayMessage })
      // The run stopped. A toast and a global error string both vanish, and
      // neither lives in the transcript, so a user returning to this
      // conversation would find it silently ended. Say so where it stopped.
      if (draft.modelId !== undefined) appendDesktopAgentRateLimitConversationNotice(input, runContext, {
        entryId: buildCodevalancheDesktopRateLimitConversationEntryId({ draftId: draft.id, kind: "reached" }),
        modelId: draft.modelId,
        providerId: quotaCheckpoint.provider,
        kind: "reached",
        status: "rejected",
        resetAtIso: quotaCheckpoint.resetAt,
        resetsAtUnixSeconds: null,
        rateLimitType: quotaCheckpoint.rateLimitType,
        // The live pause row owns the resume promise. A transcript survives cancellation.
      })
      if (!localRetry) input.clearSubmittedLocalChatAttachments(draft, runContext)
      const keptEntries = !localRetry ? initialEntries.filter((entry) => entry.role === "assistant")
        : input.getConversationChatState(runContext.conversationKey).localEntries.filter((entry) =>
          runId && entry.id === buildAgentChatFailedTurnAssistantEntryId(runId))
      continueAgentChatPersistenceInBackground({
        persist: () => input.persistLocalChatEntriesAndReplaceRegeneratedTurn(draft, runContext, keptEntries),
        onToast: (toast) => {
          if (input.isModelAuthorityCurrent()) input.setStudioFeedbackToast(toast)
        },
      })
    } else if (!runOk && !startedServerRunId && !result.runId && isAgentChatQueueClaimActiveRefusal(runError)
      && input.isAgentRunContextCurrent(runContext)
      && queueAgentChatRefusedStart(runContext.conversationKey, buildAgentChatRefusedStartSend(draft, result.holdingRunId))) {
      // n10-NATIV T6: the route ANSWERS a busy conversation (409, `queue_claim_active`); it does not
      // throw. RETIRED HERE: that answer took the failed-turn branch below, so the 14 Nov rule (the
      // message joins the conversation's queue) never ran on the real path -- the person read "your
      // message was not sent" with the words back in the box. Now it is handed on as in the catch
      // below, naming the run that holds the conversation so that, with Steer, it goes into that run.
      input.clearCheckpointLocalChatEntries(buildAgentChatDesktopProtocolFailureCleanupIds(entryIds))
      input.removeTransientLocalChatEntries(runContext.conversationKey, buildAgentChatDesktopProtocolFailureCleanupIds(entryIds))
      // Sol 24 Nov 2026 (P14-P16): the words now wait in the durable queue, so they leave the
      // composer's stored draft (RETIRED HERE: after a restart they came back as an unsent draft
      // beside the queued row, ready to be sent twice) and the run's end below does not pause the
      // queue (RETIRED HERE: the pause for a direct send the server never admitted held them grey,
      // "Paused", behind the Coordinator's own turn -- nothing would ever run them).
      startHandedToQueue = true
      input.clearSubmittedComposerDraft(draft, runContext)
      input.setError(null)
      // SOL-24n 0016 (t14-corelat round 5): no run started, so the busy answer is no run state.
      // RETIRED HERE: it stayed published as a failed run and the status line read the raw
      // code ("Run failed: codevalanche_desktop_conversation_queue_claim_active") beside
      // "Follow-up queued".
      input.setDesktopAgentProjection(null)
    } else if (!runOk) {
      if (draft.modelId !== undefined) announceAlternateModelUsageFailure({ draft, runContext, activeGoal: input.activeGoal, runId: result.runId || projection.runId || startedServerRunId, status: projection.status, failedReason: projection.failedReason })
      const streamedSteerSegments = readStreamedSteerSegments()
      input.clearCheckpointLocalChatEntries(buildAgentChatDesktopProtocolFailureCleanupIds(entryIds))
      input.removeTransientLocalChatEntries(runContext.conversationKey, buildAgentChatDesktopProtocolFailureCleanupIds(entryIds))
      keepAgentChatDesktopFailedTurn(input, {
        runContext, draft, entryIds, streamedAssistantBody: transcript.shownBody,
        streamedSteerSegments, assistantCreatedAt: streamedStartedAt, runId: result.runId || projection.runId || startedServerRunId,
      })
      settleAgentChatDesktopFailedDraft(input, draft, runContext, result.runId || projection.runId || startedServerRunId)
      const failure = buildAgentChatDesktopProtocolFailureDecision({
        error: runError, promptRestored: projection.nativeTerminalOutcome !== "failed" && projection.nativeRunStatus !== "failed",
        isAbortError: false,
        // #140: the run's own failure code, so the notice reads its plain sentence, not "Run failed."
        failedReason: projection.failedReason, failedDetail: projection.failedDetail, ...(draft.modelId !== undefined ? { continueLocal: { ...runContext, failedModelId: draft.modelId, runId: result.runId || projection.runId || startedServerRunId || draft.id, message: projection.summary } } : {}), // W7-CONT-LOCAL
      })
      input.setError(failure.kind === "failure" ? failure.errorMessage : studioT("studio.runFlow.harnessStoppedEarly"))
    } else {
      if (draft.modelId !== undefined) void notifyDesktopAgentApproachingRateLimit(
        input,
        draft.modelId,
        runContext,
        draft.id,
      )
      const success = buildAgentChatDesktopProtocolSuccessDecision({
        draft,
        entryIds,
        answeredAt: new Date().toISOString(),
        projection,
        runId: result.runId,
        streamedAssistantBody: transcript.streamedBody,
        finalText: result.finalText,
        isCodexOrClaudeModel: draft.modelId !== undefined && input.isCodexOrClaudeModel(draft.modelId),
      })
      const body = success.kind === "assistant-message" ? success.assistantBody
        : success.kind === "external-diff" ? success.assistantMessage : null
      const transcriptSettled = !draft.replaceRunId && draft.attachments.length === 0 && !readStreamedSteerSegments()?.length
        && await matchesPersistedAssistantBody(body, result.assistantBodySha256)
      if (abortAgentChatLifecycleIfModelAuthorityStale(lifecycleFence, controller)) return
      input.throwIfAgentRunContextStale(runContext, controller)
      if (transcriptSettled) input.clearCheckpointLocalChatEntries(initialEntries.map(entry => entry.id))
      if (success.kind === "external-diff") {
        input.clearSubmittedLocalChatAttachments(draft, runContext)
        if (success.entries) {
          input.dispatchChatActionForConversation(runContext.conversationKey, {
            type: "chat/addLocalEntries",
            entries: success.entries,
          })
          if (!transcriptSettled) continueAgentChatPersistenceInBackground({
            persist: () => input.persistLocalChatEntriesAndReplaceRegeneratedTurn(draft, runContext, success.entries!),
            onPersisted: () => {
              if (input.isModelAuthorityCurrent()) input.routerRefresh({ answerOnScreen: true }, startedServerRunId)
            },
            onToast: (toast) => {
              if (input.isModelAuthorityCurrent()) input.setStudioFeedbackToast(toast)
            },
          })
        } else if (input.isModelAuthorityCurrent()) {
          input.routerRefresh(undefined, startedServerRunId) // Lot fidelity F-C (B2): no text of its own, none invented: the server's copy is read.
        }
        completed = true
        void recordDesktopAccountEvent('first_success')
        void input.notifyRunCompleted({
          workspaceId: runContext.workspaceId,
          conversationId: runContext.conversationId,
          providerTaskId: result.runId || projection.runId || startedServerRunId || draft.id,
          workspaceName: input.workspaceName,
        })
        refreshGoalEvidence(result.runId || projection.runId || null)
      } else if (success.kind === "assistant-message") {
        input.dispatchChatActionForConversation(runContext.conversationKey, {
          type: "chat/addLocalEntries",
          entries: success.entries,
        })
        if (!transcriptSettled) continueAgentChatPersistenceInBackground({
          persist: () => input.persistLocalChatEntriesAndReplaceRegeneratedTurn(draft, runContext, success.entries),
          onPersisted: () => {
            if (input.isModelAuthorityCurrent()) input.routerRefresh({ answerOnScreen: true }, startedServerRunId)
          },
          onToast: (toast) => {
            if (input.isModelAuthorityCurrent()) input.setStudioFeedbackToast(toast)
          },
        })
        input.clearSubmittedLocalChatAttachments(draft, runContext)
        completed = true
        void recordDesktopAccountEvent('first_success')
        void input.notifyRunCompleted({
          workspaceId: runContext.workspaceId,
          conversationId: runContext.conversationId,
          providerTaskId: result.runId || projection.runId || startedServerRunId || draft.id,
          workspaceName: input.workspaceName,
        })
        refreshGoalEvidence(result.runId || projection.runId || null)
      } else {
        // `no-chat-entry`: the stream ended carrying no assistant text.
        //
        // That is NOT the same as "the run produced nothing". The server
        // persists the turn from the run state, which includes model output
        // the stream never delivered -- measured on the installed build,
        // 2026-09-04: run_307 wrote a real assistant message to
        // conversation-messages.json while this branch did nothing, so the
        // transcript showed a prompt with no answer until an unrelated
        // navigation happened to refetch it. From the user's chair the run
        // had died; the answer had been sitting on disk for two minutes.
        //
        // So: ask the server. A refresh is cheap and it is the only way the
        // client can find out what it did not see.
        if (input.isModelAuthorityCurrent()) input.routerRefresh(undefined, startedServerRunId)
        input.clearSubmittedLocalChatAttachments(draft, runContext)
        completed = true
        refreshGoalEvidence(result.runId || projection.runId || null)
      }
    }
    if (completed && input.isAgentRunContextCurrent(runContext)) {
      void requestCompletedVisualProof({ workspaceId: runContext.workspaceId, conversationId: runContext.conversationId,
        runId: result.runId || projection.runId || startedServerRunId || draft.id,
        changedPaths: visualProofChangesForProjection(projection),
      })
    }
  } catch (error) {
    if (abortAgentChatLifecycleIfModelAuthorityStale(lifecycleFence, controller)) return
    const failure = buildAgentChatDesktopProtocolFailureDecision({
      error,
      isAbortError: input.isAbortError(error),
      abortReason: controller.signal.aborted ? controller.signal.reason : undefined,
    })
    // Detachment leaves a dispatched turn with the server for the next view to reattach.
    if (failure.kind === "detached" && externalRunStartRequested) {
      runOutcomeKnown = false
      return
    }
    // Maintainer, 14 Nov 2026: the start was refused because a queued message still
    // runs in this conversation (another view or the background queue started
    // it). RETIRED HERE: the red "your message was not sent" with the words put
    // back in the box. The message joins the queue behind that one, as any
    // message sent while the conversation works; the box stays empty.
    // n10-S5.7: with its files too -- exactly the draft's own, carried by the send.
    if (!completed && failure.kind === "failure" && !startedServerRunId
      && isAgentChatQueueClaimActiveRefusal(error) && input.isAgentRunContextCurrent(runContext)
      && queueAgentChatRefusedStart(runContext.conversationKey, buildAgentChatRefusedStartSend(draft))) {
      input.clearCheckpointLocalChatEntries(buildAgentChatDesktopProtocolFailureCleanupIds(entryIds))
      input.removeTransientLocalChatEntries(runContext.conversationKey, buildAgentChatDesktopProtocolFailureCleanupIds(entryIds))
      input.setError(null)
      return
    }
    const streamedSteerSegments = completed ? undefined : readStreamedSteerSegments()
    if (!completed) {
      input.clearCheckpointLocalChatEntries(buildAgentChatDesktopProtocolFailureCleanupIds(entryIds))
      input.removeTransientLocalChatEntries(runContext.conversationKey, buildAgentChatDesktopProtocolFailureCleanupIds(entryIds))
    }
    // Lot E — E4 (Q103): the person's Stop of an admitted run keeps the turn they saw.
    if (!completed && failure.kind === "abort") {
      keepAgentChatDesktopStoppedTurn(input, {
        runContext, draft, entryIds, streamedAssistantBody: transcript.streamedBody, streamedSteerSegments, assistantCreatedAt: streamedStartedAt, runId: startedServerRunId,
      })
    }
    if (!completed && failure.kind === "failure") {
      keepAgentChatDesktopFailedTurn(input, {
        runContext, draft, entryIds, streamedAssistantBody: transcript.streamedBody, streamedSteerSegments, assistantCreatedAt: streamedStartedAt, runId: startedServerRunId,
      })
    }
    if (!input.isAgentRunContextCurrent(runContext)) return
    if (failure.kind === "detached") {
      // Nothing reached the server: the words go back to the composer, silently.
      input.restoreSubmittedDraftToComposer(draft, runContext)
      input.setError(null)
    } else if (failure.kind === "abort") {
      input.clearSubmittedLocalChatAttachments(draft, runContext)
      input.clearSubmittedComposerDraft(draft, runContext)
      input.setError(null)
      input.setStudioFeedbackToast(failure.toast)
    } else {
      settleAgentChatDesktopFailedDraft(input, draft, runContext, startedServerRunId)
      input.setError(failure.errorMessage)
      // Opt-in error report (no-op unless "Help improve the app" is on): the code only.
      recordCodevalancheError({ code: classifyCodevalancheRunFailure(typeof failure.errorMessage === "string" ? failure.errorMessage : null, Boolean(startedServerRunId)),
        screen: "conversation", step: startedServerRunId ? "receive_answer" : "start_agent", ai: codevalancheErrorReportAiKindFor(draft.modelId) })
      void input.notifyRunFailed({
        workspaceId: runContext.workspaceId,
        conversationId: runContext.conversationId,
        providerTaskId: startedServerRunId || draft.id,
        workspaceName: input.workspaceName,
      })
    }
  } finally {
    let shouldSettle = false
    try {
      const authorityStale = abortAgentChatLifecycleIfModelAuthorityStale(lifecycleFence, controller)
      shouldSettle = runOutcomeKnown && (!authorityStale || !externalRunStartRequested)
      if (shouldSettle) {
        input.dispatchChatActionForConversation(runContext.conversationKey, { type: "chat/setPendingPrompt", prompt: null })
        input.dispatchChatActionForConversation(runContext.conversationKey, { type: "chat/resetRunningProgress" })
      }
    } finally {
      detachAuthorityAbort()
      input.activeStudioRunRegistry.unregister(runContext, controller)
      runRegistered = false
    }
    // Lot G — G3 (TR-07): a new conversation's route is entered once its run id
    // is stored (`recordStartedServerRun`), no longer the moment the run is
    // launched. A turn that never got a run id still ends there: the words
    // were put back in THAT conversation's box. The route callback itself does
    // nothing once the person is somewhere else.
    if (!startedServerRunId && input.isModelAuthorityCurrent()) input.ensureConversationRoute?.()
    // Release this run before a completed outcome can admit its queued successor.
    const outcome = startedServerRunId ? { admittedRunId: startedServerRunId } : startHandedToQueue ? { startHandedToQueue } : undefined
    if (shouldSettle && !pausedForUserQuestion) await input.reportRunOutcome(runContext, completed, outcome)
  }
}


/**
 * Appends a rate-limit notice to the transcript of the conversation the run
 * belongs to. Best-effort and self-contained: a notice that cannot name its
 * provider is not written at all, and nothing here may affect run outcome.
 *
 * TOTAL BY CONSTRUCTION — the whole body is inside a catch that swallows.
 *
 * This is not defensive decoration. The "reached" caller runs inside the
 * lifecycle's own try block, on the branch that has just decided the run
 * stopped on a subscription quota and will resume. Anything thrown here does
 * not merely lose the notice: it unwinds into the generic failure handler,
 * which reports "Desktop agent protocol failed", pushes the prompt back into
 * the composer and skips the quota branch's own persistence. A user whose
 * limit was reached would be told something false about why their run
 * stopped, by the very code whose job is to tell them the truth about it.
 *
 * The reachable throws are all reads of provider-shaped JSON that no compiler
 * has checked (a non-string window name, a non-string reset instant) plus the
 * two host calls below, which touch React state and localStorage. Usage must
 * never block a run, and telling the user about usage must not either.
 */
function appendDesktopAgentRateLimitConversationNotice(
  input: RunAgentChatDesktopProtocolLifecycleInput,
  runContext: StudioAgentRunContext,
  notice: {
    entryId: string
    modelId: string
    providerId: string | null
    kind: "reached" | "approaching"
    status: "allowed" | "allowed_warning" | "rejected" | null
    resetAtIso: string | null
    resetsAtUnixSeconds: number | null
    rateLimitType: string | null
    observedAtMs?: number | null
    nowMs?: number
    resumesAutomatically?: boolean
  },
): void {
  try {
    const nowMs = notice.nowMs ?? Date.now()
    const built = buildCodevalancheDesktopRateLimitConversationNotice({
      providerId: notice.providerId,
      modelId: notice.modelId,
      kind: notice.kind,
      status: notice.status,
      resetAtIso: notice.resetAtIso,
      resetsAtUnixSeconds: notice.resetsAtUnixSeconds,
      rateLimitType: notice.rateLimitType,
      observedAtMs: notice.observedAtMs ?? nowMs,
      nowMs,
      resumesAutomatically: notice.resumesAutomatically === true,
    })
    if (!built) return
    const entries = [buildCodevalancheDesktopRateLimitConversationEntry({
      notice: built,
      entryId: notice.entryId,
      modelId: notice.modelId,
      createdAt: new Date(nowMs).toISOString(),
    })]
    input.dispatchChatActionForConversation(runContext.conversationKey, {
      type: "chat/addLocalEntries",
      entries,
    })
    // Checkpointed as well as dispatched. A reducer-only entry lives until the
    // next reload, which is precisely the window in which a user walks away
    // from a stopped run and comes back - the case this notice exists for. The
    // reducer and the store both dedupe by entry id, so the stable id means a
    // repeat cannot stack duplicates. #86: and sent to the server NOW, label and all, not at the next reload.
    input.checkpointLocalChatEntries(entries, { persist: true })
  } catch {
    // Deliberately swallowed. See the contract above: a failure to ANNOUNCE a
    // limit must never be upgraded into a failure OF the run that hit it.
  }
}

/**
 * Best-effort, conversation-facing notice for a subscription rate limit that
 * just started (or continued) being approached or reached. This is separate
 * from the hard-rejection quotaCheckpoint path above: a rejection always
 * throws before a run can reach this success branch, so in practice this
 * only ever surfaces the non-blocking "approaching" case — the run already
 * completed successfully. Never affects run outcome; a read failure is
 * silently a no-op.
 *
 * The reader defaults to the real session reader rather than being handed in
 * by the chat container. That is deliberate: the injected-only version could
 * be disconnected from the app entirely without a single test noticing,
 * because every covering test supplied its own stub. With the default here,
 * a test that injects nothing exercises the real reader end to end.
 */
async function notifyDesktopAgentApproachingRateLimit(
  input: RunAgentChatDesktopProtocolLifecycleInput,
  modelId: string,
  runContext: StudioAgentRunContext,
  draftId: string,
): Promise<void> {
  const readRateLimitNotice = input.readCodevalancheDesktopRateLimitNotice
    ?? readCodevalancheDesktopRateLimitNoticeForSession
  try {
    const notice = await readRateLimitNotice(modelId)
    if (!notice) return
    if (!input.isModelAuthorityCurrent()) return
    input.setStudioFeedbackToast({ kind: "error", message: notice.message })
    // A toast is gone by the time the user looks up. The same edge-triggered
    // signal also belongs in the transcript, so "you are close to the limit"
    // is still there when they come back and start the next turn.
    const signal = notice.signal
    if (!signal) return
    appendDesktopAgentRateLimitConversationNotice(input, runContext, {
      entryId: buildCodevalancheDesktopRateLimitConversationEntryId({ draftId, kind: "approaching" }),
      modelId,
      providerId: signal.providerId,
      kind: signal.status === "rejected" ? "reached" : "approaching",
      status: signal.status,
      resetAtIso: null,
      resetsAtUnixSeconds: signal.resetsAtUnixSeconds,
      rateLimitType: signal.rateLimitType,
      observedAtMs: signal.observedAtMs,
    })
  } catch {
    // Best-effort UX signal; must never affect the run it rides along with.
  }
}
