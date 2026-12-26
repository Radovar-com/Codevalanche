import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
// Lot E — E1 (R2 steps S1a, S1b): the queue claim a run of this window holds and its settlement, moved out of AgentChatContainer.tsx.
/**
 * THE QUEUE CLAIM A RUN OF THIS WINDOW HOLDS, AND ITS SETTLEMENT.
 *
 * The ledger binds a window's observation to a native queue claim. A settlement
 * response can finish that observation only while it still owns the claim.
 *
 * Decision 1 (R2): the server settles a queued run's claim at the run's end and on
 * its periodic check, so this client settlement is a replay of the server's. It is
 * to be retired (lot F); B9 already stopped a new turn from carrying a claim, and a
 * direct turn's end no longer settles one (B9 part 2).
 */
import type { CodevalancheAgentStudioProjection } from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"
import { restoreCodevalancheAgentStudioRun as restoreCodevalancheAgentStudioRunDefault } from "../../../../lib/agent/codevalancheAgentStudioClient.ts"
import { readCodevalancheAgentStudioDisplayStatus } from "../../../../lib/agent/codevalancheAgentRunStatusTable.ts"
import { resolveCodevalancheDesktopStudioWorkspaceRoot } from "../../../../lib/desktop/codevalancheDesktopStudioWorkspace.ts"
import {
  createCodevalancheStudioMessage,
  type CodevalancheStudioDisplayMessage,
} from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import type { StudioAction } from "../../_state/studioReducer.ts"
import { describeCodevalancheStudioQueueAfterSettledRun } from "../codevalancheStudioComposerFollowUpNoticeModel.ts"
import {
  findAgentChatRecoverableServerRun,
  pauseAgentChatConversationQueue as pauseAgentChatConversationQueueDefault,
  projectQueueSnapshotToRunPrompts,
  settleAgentChatQueueHeadClaim as settleAgentChatQueueHeadClaimDefault,
  type AgentChatQueueHeadClaim,
  type QueueAuthoritySnapshot,
  type QueueServerRunKind,
  type QueueSnapshotPublishResult,
} from "./agentChatQueueAuthorityClient.ts"
import { reportAgentChatRunOutcome as reportAgentChatRunOutcomeDefault, type AgentChatRunSettlementOptions } from "./agentChatRunReceipts.ts"
import { writeStoredDesktopAgentRunId } from "./codevalancheDesktopAgentRunStorage.ts"
import type { StudioFeedbackToastState } from "./useAgentChatRunningReview.ts"
import type { StudioConversationChatAuthorityTicket } from "./useStudioConversationChatStates.ts"
import type { StudioActiveRunRegistry, StudioAgentRunContext, StudioRunAuthorityFence } from "./useStudioRunController.ts"


// Lot E — E1 (R2 S1b): one claim record per conversation.
/** What this window holds for one conversation: a queued run's claim, and the server run it is bound to once known. */
type AgentChatQueueClaimRecord = {
  readonly claim: AgentChatQueueHeadClaim
  readonly turnId?: string
  readonly serverRunId?: string
  readonly serverRunKind?: QueueServerRunKind
  readonly observingRun?: boolean
}

/**
 * The queue claims this window holds, one record per conversation. It replaces
 * Holds each native claim and its observation together. Start receipts
 * memoize the in-flight write and are discarded on refusal to permit a retry.
 */
export type AgentChatQueueClaimLedger = {
  get(conversationKey: string): AgentChatQueueClaimRecord | null
  /** Holds a claim, with its run when known: the one write the two doors below go through. */
  hold(conversationKey: string, record: AgentChatQueueClaimRecord): AgentChatQueueClaimRecord
  /** Takes over a queued run the server started: its claim, its run and an acknowledged start. */
  adoptStarted(
    conversationKey: string,
    started: { readonly claim: AgentChatQueueHeadClaim; readonly turnId?: string; readonly serverRunId: string; readonly serverRunKind: QueueServerRunKind },
  ): AgentChatQueueClaimRecord
  /** Binds the held claim to the run that started it; without a held claim there is nothing to bind. */
  bindRun(conversationKey: string, serverRunId: string, serverRunKind: QueueServerRunKind): AgentChatQueueClaimRecord | null
  readonly startSettlements: Map<string, Promise<boolean>>
  completeOnce(record: AgentChatQueueClaimRecord, send: () => Promise<boolean>): Promise<boolean>
  /** Forgets the conversation's claim, its run and its start receipt at once. */
  forget(conversationKey: string): void
  /** Forgets every conversation's (the account or the settings changed). */
  clear(): void
}

export function createAgentChatQueueClaimLedger(): AgentChatQueueClaimLedger {
  const records = new Map<string, AgentChatQueueClaimRecord>()
  const startSettlements = new Map<string, Promise<boolean>>()
  // Renders share the held record. Its successor can complete before this reply arrives.
  const completions = new WeakMap<AgentChatQueueClaimRecord, Promise<boolean>>()
  const hold = (conversationKey: string, record: AgentChatQueueClaimRecord) => {
    const stored = Object.freeze({ ...record })
    records.set(conversationKey, stored)
    return stored
  }
  return {
    get: (conversationKey) => records.get(conversationKey) ?? null,
    hold,
    adoptStarted: (conversationKey, started) => {
      const record = hold(conversationKey, { ...started, observingRun: true })
      startSettlements.set(conversationKey, Promise.resolve(true))
      return record
    },
    bindRun: (conversationKey, serverRunId, serverRunKind) => {
      const record = records.get(conversationKey)
      return record ? hold(conversationKey, { ...record, serverRunId, serverRunKind, observingRun: true }) : null
    },
    startSettlements,
    completeOnce(record, send) {
      const pending = completions.get(record)
      if (pending) return pending
      const receipt = send().finally(() => completions.delete(record))
      completions.set(record, receipt)
      return receipt
    },
    forget: (conversationKey) => {
      records.delete(conversationKey)
      startSettlements.delete(conversationKey)
    },
    clear: () => {
      records.clear()
      startSettlements.clear()
    },
  }
}

/** The names the three functions read from the container's scope, under the same names. */
export type AgentChatQueueSettlementPorts = {
  onTurnSettled?: (conversationKey: string, turnId: string, completed: boolean) => void
  /**
   * A queued run nothing here drew had already ended when it was first read (a
   * short answer, a busy window). No later read follows a run that ended, so
   * the conversation is asked for its turn now.
   */
  onUnwatchedRunEnded?: (runId: string) => void
  input: {
    readonly selectedWorkspace: { readonly rootDir?: string | null }
    readonly setError: (message: CodevalancheStudioDisplayMessage | null) => void
    readonly onConversationRunStateChange?: (conversationId: string, state: "running" | "completed" | "idle") => void
  }
  activeConversationKeyRef: { readonly current: string }
  activeStudioRunRegistry: Pick<StudioActiveRunRegistry, "isActive">
  beginModelAuthorityContinuation: StudioRunAuthorityFence["beginModelAuthorityContinuation"]
  isModelAuthorityTicketCurrent: StudioRunAuthorityFence["isModelAuthorityTicketCurrent"]
  getActiveRunContext: () => StudioAgentRunContext
  createRunPresentationScope: (runContext: StudioAgentRunContext) => { setError: (message: CodevalancheStudioDisplayMessage) => void }
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
  setDesktopAgentProjectionForConversation: (conversationKey: string, projection: CodevalancheAgentStudioProjection | null) => void
  setStudioFeedbackToast: (toast: StudioFeedbackToastState) => void
  applyObservedQueueSnapshot: (snapshot: QueueAuthoritySnapshot) => QueueSnapshotPublishResult
  isQueueSnapshotCurrent: (conversationKey: string) => boolean
  // Lot E — E1 (R2 S1b): the claims this window holds, one record per conversation.
  queueClaimLedgerRef: { readonly current: AgentChatQueueClaimLedger }
  /** The network: today's functions unless a test stands them in. */
  settleAgentChatQueueHeadClaim?: typeof settleAgentChatQueueHeadClaimDefault
  pauseAgentChatConversationQueue?: typeof pauseAgentChatConversationQueueDefault
  restoreCodevalancheAgentStudioRun?: typeof restoreCodevalancheAgentStudioRunDefault
  reportAgentChatRunOutcome?: typeof reportAgentChatRunOutcomeDefault
}

export function createAgentChatQueueSettlement(ports: AgentChatQueueSettlementPorts) {
  const {
    input, activeConversationKeyRef, activeStudioRunRegistry, beginModelAuthorityContinuation,
    isModelAuthorityTicketCurrent, getActiveRunContext, createRunPresentationScope,
    dispatchChatActionForConversation, setDesktopAgentProjectionForConversation, setStudioFeedbackToast,
    applyObservedQueueSnapshot, isQueueSnapshotCurrent, queueClaimLedgerRef,
    settleAgentChatQueueHeadClaim = settleAgentChatQueueHeadClaimDefault,
    pauseAgentChatConversationQueue = pauseAgentChatConversationQueueDefault,
    restoreCodevalancheAgentStudioRun = restoreCodevalancheAgentStudioRunDefault,
    reportAgentChatRunOutcome = reportAgentChatRunOutcomeDefault,
  } = ports
  const ledger = queueClaimLedgerRef.current
  function isCurrentClaim(conversationKey: string, record: AgentChatQueueClaimRecord) {
    const current = ledger.get(conversationKey)
    return current?.claim === record.claim && current.serverRunId === record.serverRunId
  }
  function stopObservingClaim(conversationKey: string, record: AgentChatQueueClaimRecord) {
    if (ledger.get(conversationKey) === record) ledger.hold(conversationKey, { ...record, observingRun: false })
  }
  function applyQueueSnapshotForConversation(conversationKey: string, snapshot: QueueAuthoritySnapshot): QueueSnapshotPublishResult {
    if (!isQueueSnapshotCurrent(conversationKey)) return "out_of_scope"
    if (conversationKey === activeConversationKeyRef.current) return applyObservedQueueSnapshot(snapshot)
    dispatchChatActionForConversation(conversationKey, { type: "chat/setQueuedPrompts", prompts: projectQueueSnapshotToRunPrompts(snapshot) })
    return "published"
  }
  function restoreClaimedQueueRun(
    snapshot: QueueAuthoritySnapshot,
    conversationKey: string,
    modelAuthorityTicket: StudioConversationChatAuthorityTicket,
  ) {
    if (
      conversationKey !== modelAuthorityTicket.conversationKey ||
      !isModelAuthorityTicketCurrent(modelAuthorityTicket)
    ) return
    const held = ledger.get(conversationKey)
    const recovered = findAgentChatRecoverableServerRun(snapshot, {
      locallyInFlightClaim: activeStudioRunRegistry.isActive(conversationKey) ? held?.claim ?? null : null,
    })
    if (!recovered || (held?.observingRun && held.serverRunId === recovered.serverRunId)) return
    const authorityContinuation = beginModelAuthorityContinuation(modelAuthorityTicket)
    if (!authorityContinuation) return
    const runContext: StudioAgentRunContext = {
      ...getActiveRunContext(),
      workspaceId: snapshot.workspaceId,
      conversationId: snapshot.conversationId,
      conversationKey,
    }
    const record = ledger.adoptStarted(conversationKey, {
      claim: recovered.claim, turnId: recovered.draft.id, serverRunId: recovered.serverRunId, serverRunKind: recovered.serverRunKind,
    })
    const isObservationCurrent = () =>
      isModelAuthorityTicketCurrent(modelAuthorityTicket) && ledger.get(conversationKey) === record

    if (recovered.serverRunKind === "agent_loop") {
      input.setError(
        createCodevalancheStudioMessage("studio.core.thisQueuedRunBelongsToCodevalancheSRetiredAgentLoopAndCannotBeResumedYourPromptRemainsAvailableToSubmitWithTheSelectedNativeHarness"),
      )
      void reportRunOutcome(runContext, false).finally(authorityContinuation.finish)
      return
    }

    const workspaceRoot = resolveCodevalancheDesktopStudioWorkspaceRoot({
      id: snapshot.workspaceId,
      rootDir: input.selectedWorkspace.rootDir,
    })
    if (!workspaceRoot) {
      stopObservingClaim(conversationKey, record)
      authorityContinuation.finish()
      return
    }
    writeStoredDesktopAgentRunId(
      snapshot.workspaceId,
      snapshot.conversationId,
      workspaceRoot,
      recovered.serverRunId,
      modelAuthorityTicket.modelAuthorityIdentity,
    )
    const { signal } = authorityContinuation.controller
    const releaseObservation = () => stopObservingClaim(conversationKey, record)
    signal.addEventListener("abort", releaseObservation, { once: true })
    void restoreCodevalancheAgentStudioRun({ runId: recovered.serverRunId, signal, isCurrent: isObservationCurrent })
      .finally(() => signal.removeEventListener("abort", releaseObservation))
      .then(async (result) => {
        if (!isObservationCurrent()) return
        if (result.ok || result.quotaCheckpoint) {
          const status = readAgentChatQueueClaimSettledStatus(result)
          if (!activeStudioRunRegistry.isActive(conversationKey)) {
            setDesktopAgentProjectionForConversation(conversationKey, result.projection)
            if (status === "finished" || status === "failed" || status === "cancelled") ports.onUnwatchedRunEnded?.(recovered.serverRunId)
          }
          if (status === "finished") {
            await reportRunOutcome(runContext, true, undefined, { observedRunId: recovered.serverRunId })
          } else if (status === "failed" || status === "cancelled") {
            await reportRunOutcome(runContext, false, status, { observedRunId: recovered.serverRunId })
          }
        } else if (result.restoreState === "reconnecting") {
          releaseObservation()
        }
      })
      .catch(() => {
        if (isObservationCurrent()) releaseObservation()
      })
      .finally(authorityContinuation.finish)
  }
  async function markQueuedClaimStarted(
    runContext: ReturnType<typeof getActiveRunContext>,
    serverRunId: string,
    serverRunKind: QueueServerRunKind,
  ) {
    const { conversationKey } = runContext
    const claimedRun = ledger.get(conversationKey)
    if (!claimedRun) return false
    const { claim } = claimedRun
    const normalizedServerRunId = serverRunId.trim()
    if (!normalizedServerRunId) return false
    const priorServerRunId = claimedRun.serverRunId
    if (priorServerRunId && priorServerRunId !== normalizedServerRunId) return false
    const priorServerRunKind = claimedRun.serverRunKind
    if (priorServerRunKind && priorServerRunKind !== serverRunKind) return false
    const existing = ledger.startSettlements.get(conversationKey)
    if (existing) return existing
    const bound = ledger.bindRun(conversationKey, normalizedServerRunId, serverRunKind)
    if (!bound) return false
    const settlement = settleAgentChatQueueHeadClaim({
      workspaceId: runContext.workspaceId,
      conversationId: runContext.conversationId,
      claim,
      action: "start_claim",
      serverRunId: normalizedServerRunId,
      serverRunKind,
      applySnapshot: (snapshot) => applyQueueSnapshotForConversation(conversationKey, snapshot),
    })
    ledger.startSettlements.set(conversationKey, settlement)
    const clearRefusedStart = () => {
      if (ledger.startSettlements.get(conversationKey) !== settlement) return
      ledger.startSettlements.delete(conversationKey)
      stopObservingClaim(conversationKey, bound)
    }
    void settlement.then((settled) => { if (!settled) clearRefusedStart() }, clearRefusedStart)
    return settlement
  }
  async function reportRunOutcome(
    runContext: ReturnType<typeof getActiveRunContext>, completed: boolean,
    /** How a run that did not complete ended, when the caller knows: only a failure earns a sentence. */
    settledAs?: "failed" | "cancelled",
    // Lot E — E1 (decision 1, B9 part 2): the end of a turn this window started.
    // Such a turn carries no queue claim (B9), so a claim this window still holds
    // belongs to a queued run the server settles: this end neither settles it
    // nor waits on it, and the turn's own end is always reported.
    // Sol 24 Nov 2026: `startHandedToQueue` -- the start was refused because the conversation was
    // busy and the words were queued instead. No run existed and none failed: nothing to pause.
    options?: AgentChatRunSettlementOptions,
  ) {
    const { conversationKey } = runContext
    const record = options?.directTurn ? null : ledger.get(conversationKey)
    // Only the originating draft or an observation of its exact server run can settle its marks.
    // A busy start handed back to the queue is still pending.
    const turnId = options?.directTurn ? options.turnId
      : record?.serverRunId && record.serverRunId === options?.observedRunId ? record.turnId : undefined
    if (turnId && !options?.startHandedToQueue) ports.onTurnSettled?.(conversationKey, turnId, completed)
    // RETIRED HERE (lane L2-A, integrator's decision 22 Sep 2026): the Studio's
    // own pause after an unsuccessful run. The queue authority now owns it:
    // the release of a failed or stopped QUEUED claim removes that row and
    // pauses the rows behind it in one write, and a failed DIRECT run pauses
    // them at its own end on the server — whoever is watching (round 3).
    //
    // KEPT for the one case the server cannot see: a direct send the server
    // never admitted (its start was refused, or it never arrived). No run
    // exists, so no run ends there to pause the messages queued behind it.
    if (!completed && !record && !options?.admittedRunId && !options?.startHandedToQueue) {
      try {
        const paused = await pauseAgentChatConversationQueue({
          workspaceId: runContext.workspaceId, conversationId: runContext.conversationId,
        })
        applyQueueSnapshotForConversation(runContext.conversationKey, paused)
      } catch {
        // #155 (a): the pause refuses with codes only (`queue_pause_failed:snapshot_unavailable`),
        // which the chat header showed raw; it now says what Stop says for the same refusal.
        createRunPresentationScope(runContext).setError(createCodevalancheStudioMessage("studio.runRefusal.queuePauseFailed"))
        return false
      }
    }
    if (record) {
      const { claim, serverRunId } = record
      const hasLocalSuccessor = activeStudioRunRegistry.isActive(conversationKey)
      const startSettlement = ledger.startSettlements.get(conversationKey)
      const started = startSettlement ? await startSettlement : false
      if (!isCurrentClaim(conversationKey, record)) return false
      let releasedQueue: StudioChatRunPromptDraft[] | null = null
      // A successful terminal completion is valid only after the start receipt
      // for this exact server run. Never delete a claim based on a locally
      // inferred completion when the control plane never acknowledged it.
      const settled = completed
        ? started && serverRunId
          ? await ledger.completeOnce(record, () => settleAgentChatQueueHeadClaim({
              workspaceId: runContext.workspaceId,
              conversationId: runContext.conversationId,
              claim,
              action: "complete_claim",
              serverRunId,
              applySnapshot: (snapshot) => applyQueueSnapshotForConversation(runContext.conversationKey, snapshot),
            }))
          : false
        : await settleAgentChatQueueHeadClaim({
            workspaceId: runContext.workspaceId,
            conversationId: runContext.conversationId,
            claim,
            action: "release_claim",
            ...(serverRunId ? { serverRunId } : {}),
            applySnapshot: (snapshot) => {
              if (applyQueueSnapshotForConversation(runContext.conversationKey, snapshot) === "published") {
                releasedQueue = projectQueueSnapshotToRunPrompts(snapshot)
              }
            },
          })
      if (!isCurrentClaim(conversationKey, record)) return settled
      if (!settled) {
        // The local lifecycle is over, so a later authoritative snapshot may
        // attach one recovery observer and retry terminal settlement.
        const current = ledger.get(conversationKey)
        if (current) stopObservingClaim(conversationKey, current)
        return false
      }
      ledger.forget(conversationKey)
      const notice = describeCodevalancheStudioQueueAfterSettledRun({ settledAs, remaining: releasedQueue ?? [] })
      if (notice && activeConversationKeyRef.current === conversationKey) {
        setStudioFeedbackToast({ kind: "error", message: notice, presentation: "announcement" })
      }
      if (hasLocalSuccessor || activeStudioRunRegistry.isActive(conversationKey)) return true
    }
    reportAgentChatRunOutcome({
      runContext, completed,
      dispatchChatActionForConversation,
      onConversationRunStateChange: input.onConversationRunStateChange,
    })
    return true
  }
  return { restoreClaimedQueueRun, markQueuedClaimStarted, reportRunOutcome }
}

/**
 * P09: how a run taken from the queue ended, as the engine says. The restore
 * carries the engine's status beside the projection; a run with no native
 * journal binding has only the projection's own.
 */
export function readAgentChatQueueClaimSettledStatus(result: {
  readonly nativeRunStatus?: CodevalancheAgentStudioProjection["nativeRunStatus"]
  readonly projection: Pick<CodevalancheAgentStudioProjection, "status" | "nativeRunStatus">
}) {
  return readCodevalancheAgentStudioDisplayStatus({
    status: result.projection.status,
    nativeRunStatus: result.nativeRunStatus ?? result.projection.nativeRunStatus,
  })
}
