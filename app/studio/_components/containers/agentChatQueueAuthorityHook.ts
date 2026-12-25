import { runAgentChatQueueScopeSettlingContinuation } from "./agentChatQueueScopeSettling.ts"
import { useCallback, useEffect, useRef } from "react"
import { StudioContainerError } from "./studioContainerErrors.ts"
import {
  buildAgentChatQueueEditIntent,
  buildQueueIntentIdempotencyKey,
  fetchQueueSnapshot,
  readAgentChatQueueEnqueueAfterLostResponse,
  submitQueueIntent,
  publishAgentChatQueueSnapshotObservation,
  subscribeAgentChatQueueSnapshotObservations,
  enqueueAgentChatQueuedPromptDurably,
  submitQueuedSteerIntent,
  claimAgentChatQueueHeadForRun,
  decideAgentChatQueueSnapshotPublish,
  createAgentChatQueueSnapshotPublisher,
  isAgentChatQueueAuthorityScopeCurrent,
  runAgentChatQueueScopeFencedContinuation,
  createQueuePollingController,
  startAgentChatQueueRefreshTriggers,
  resolveAgentChatQueueDraftTransfer,
  STEER_RECONCILE_COOLDOWN_MS,
  agentChatSteerRowAutoResend,
  agentChatSteerRowNeedsReconcile,
  AGENT_CHAT_QUEUE_SCOPE_UNSETTLED_REFUSAL,
  AgentChatQueueOutcomeUnknownError,
  type AgentChatQueueEnqueueAttempt,
  type QueueAuthoritySnapshot,
  type QueueClientIntent,
  type WaitingMessageChange,
  type QueueIntentOutcome,
  type StudioQueuedSteerResult,
  type QueueSnapshotPublishResult,
  type AgentChatQueueAuthority,
  type AgentChatQueueAuthorityScope,
} from "./agentChatQueueAuthorityClient.ts"
import { AGENT_CHAT_QUEUE_STOPPED_SINCE_SENT, submitAgentChatQueueEnqueueWithStaleRetry } from "./agentChatQueueStaleRetry.ts"
import { readAgentChatPersonStops } from "./agentChatReturnedFollowUp.ts"
import { buildCodevalancheVoiceTurnPrompt, hasCodevalancheVoiceTurnInstruction, stripCodevalancheVoiceTurnInstruction } from "../../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"
import { isDraftWorkspaceConversationId } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { isCodevalancheVoiceHandsFreeConversation } from "../../../../lib/codevalanche/voice/codevalancheVoiceHandsFreeConversations.ts"

/** A draft queued in a hands-free conversation, carrying the voice instruction in its body. */
export function withCodevalancheVoiceQueuedTurn<T extends { body: string; displayBody?: string; conversationId?: string; reasoningEffort?: string | null }>(
  draft: T,
  scope: { readonly workspaceId: string; readonly conversationId: string },
): T {
  // Words that already carry it keep it, once and at the end; the words shown never do.
  const carried = hasCodevalancheVoiceTurnInstruction(draft.body)
  if (!carried && !isCodevalancheVoiceHandsFreeConversation({ workspaceId: scope.workspaceId, conversationIds: [scope.conversationId, draft.conversationId] })) return draft
  const body = buildCodevalancheVoiceTurnPrompt(draft.body)
  const display = stripCodevalancheVoiceTurnInstruction(draft.displayBody !== undefined ? draft.displayBody : draft.body)
  if (body === draft.body && display === draft.displayBody) return draft
  return { ...draft, body, displayBody: display }
}

export function useAgentChatQueueAuthority(input: {
  workspaceId: string
  conversationId: string
  authorityKey?: string
  applySnapshot: (snapshot: QueueAuthoritySnapshot) => void
  onConversationMaterialized?: (transfer: { workspaceId: string; fromConversationId: string; toConversationId: string }) => void
  onRefused?: (reason: string) => void
}): AgentChatQueueAuthority & { changeWaitingMessage: (change: WaitingMessageChange) => Promise<boolean> } {
  const publisherRef = useRef(createAgentChatQueueSnapshotPublisher())
  const pendingRemovals = useRef(new Set<Promise<boolean>>())
  const nextScope: AgentChatQueueAuthorityScope = {
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    authorityKey: input.authorityKey || "legacy-authority",
  }
  const scopeRef = useRef(nextScope)
  const reportedTransferRef = useRef<string | null>(null)
  if (!isAgentChatQueueAuthorityScopeCurrent(scopeRef.current, nextScope)) {
    scopeRef.current = nextScope
    // Another conversation, or another account: the monotonic floor belongs to
    // the scope that established it and must not fence the new one.
    publisherRef.current.reset()
    pendingRemovals.current = new Set()
    reportedTransferRef.current = null
  }
  const applySnapshotRef = useRef(input.applySnapshot)
  applySnapshotRef.current = input.applySnapshot
  const onRefusedRef = useRef(input.onRefused)
  onRefusedRef.current = input.onRefused
  const onMaterializedRef = useRef(input.onConversationMaterialized)
  onMaterializedRef.current = input.onConversationMaterialized
  const pollingControllerRef = useRef<ReturnType<typeof createQueuePollingController> | null>(null)
  // Single-flight per reservation: a published snapshot that still carries an
  // unobserved Steer delivery asks the authority to reconcile it, once, and
  // not again for this delivery until the cooldown passes. Without this the
  // reconciler had no production caller at all and an unknown delivery could
  // sit reserved forever.
  const reconcilingSteerRowsRef = useRef(new Map<string, number>())
  // Each first delivery is asked to resend at most once in this window.
  const autoResentSteerRowsRef = useRef(new Set<string>())

  const reconcileUnknownSteerRows = useCallback((
    snapshot: QueueAuthoritySnapshot,
    requestedScope: AgentChatQueueAuthorityScope,
  ) => {
    const now = Date.now()
    for (const row of snapshot.steering ?? []) {
      // 1.1.73.10: a first delivery left unknown checks itself once (arrived:
      // it leaves the queue; not arrived: it is sent once more).
      if (agentChatSteerRowAutoResend(row.delivery)) {
        const key = `resend:${row.rowId}:${row.delivery.deliveryId}`
        if (autoResentSteerRowsRef.current.has(key)) continue
        autoResentSteerRowsRef.current.add(key)
        void submitQueuedSteerIntent({ ...requestedScope, action: "resend", rowId: row.rowId, runId: row.delivery.runId })
          .then(({ snapshot: resent }) => { ingestRef.current(resent, requestedScope) })
          .catch(() => undefined)
        continue
      }
      // A resend left unknown is the user's to decide; `unknown`, and a
      // reservation no live send settled (1.1.70.4 Astra #5), are still ours.
      if (!agentChatSteerRowNeedsReconcile(row.delivery, now)) continue
      const key = `${row.rowId}:${row.delivery.deliveryId}`
      const lastAttempt = reconcilingSteerRowsRef.current.get(key)
      if (lastAttempt !== undefined && now - lastAttempt < STEER_RECONCILE_COOLDOWN_MS) continue
      reconcilingSteerRowsRef.current.set(key, now)
      void submitQueuedSteerIntent({
        ...requestedScope,
        action: "reconcile",
        rowId: row.rowId,
        runId: row.delivery.runId,
      })
        .then(({ snapshot: reconciled }) => { ingestRef.current(reconciled, requestedScope) })
        .catch(() => { reconcilingSteerRowsRef.current.delete(key) })
    }
  }, [])
  const ingestRef = useRef<(
    snapshot: QueueAuthoritySnapshot | null,
    expectedScope?: AgentChatQueueAuthorityScope,
    reconcilePolling?: boolean,
  ) => QueueSnapshotPublishResult>(() => "no_snapshot")

  const ingest = useCallback((
    snapshot: QueueAuthoritySnapshot | null,
    expectedScope = scopeRef.current,
    reconcilePolling = true,
  ): QueueSnapshotPublishResult => {
    if (!snapshot) return "no_snapshot"
    if (!isAgentChatQueueAuthorityScopeCurrent(expectedScope, scopeRef.current)) return "out_of_scope"
    const transfer = resolveAgentChatQueueDraftTransfer({ snapshot, capturedScope: expectedScope, currentScope: scopeRef.current,
      observedGeneration: publisherRef.current.expectation()?.queueGeneration })
    if (transfer && onMaterializedRef.current) {
      if (reportedTransferRef.current !== transfer.toConversationId) {
        reportedTransferRef.current = transfer.toConversationId
        onMaterializedRef.current(transfer)
      }
      // Navigation owns the next scope; never publish target rows into draft
      // or erase the old queue projection before the owner handles transfer.
      return "superseded"
    }
    if (snapshot.workspaceId !== expectedScope.workspaceId) return "out_of_scope"
    if (
      snapshot.conversationId !== expectedScope.conversationId.replace(/[^A-Za-z0-9_-]+/g, "_")
    ) {
      // A late response for a previous scope must not clobber the active one.
      if (snapshot.conversationId !== expectedScope.conversationId) return "out_of_scope"
    }
    // The single ingress: polls, explicit refreshes and every mutation response
    // reach the projection through this one rule and no other.
    if (!publisherRef.current.publish(snapshot).published) {
      // In scope, but older than what is already published. The projection keeps
      // what it has; polling keeps running against THAT state, not this one.
      const retained = publisherRef.current.publishedSnapshot()
      if (reconcilePolling && retained) pollingControllerRef.current?.observe(retained)
      return "superseded"
    }
    applySnapshotRef.current(snapshot)
    if (reconcilePolling) pollingControllerRef.current?.observe(snapshot)
    reconcileUnknownSteerRows(snapshot, expectedScope)
    // Lot E — E2: what this view now shows is news for the rest of the window
    // (another view of the conversation, a turn whose fate was unknown). This
    // view skips its own repeat: the same sequence is not news.
    publishAgentChatQueueSnapshotObservation({
      workspaceId: expectedScope.workspaceId,
      conversationId: expectedScope.conversationId,
      snapshot,
    })
    return "published"
  }, [reconcileUnknownSteerRows])
  ingestRef.current = ingest

  const refreshScope = useCallback(async (requestedScope: AgentChatQueueAuthorityScope) => {
    if (!isAgentChatQueueAuthorityScopeCurrent(requestedScope, scopeRef.current)) return
    const snapshot = await fetchQueueSnapshot({ ...requestedScope,
      observedGeneration: publisherRef.current.expectation()?.queueGeneration }).catch(() => null)
    ingest(snapshot, requestedScope)
  }, [ingest])
  // A failed read keeps the rows shown; the caller already has its own outcome.
  const refreshQuietly = useCallback((scope: AgentChatQueueAuthorityScope) => refreshScope(scope).catch(() => undefined), [refreshScope])
  const refresh = useCallback(async () => {
    await refreshScope({ ...scopeRef.current })
  }, [refreshScope])

  const sendOutcome = useCallback(async (
    intent: QueueClientIntent,
    subject: string,
    options: {
      notifyRefusal?: boolean
      settleScope?: boolean
      /**
       * Key the intent on its subject alone, not on the queue's generation and
       * sequence. For an enqueue the subject is the draft's identity, so the
       * same draft sent again is the SAME request to the server however far
       * the queue has moved — answered from its record, never a second row
       * (lane L2-A, round 5).
       */
      stableIdempotencyKey?: boolean
      observeEnqueueAttempt?: (attempt: AgentChatQueueEnqueueAttempt & AgentChatQueueAuthorityScope) => void
      /**
       * Lot E — E2: where a refusal's notice goes instead of `onRefused`, for a
       * caller that tries again and says only its LAST refusal.
       */
      onRefusalNotice?: (reason: string) => void
      /** Stop was pressed since this was sent: nothing more is posted for it. */
      isStopped?: () => boolean
    } = {},
    requestedScope = { ...scopeRef.current },
  ): Promise<QueueIntentOutcome> => {
    const noticeRefusal = options.onRefusalNotice ?? ((reason: string) => { onRefusedRef.current?.(reason) })
    const prepare = async (requestedScope: AgentChatQueueAuthorityScope) => {
      if (publisherRef.current.expectation()) return
      const snapshot = await fetchQueueSnapshot(requestedScope).catch(() => null)
      ingest(snapshot, requestedScope)
    }
    const continueInScope = async (requestedScope: AgentChatQueueAuthorityScope): Promise<QueueIntentOutcome> => {
      const finalExpected = publisherRef.current.expectation() ?? { queueGeneration: "pqg_0", sequence: 0 }
      const idempotencyKey = buildQueueIntentIdempotencyKey(intent.kind, requestedScope.workspaceId, requestedScope.conversationId,
        options.stableIdempotencyKey ? subject : `${subject}:${finalExpected.queueGeneration}:${finalExpected.sequence}`)
      options.observeEnqueueAttempt?.({ ...requestedScope, observedGeneration: finalExpected.queueGeneration, enqueueReceiptKey: idempotencyKey })
      if (options.isStopped?.()) return AGENT_CHAT_QUEUE_STOPPED_SINCE_SENT
      const post = () => submitQueueIntent({
        ...requestedScope,
        expected: finalExpected,
        intent,
        idempotencyKey,
      })
      if (intent.kind !== "begin_edit") return post()
      // The server checks its request receipt before the queue sequence. Ask once
      // more with the identical key and expectation, never with a newer revision.
      try {
        const answer = await post()
        if (answer.ok || answer.definite !== false || answer.reason === "idempotency_conflict"
            || !isAgentChatQueueAuthorityScopeCurrent(requestedScope, scopeRef.current)) return answer
      } catch (error) {
        if (!isAgentChatQueueAuthorityScopeCurrent(requestedScope, scopeRef.current)) throw error
      }
      return post()
    }
    const continuation = await runAgentChatQueueScopeFencedContinuation({
      capturedScope: requestedScope,
      readCurrentScope: () => scopeRef.current,
      prepare,
      continueInScope,
    })
    // `settleScope` callers keep the message: when the fence refused because
    // the conversation was still being created, they wait for it to stop moving
    // and do the work where it belongs. The fence above is the only attempt
    // that can have posted, so the retry is the first and only request.
    const resolved = options.settleScope
      ? await runAgentChatQueueScopeSettlingContinuation({
          first: continuation,
          readCurrentScope: () => scopeRef.current,
          prepare,
          continueInScope,
          belongsIn: settled => isDraftWorkspaceConversationId(requestedScope.conversationId)
            || (settled.workspaceId === requestedScope.workspaceId && settled.conversationId === requestedScope.conversationId),
        })
      : continuation
    const scopeRefusal = (): QueueIntentOutcome => {
      if (options.settleScope && options.notifyRefusal !== false) {
        noticeRefusal(AGENT_CHAT_QUEUE_SCOPE_UNSETTLED_REFUSAL)
      }
      return { ok: false,
        reason: options.settleScope ? AGENT_CHAT_QUEUE_SCOPE_UNSETTLED_REFUSAL : "stale_authority",
        snapshot: null,
        // The fence refused before anything was posted: a known "no".
        definite: true }
    }
    if (resolved.status === "stale") return scopeRefusal()
    if (!isAgentChatQueueAuthorityScopeCurrent(resolved.scope, scopeRef.current)) {
      // The scope moved AFTER the authority accepted the intent. The row is
      // durably queued; calling that a failure is what lost the follow-up.
      if (options.settleScope && resolved.value.ok) {
        ingest(resolved.value.snapshot, resolved.scope)
        return resolved.value
      }
      // A request WAS posted and nobody knows what became of it: that stays
      // unknown, it is not the fence's "nothing was sent".
      if (!resolved.value.ok && resolved.value.definite === false) return resolved.value
      return scopeRefusal()
    }
    const outcome = resolved.value
    if (outcome.ok) {
      ingest(outcome.snapshot, resolved.scope)
      return outcome
    }
    ingest(outcome.snapshot, resolved.scope)
    if (options.notifyRefusal !== false) noticeRefusal(outcome.reason)
    return outcome
  }, [ingest, refresh])

  const send = useCallback(async (
    intent: QueueClientIntent,
    subject: string,
    requestedScope: AgentChatQueueAuthorityScope,
  ): Promise<boolean> => (await sendOutcome(intent, subject, {}, requestedScope)).ok, [sendOutcome])

  useEffect(() => {
    publisherRef.current.reset()
    const requestedScope = { ...scopeRef.current }
    const scopedRemovals = pendingRemovals.current
    const controller = createQueuePollingController({
      read: () => fetchQueueSnapshot({ ...requestedScope,
        observedGeneration: publisherRef.current.expectation()?.queueGeneration }).catch(() => null),
      onSnapshot: (snapshot) => {
        const result = ingest(snapshot, requestedScope, false)
        if (result === "published") return true
        if (result === "superseded") {
          // A refused snapshot is not a reason to stop polling -- it is a reason
          // to keep polling against the state that survived it.
          const retained = publisherRef.current.publishedSnapshot()
          if (retained) pollingControllerRef.current?.observe(retained)
        }
        return false
      },
    })
    pollingControllerRef.current = controller
    void controller.start()
    // Lot E — E2 (decision 8): the reads that replace the 2.5 s chain — a wake
    // (the Studio's coalesced signal), a run starting or ending in this
    // conversation (and one more read after an end while rows wait unclaimed).
    const stopTriggers = startAgentChatQueueRefreshTriggers({
      // The chat container's conversation key (`buildStudioChatConversationKey`).
      conversationKey: `${requestedScope.workspaceId}:${requestedScope.conversationId}`,
      refresh: () => controller.refresh(),
      waitsUnclaimed: () => {
        const published = publisherRef.current.publishedSnapshot()
        return Boolean(published && !published.dispatchPaused && published.rows.length > 0 && published.claims.length === 0)
      },
    })
    // Lot E — E2: a snapshot this window obtained elsewhere (the durable door,
    // a settlement, Stop's pause) is taken through the same ordering rule at
    // once instead of at the next re-read. The same sequence again is not news:
    // it is skipped, so the rows are not written twice.
    const stopObserving = subscribeAgentChatQueueSnapshotObservations((observation) => {
      if (
        observation.workspaceId !== requestedScope.workspaceId ||
        observation.conversationId !== requestedScope.conversationId
      ) return
      const published = publisherRef.current.expectation()
      if (published) {
        const decision = decideAgentChatQueueSnapshotPublish({
          published,
          incoming: { queueGeneration: observation.snapshot.queueGeneration, sequence: observation.snapshot.sequence },
        })
        if (!decision.published || decision.reason === "repeated_sequence") return
      }
      ingest(observation.snapshot, requestedScope)
    })
    return () => {
      if (pendingRemovals.current === scopedRemovals) pendingRemovals.current = new Set()
      controller.stop()
      if (pollingControllerRef.current === controller) pollingControllerRef.current = null
      stopTriggers()
      stopObserving()
    }
  }, [input.authorityKey, input.workspaceId, input.conversationId, ingest])

  const renderScope = { ...nextScope }

  const unavailableSteer = (reason: string): StudioQueuedSteerResult =>
    ({ status: "unavailable", reason, messageId: null, createdAt: null, body: null })

  /**
   * The user's decision on an exhausted delivery. The reservation is read from
   * the PUBLISHED snapshot -- the publisher owns row identity, and a reserved
   * row is not in the pending row map by design.
   */
  const decideQueuedSteer = async (
    action: "resend" | "discard",
    promptId: string,
  ): Promise<StudioQueuedSteerResult> => {
    if (!isAgentChatQueueAuthorityScopeCurrent(renderScope, scopeRef.current)) {
      return unavailableSteer("stale_authority")
    }
    const reservation = publisherRef.current.publishedSnapshot()?.steering
      ?.find((row) => row.payload.id === promptId)
    if (!reservation) return unavailableSteer("no_reservation")
    try {
      const { result, snapshot } = await submitQueuedSteerIntent({
        ...renderScope,
        action,
        rowId: reservation.rowId,
        runId: reservation.delivery.runId,
      })
      ingest(snapshot, renderScope)
      if (result.status === "refused" || result.status === "unavailable") {
        onRefusedRef.current?.(result.reason ?? `queued_steer_${action}_refused`)
      }
      return result
    } catch {
      await refreshQuietly(renderScope)
      return { status: "uncertain", reason: "transport_failed", messageId: null, createdAt: null, body: null }
    }
  }

  return {
    refresh: () => refreshScope(renderScope),
    applyObservedSnapshot: (snapshot: QueueAuthoritySnapshot) => ingest(snapshot, renderScope),
    pause: () => send({ kind: "pause" }, "pause", renderScope),
    resume: () => send({ kind: "resume" }, "resume", renderScope),
    // 1.1.70 review #14: messages held after a failed run, released for the
    // live turn; a Stop pressed meanwhile wins (the server refuses quietly).
    resumeHeld: async () => (await sendOutcome({ kind: "resume", onlyIfPausedFor: "previous_failed" }, "resume-held",
      { onRefusalNotice: () => undefined }, renderScope)).ok,
    captureExpectation: () => {
      if (!isAgentChatQueueAuthorityScopeCurrent(renderScope, scopeRef.current)) return null
      const expectation = publisherRef.current.expectation()
      return expectation ? { ...expectation } : null
    },
    enqueue: async (typedDraft, priority, options) => {
      // Hands-free: a row queued while the agent works is bound to its words,
      // so it takes the voice instruction now and is answered for the ear when
      // it runs. The person's words stay what the queue and the chat show.
      const draft = withCodevalancheVoiceQueuedTurn(typedDraft, renderScope)
      // The one intent the user typed by hand. It waits for the conversation to
      // settle rather than being dropped while the first run materializes it.
      //
      // Keyed on the draft's identity alone (lane L2-A, round 5): the same
      // draft sent again is the same request, answered from the server's
      // record — never a second row, whatever the queue's sequence is by then.
      //
      // Lot E — E2 (decision 8): refused only for being late — the server moved
      // the queue first (it starts the next row when a run ends, settles a
      // claim, takes a message from the phone) — the draft is offered again to
      // the queue as it now is: the same request, so it can never add a second
      // row (`submitAgentChatQueueEnqueueWithStaleRetry`). RETIRED HERE: that
      // refusal put the words back in the box with "not sent" and a "queue
      // changed elsewhere" notice. Only the LAST refusal is said.
      //
      // Another conversation can be open by the time a message is refused by the
      // agent and comes here. It still belongs to the one it was written in, so
      // it joins that queue through the durable door, under the same request
      // identity. RETIRED HERE: posting it into the queue of whichever
      // conversation was open, which the server refused.
      const isAnotherConversationOpen = () => !isDraftWorkspaceConversationId(renderScope.conversationId)
        && (scopeRef.current.workspaceId !== renderScope.workspaceId || scopeRef.current.conversationId !== renderScope.conversationId)
      const conversationKey = `${renderScope.workspaceId}:${renderScope.conversationId}`
      const stopsAtSend = options?.stopsAtSend ?? readAgentChatPersonStops(conversationKey)
      const isStopped = () => readAgentChatPersonStops(conversationKey) !== stopsAtSend
      let outcome: QueueIntentOutcome | null = null
      const lastNotice: { reason: string | null } = { reason: null }
      const attempted: { request: (AgentChatQueueEnqueueAttempt & AgentChatQueueAuthorityScope) | null } = { request: null }
      try {
        if (!isAnotherConversationOpen()) outcome = await submitAgentChatQueueEnqueueWithStaleRetry({
          conversationKey,
          stopsAtSend,
          attempt: () => {
            lastNotice.reason = null
            return sendOutcome({ kind: "enqueue", priority, payload: draft }, draft.id, {
              settleScope: true,
              stableIdempotencyKey: true,
              isStopped,
              observeEnqueueAttempt: request => { attempted.request = request },
              onRefusalNotice: (reason) => { lastNotice.reason = reason },
            }, renderScope)
          },
          // A refusal that came back without the queue as it now is: read it,
          // so the next attempt carries the current expectation.
          beforeRetry: async (refused) => {
            if (!refused.snapshot) await refreshQuietly(renderScope)
          },
        })
      } catch {
        outcome = null
      }
      if (outcome?.ok) return true
      // Left, and perhaps already back: the open queue moved away under the message, its own never said no.
      const leftMeanwhile = outcome?.reason === AGENT_CHAT_QUEUE_SCOPE_UNSETTLED_REFUSAL && !isDraftWorkspaceConversationId(renderScope.conversationId)
      if (!isStopped() && (leftMeanwhile || isAnotherConversationOpen())) {
        const own = await enqueueAgentChatQueuedPromptDurably({ workspaceId: renderScope.workspaceId, conversationId: renderScope.conversationId, draft, priority, stopsAtSend,
          mayBeQueued: options?.repeated === true || (outcome ? outcome.definite === false : attempted.request !== null) })
        if (own.status === "unknown") throw new AgentChatQueueOutcomeUnknownError(draft.id)
        return own.status === "admitted" || (options?.repeated === true && own.status === "refused" && own.reason === "idempotency_conflict")
      }
      // A kept message sent again under its own identity: a key the queue already holds means it
      // took this message before (its permission may read differently now).
      if (options?.repeated && outcome?.reason === "idempotency_conflict") return true
      // Sent before under this identity, and not asked about since Stop: the queue may hold it.
      const mayBeQueued = options?.repeated && isStopped()
        && (outcome?.reason === AGENT_CHAT_QUEUE_STOPPED_SINCE_SENT.reason || outcome?.reason === AGENT_CHAT_QUEUE_SCOPE_UNSETTLED_REFUSAL)
      if (outcome && !mayBeQueued && (outcome.definite !== false || outcome.reason === "idempotency_conflict")) {
        if (lastNotice.reason !== null && !isStopped()) onRefusedRef.current?.(lastNotice.reason)
        return false
      }
      // The exact receipt can outlive the row and its transfer into a new conversation.
      const attempt = attempted.request
      if (attempt && attempt.authorityKey === scopeRef.current.authorityKey) {
        const evidence = await readAgentChatQueueEnqueueAfterLostResponse({ ...attempt, draftId: draft.id })
        ingest(evidence.snapshot, attempt)
        if (evidence.admitted) return true
      }
      throw new AgentChatQueueOutcomeUnknownError(draft.id)
    },
    // Never rebase a press onto a newer revision or a different conversation.
    changeWaitingMessage: async (change) => {
      if (!isAgentChatQueueAuthorityScopeCurrent(renderScope, scopeRef.current)) return false
      const current = () => publisherRef.current.publishedSnapshot()?.rows.find(row => row.rowId === change.rowId)
      // Read the actual state before offering another action.
      const refuse = async () => { await refreshQuietly(renderScope); return false }
      try {
        if (current()?.revision === change.expectedRowRevision) {
          const outcome = await sendOutcome(change, crypto.randomUUID(), { notifyRefusal: false }, renderScope)
          if (outcome.ok && outcome.snapshot.conversationId === renderScope.conversationId
            && outcome.snapshot.workspaceId === renderScope.workspaceId) {
            if (change.kind !== "begin_edit") return true
            const row = current()
            return row?.editing === true && row.revision === change.expectedRowRevision + 1
          }
        }
      } catch {
        // A lost reply is not confirmation.
        return refuse()
      }
      return refuse()
    },
    editByPromptId: async (promptId, draft) => {
      if (!isAgentChatQueueAuthorityScopeCurrent(renderScope, scopeRef.current)) {
        return { ok: false, reason: "stale_authority" }
      }
      const row = publisherRef.current.rows().get(promptId)
      if (!row) {
        onRefusedRef.current?.("row_not_found")
        return { ok: false, reason: "row_not_found" }
      }
      try {
        const outcome = await sendOutcome(buildAgentChatQueueEditIntent({
          rowId: row.rowId,
          expectedRowRevision: row.revision,
          payload: draft,
        }), promptId, { notifyRefusal: false }, renderScope)
        return outcome.ok ? { ok: true } : { ok: false, reason: outcome.reason }
      } catch {
        await refreshScope(renderScope)
        onRefusedRef.current?.("queue_intent_failed")
        return { ok: false, reason: "queue_intent_failed" }
      }
    },
    removeByPromptId: async (promptId) => {
      if (!isAgentChatQueueAuthorityScopeCurrent(renderScope, scopeRef.current)) return false
      const row = publisherRef.current.rows().get(promptId)
      if (!row) return false
      const removals = pendingRemovals.current
      const request = send({ kind: "remove", rowId: row.rowId }, promptId, renderScope)
      removals.add(request)
      try {
        return await request
      } finally {
        removals.delete(request)
      }
    },
    promoteByPromptId: async (promptId) => {
      if (!isAgentChatQueueAuthorityScopeCurrent(renderScope, scopeRef.current)) return false
      const row = publisherRef.current.rows().get(promptId)
      if (!row) return false
      return send({ kind: "promote", rowId: row.rowId }, promptId, renderScope)
    },
    retryByPromptId: async (promptId, previousFailureRowId) => {
      const continuation = await runAgentChatQueueScopeFencedContinuation({
        capturedScope: renderScope,
        readCurrentScope: () => scopeRef.current,
        prepare: async (scope) => {
          if (!publisherRef.current.rows().has(promptId)) await refreshScope(scope)
        },
        continueInScope: async (scope) => {
          const row = publisherRef.current.rows().get(promptId)
          // Remove hides its row immediately. If Retry follows that click,
          // wait for the removal receipt before taking the queue sequence.
          // Never replay an uncertain POST or retarget a replacement row.
          const removals = pendingRemovals.current
          if (removals.size) {
            const before = publisherRef.current.expectation()
            if (!row || !before || removals.size !== 1) return false
            const [accepted] = await Promise.all(removals)
            if (!accepted || pendingRemovals.current !== removals || removals.size ||
              !isAgentChatQueueAuthorityScopeCurrent(scope, scopeRef.current)) return false
            const after = publisherRef.current.expectation()
            const current = publisherRef.current.rows().get(promptId)
            if (after?.queueGeneration !== before.queueGeneration || after.sequence !== before.sequence + 1 ||
              current?.rowId !== row.rowId || current.revision !== row.revision) return false
          }
          if (previousFailureRowId) {
            if (!row || publisherRef.current.publishedSnapshot()?.previousFailure?.rowId !== previousFailureRowId) return false
            return send({ kind: "retry", rowId: previousFailureRowId }, previousFailureRowId, scope)
          }
          return row ? send({ kind: "retry", rowId: row.rowId }, promptId, scope) : false
        },
      })
      return continuation.status === "stale" ? false : continuation.value
    },
    moveByPromptId: async (promptId, targetIndex) => {
      if (!isAgentChatQueueAuthorityScopeCurrent(renderScope, scopeRef.current)) return false
      const row = publisherRef.current.rows().get(promptId)
      if (!row) return false
      return send({ kind: "move", rowId: row.rowId, targetIndex }, `${promptId}:${targetIndex}`, renderScope)
    },
    clear: async () => {
      if (!await send({ kind: "clear" }, "clear", renderScope)) {
        throw new StudioContainerError("queue_clear_refused")
      }
    },
    steerQueuedPromptByPromptId: async (promptId, runId) => {
      const unavailable = unavailableSteer
      if (!isAgentChatQueueAuthorityScopeCurrent(renderScope, scopeRef.current)) {
        return unavailable("stale_authority")
      }
      const row = publisherRef.current.rows().get(promptId)
      if (!row) return unavailable("row_not_found")
      try {
        const { result, snapshot } = await submitQueuedSteerIntent({
          ...renderScope,
          rowId: row.rowId,
          promptId,
          runId,
          // The draft id IS the delivery identity: stable across retries and
          // across navigation, and unique to this queued row.
          deliveryId: promptId,
        })
        // Straight through the one publish rule -- the operation is already
        // durable, and a late snapshot must not un-confirm a newer one.
        ingest(snapshot, renderScope)
        if (result.status === "refused" || result.status === "unavailable") {
          onRefusedRef.current?.(result.reason ?? "queued_steer_refused")
        }
        return result
      } catch {
        // The request may have reserved and delivered before the transport
        // failed: refuse to call that a refusal.
        await refreshQuietly(renderScope)
        return { status: "uncertain", reason: "transport_failed", messageId: null, createdAt: null, body: null }
      }
    },
    resendQueuedSteerByPromptId: (promptId) => decideQueuedSteer("resend", promptId),
    discardQueuedSteerByPromptId: (promptId) => decideQueuedSteer("discard", promptId),
    claimHeadForSend: async (draft) => {
      if (!isAgentChatQueueAuthorityScopeCurrent(renderScope, scopeRef.current)) return false
      return Boolean(await claimAgentChatQueueHeadForRun({
        ...renderScope,
        draft,
        applySnapshot: (snapshot) => ingest(snapshot, renderScope),
      }))
    },
    importLegacy: async (rows) => {
      return send({ kind: "import_legacy", rows }, `import:${rows.length}`, renderScope)
    },
  }
}
