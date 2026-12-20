import { canonicalizeCodevalancheAgentPersistedJson } from "../../../../lib/agent/codevalancheAgentPersistedJson.ts"
import { agentMessageRoutes, type AgentMessageRequests } from "../../../../lib/generated/contracts/agent-message/index.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { StudioContainerError } from "./studioContainerErrors.ts"
import {
  buildWorkspacePromptQueueClaimSettlementIdempotencyKey,
  hashWorkspacePromptQueueKeyMaterial,
} from "../../../../lib/codevalanche/workspace/workspacePromptQueueIntentKeys.ts"
import { subscribeToCodevalancheWake } from "../../../../lib/ui/codevalancheWakeSignal.ts"
import { subscribeAgentChatRunBoundary } from "./agentChatRunBoundarySignal.ts"
import { fetchQueueSnapshot, queueFetch, readAgentChatQueueEnqueueAfterLostResponse } from "./agentChatQueueRequest.ts"
// Thin projection/intent client for the server-owned prompt queue authority.
// The renderer never owns queue truth: every mutation is an intent carrying
// the last observed generation/sequence, every response (success or conflict)
// reconciles the projection from the authoritative snapshot.

import type { StudioChatPromptDraft } from "../../_state/studioReducer.ts"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"

import {
  buildAgentChatQueuedPromptEdit,
  isAgentChatRunQueuePayload,
  buildQueueIntentIdempotencyKey,
  type FetchLike, type QueueServerRunKind, type QueueAuthoritySnapshot,
  type QueueAuthorityExpectation,
  type QueueDispositionReceipt, type QueueClientIntent, type AgentChatQueueEditResult,
  type QueueIntentOutcome,
} from "./agentChatQueueClientModel.ts"
export * from "./agentChatQueueClientModel.ts"
export { fetchQueueSnapshot, readAgentChatQueueEnqueueAfterLostResponse, type AgentChatQueueEnqueueAttempt } from "./agentChatQueueRequest.ts"

function hashLite(value: string) {
  return hashWorkspacePromptQueueKeyMaterial(value)
}

export async function submitQueueIntent(input: {
  workspaceId: string
  conversationId: string
  expected: QueueAuthorityExpectation
  intent: QueueClientIntent
  idempotencyKey: string
  fetchImpl?: FetchLike
}): Promise<QueueIntentOutcome> {
  const fetcher = input.fetchImpl || queueFetch
  const response = await fetcher(
    agentMessageRoutes["promptQueue.intent"].path(input.workspaceId),
    {
      method: agentMessageRoutes["promptQueue.intent"].method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: input.intent.kind,
        conversationId: input.conversationId,
        expectedGeneration: input.expected.queueGeneration,
        expectedSequence: input.expected.sequence,
        idempotencyKey: input.idempotencyKey,
        ...("priority" in input.intent ? { priority: input.intent.priority } : {}),
        ...("payload" in input.intent ? { payload: input.intent.payload } : {}),
        ...("rowId" in input.intent ? { rowId: input.intent.rowId } : {}),
        ...("claimantId" in input.intent ? { claimantId: input.intent.claimantId } : {}),
        ...("claimId" in input.intent ? { claimId: input.intent.claimId } : {}),
        ...("serverRunId" in input.intent ? { serverRunId: input.intent.serverRunId } : {}),
        ...("serverRunKind" in input.intent ? { serverRunKind: input.intent.serverRunKind } : {}),
        ...("previousServerRunId" in input.intent
          ? { previousServerRunId: input.intent.previousServerRunId }
          : {}),
        ...("pausedRunId" in input.intent ? { pausedRunId: input.intent.pausedRunId } : {}),
        ...("resumeAttemptId" in input.intent ? { resumeAttemptId: input.intent.resumeAttemptId } : {}),
        ...("expectedRowRevision" in input.intent ? { expectedRowRevision: input.intent.expectedRowRevision } : {}),
        ...("targetIndex" in input.intent ? { targetIndex: input.intent.targetIndex } : {}),
        ...("onlyIfPausedFor" in input.intent && input.intent.onlyIfPausedFor ? { onlyIfPausedFor: input.intent.onlyIfPausedFor } : {}),
        ...("rows" in input.intent ? { rows: input.intent.rows } : {}),
      } satisfies AgentMessageRequests["promptQueue.intent"]),
    },
  )
  const payload = await response.json().catch(() => null) as
    | {
        ok?: boolean
        snapshot?: QueueAuthoritySnapshot
        reason?: string
        disposition?: unknown
      }
    | null
  if (response.ok && payload?.ok === true && payload.snapshot) {
    return {
      ok: true,
      snapshot: payload.snapshot,
      disposition: parseQueueDispositionReceipt(payload.disposition),
    }
  }
  const statedReason = typeof payload?.reason === "string" ? payload.reason : null
  // An enqueue with an unreadable outcome is reconciled with its receipt key.
  const reconciled = input.intent.kind === "enqueue" && statedReason === null
    ? null : await fetchQueueSnapshot(input).catch(() => null)
  return {
    ok: false,
    reason: statedReason ?? "queue_intent_failed",
    snapshot: reconciled,
    // Only a reason the server stated is a known refusal. An unreadable answer
    // or a server error without one may follow an intent that WAS applied
    // (lane L2-A, round 5) — and a key the server already holds for another
    // request means this draft's identity was applied before.
    definite: statedReason !== null && statedReason !== "idempotency_conflict",
  }
}

/**
 * A queue snapshot this window obtained OUTSIDE a queue view's own requests:
 * the durable door's answer, a settlement's answer, Stop's pause (lot E, E2).
 *
 * The queue view (`useAgentChatQueueAuthority`) used to learn those only at its
 * next timed re-read, so a row the server had already taken, or a queue it had
 * already paused, showed up to one poll late — and a read issued before them
 * could still be published after them. Every mounted view of that
 * conversation now takes such a snapshot through its one ordering rule at once.
 */
export type AgentChatQueueSnapshotObservation = {
  readonly workspaceId: string
  readonly conversationId: string
  readonly snapshot: QueueAuthoritySnapshot
}

const agentChatQueueSnapshotObservers = new Set<(observation: AgentChatQueueSnapshotObservation) => void>()

export function publishAgentChatQueueSnapshotObservation(observation: AgentChatQueueSnapshotObservation): void {
  for (const observer of [...agentChatQueueSnapshotObservers]) {
    try {
      observer(observation)
    } catch {
      // One view failing to take a snapshot never keeps it from another.
    }
  }
}

export function subscribeAgentChatQueueSnapshotObservations(
  observer: (observation: AgentChatQueueSnapshotObservation) => void,
): () => void {
  agentChatQueueSnapshotObservers.add(observer)
  return () => { agentChatQueueSnapshotObservers.delete(observer) }
}

/**
 * The server refused an intent only because the queue moved since the sender
 * last read it (`workspacePromptQueue.ts` compares generation and sequence on
 * EVERY intent). Nothing was applied: the refusal comes before the change.
 */
function isAgentChatQueueStaleExpectationRefusal(reason: string): boolean {
  return reason === "stale_generation" || reason === "stale_sequence"
}

/** How many times one message is offered to a queue that keeps moving under it. */
const AGENT_CHAT_QUEUE_ENQUEUE_MAX_ATTEMPTS = 3

/**
 * AN ENQUEUE THE QUEUE REFUSED ONLY FOR BEING LATE IS SENT AGAIN, AS THE SAME
 * REQUEST (lot E, E2).
 *
 * The server moves the queue on its own — it starts the next row when a run
 * ends, settles a claim at the run's end, takes a message from the phone — and
 * then refuses every intent that still carries the sequence it had before. A
 * follow-up typed in that window came back to the box with "not sent" and a
 * "queue changed elsewhere" notice. A person's message does not depend on where
 * the queue stands, so it is offered again against the queue as it now is.
 *
 * EXACTLY ONCE: every attempt carries the SAME idempotency key (the draft's
 * identity), the server checks that key before it compares the sequence, and a
 * sequence refusal applies nothing. So a retry either adds the one row or is
 * answered from the record of the attempt that already did. No timer: the next
 * attempt follows the refusal at once, at most `maxAttempts` in all.
 */
export async function submitAgentChatQueueEnqueueWithStaleRetry(input: {
  attempt: () => Promise<QueueIntentOutcome>
  /** Runs between a stale refusal and the next attempt: bring the expectation up to date. */
  beforeRetry?: (refused: Extract<QueueIntentOutcome, { ok: false }>) => Promise<void>
  maxAttempts?: number
}): Promise<QueueIntentOutcome> {
  const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? AGENT_CHAT_QUEUE_ENQUEUE_MAX_ATTEMPTS))
  let outcome = await input.attempt()
  for (let attempt = 1; attempt < maxAttempts; attempt += 1) {
    if (outcome.ok || !isAgentChatQueueStaleExpectationRefusal(outcome.reason)) return outcome
    await input.beforeRetry?.(outcome)
    outcome = await input.attempt()
  }
  return outcome
}

export type AgentChatDurableEnqueueResult =
  | { status: "admitted" }
  | { status: "refused"; reason: string }
  /** The answer was lost and the queue could not be read: it may hold the row. */
  | { status: "unknown" }

/**
 * THE DURABLE QUEUE DOOR, FOR A SENDER THAT HOLDS NO QUEUE VIEW (lot E, E2).
 *
 * An annotation or a Browser-panel ask sent while a run is going used to be
 * written as a row in this page's memory only: nobody ever sent it, and the
 * next queue snapshot erased it (`agentChatPreviewEvidencePrompt.ts`). It now
 * joins the server's queue through this door, under the same request identity
 * the composer's door uses (`buildQueueIntentIdempotencyKey("enqueue", …,
 * draft.id)`), so the same draft is always the same request wherever it comes
 * from.
 *
 * Every snapshot it obtains is published as an observation, so the queue on
 * screen shows the row at once. If the answer is lost, the queue can still
 * prove it took the same draft from its receipt, even after consuming the row.
 */
export async function enqueueAgentChatQueuedPromptDurably(input: {
  workspaceId: string
  conversationId: string
  draft: StudioChatRunPromptDraft
  priority?: "back" | "front"
  fetchImpl?: FetchLike
}): Promise<AgentChatDurableEnqueueResult> {
  const scope = { workspaceId: input.workspaceId, conversationId: input.conversationId }
  const observe = (snapshot: QueueAuthoritySnapshot | null) => {
    if (snapshot) publishAgentChatQueueSnapshotObservation({ ...scope, snapshot })
  }
  const read = async () => {
    const snapshot = await fetchQueueSnapshot({ ...scope, fetchImpl: input.fetchImpl }).catch(() => null)
    observe(snapshot)
    return snapshot
  }
  const first = await read()
  let expected: QueueAuthorityExpectation = first
    ? { queueGeneration: first.queueGeneration, sequence: first.sequence }
    : { queueGeneration: "pqg_0", sequence: 0 }
  const intent: QueueClientIntent = { kind: "enqueue", priority: input.priority ?? "back", payload: input.draft }
  const idempotencyKey = buildQueueIntentIdempotencyKey("enqueue", input.workspaceId, input.conversationId, input.draft.id)
  let outcome: QueueIntentOutcome | null = null
  try {
    outcome = await submitAgentChatQueueEnqueueWithStaleRetry({
      attempt: async () => {
        const answer = await submitQueueIntent({ ...scope, expected, intent, idempotencyKey, fetchImpl: input.fetchImpl })
        observe(answer.snapshot)
        return answer
      },
      beforeRetry: async (refused) => {
        const latest = refused.snapshot ?? await read()
        if (latest) expected = { queueGeneration: latest.queueGeneration, sequence: latest.sequence }
      },
    })
  } catch {
    outcome = null
  }
  if (outcome?.ok) return { status: "admitted" }
  if (outcome && (outcome.definite !== false || outcome.reason === "idempotency_conflict")) {
    return { status: "refused", reason: outcome.reason }
  }
  const evidence = await readAgentChatQueueEnqueueAfterLostResponse({
    ...scope, observedGeneration: expected.queueGeneration, enqueueReceiptKey: idempotencyKey,
    draftId: input.draft.id, fetchImpl: input.fetchImpl,
  })
  observe(evidence.snapshot)
  return { status: evidence.admitted ? "admitted" : "unknown" }
}

/**
 * One queued row handed to the running agent, decided by the BACKEND
 * authority (mandate 12.2). The renderer contributes the identities and
 * projects the snapshot that comes back; it never reserves, retracts or
 * re-queues the row itself, so navigating away cannot strand the operation.
 */
export type StudioQueuedSteerResult = {
  status: "delivered" | "refused" | "uncertain" | "needs_decision" | "discarded" | "unavailable"
  reason: string | null
  messageId: string | null
  createdAt: string | null
  body: string | null
}

export function resolveStudioQueuedSteerNotice(result: StudioQueuedSteerResult): {
  kind: "success" | "error"
  message: string
} {
  if (result.status === "delivered") {
    return { kind: "success", message: studioT("studio.core.queuedFollowUpSentToTheRunningAgent") }
  }
  if (result.status === "discarded") {
    return { kind: "success", message: studioT("studio.core.queuedFollowUpDiscarded") }
  }
  if (result.status === "uncertain") {
    // Never "it stays queued": it does not, and it must not be retried by
    // hand. The row is held until the provider's evidence resolves it.
    return { kind: "error", message: studioT("studio.queue.steerUncertain") }
  }
  if (result.status === "needs_decision") {
    return { kind: "error", message: studioT("studio.queue.steerNeedsDecision") }
  }
  return { kind: "error", message: studioT("studio.queue.steerFailed") }
}

export type StudioQueuedSteerAction = "steer" | "reconcile" | "resend" | "discard"

/** How often one unobserved delivery may be re-asked about while it stays unknown. */
export const STEER_RECONCILE_COOLDOWN_MS = 10_000
/**
 * 1.1.70.4 Astra #5: a reservation older than this was left by a send the app
 * did not live to settle (a crash or quit between sending and recording it).
 * A live send settles in seconds, so such a row is reconciled like `unknown`
 * instead of staying "sending" for ever.
 */
export const STEER_STALE_RESERVATION_MS = 60_000
/** Whether the page asks the authority to reconcile this Steer row now. */
export function agentChatSteerRowNeedsReconcile(
  delivery: { outcome: "reserved" | "unknown" | "unresolved"; reservedAt: string },
  nowMs: number,
): boolean {
  // `unresolved` is the person's to decide.
  if (delivery.outcome === "unknown") return true
  if (delivery.outcome !== "reserved") return false
  const reservedAt = Date.parse(delivery.reservedAt)
  return Number.isFinite(reservedAt) && nowMs - reservedAt >= STEER_STALE_RESERVATION_MS
}

/**
 * 1.1.73.10 (Maintainer, 23 Nov 2026): a message whose delivery nobody can confirm
 * (`delivery_unknown`) checks itself instead of waiting for the person. The
 * authority's `resend` first looks the message up by its id: if it arrived,
 * the row leaves the queue; if not, it is sent once, under the next delivery
 * id. Only a first delivery is resent this way; a resend that ends unknown
 * again stays the person's to decide, so the same words never go twice.
 */
export function agentChatSteerRowAutoResend(
  delivery: { outcome: "reserved" | "unknown" | "unresolved"; deliveryId: string },
): boolean {
  return delivery.outcome === "unresolved" && !/\.r\d+$/.test(delivery.deliveryId)
}

export async function submitQueuedSteerIntent(input: {
  workspaceId: string
  conversationId: string
  rowId: string
  runId: string
  action?: StudioQueuedSteerAction
  promptId?: string
  deliveryId?: string
  fetchImpl?: FetchLike
}): Promise<{ result: StudioQueuedSteerResult; snapshot: QueueAuthoritySnapshot | null }> {
  const response = await (input.fetchImpl || queueFetch)(agentMessageRoutes["runs.queuedSteer"].path, {
    method: agentMessageRoutes["runs.queuedSteer"].method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: input.action ?? "steer",
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      rowId: input.rowId,
      runId: input.runId,
      ...(input.promptId ? { promptId: input.promptId } : {}),
      ...(input.deliveryId ? { deliveryId: input.deliveryId } : {}),
    } satisfies AgentMessageRequests["runs.queuedSteer"]),
  })
  const payload = await response.json().catch(() => null) as {
    status?: unknown
    reason?: unknown
    messageId?: unknown
    createdAt?: unknown
    body?: unknown
    snapshot?: QueueAuthoritySnapshot
  } | null
  const status = payload?.status
  const known = status === "delivered" || status === "refused" || status === "uncertain" ||
    status === "needs_decision" || status === "discarded"
  return {
    result: {
      // Only a status the authority itself stated is trusted. A route that
      // refused before running the operation delivered nothing, so the row is
      // untouched: that is "unavailable", not a guess about the harness. A
      // transport failure never reaches here -- it throws, and the caller
      // reports uncertainty, because the operation may well have run.
      status: known ? status : "unavailable",
      reason: typeof payload?.reason === "string" ? payload.reason : null,
      messageId: typeof payload?.messageId === "string" ? payload.messageId : null,
      createdAt: typeof payload?.createdAt === "string" ? payload.createdAt : null,
      body: typeof payload?.body === "string" ? payload.body : null,
    },
    snapshot: payload?.snapshot ?? null,
  }
}

function parseQueueDispositionReceipt(value: unknown): QueueDispositionReceipt | null {
  if (!value || typeof value !== "object") return null
  const receipt = value as {
    kind?: unknown
    serverRunId?: unknown
    removedRowIds?: unknown
  }
  if (
    receipt.kind !== "conversation_cancelled" ||
    typeof receipt.serverRunId !== "string" ||
    !receipt.serverRunId.trim() ||
    !Array.isArray(receipt.removedRowIds) ||
    !receipt.removedRowIds.every((rowId) => typeof rowId === "string" && /^pqr_[A-Za-z0-9_-]+$/.test(rowId))
  ) return null
  return {
    kind: receipt.kind,
    serverRunId: receipt.serverRunId,
    removedRowIds: receipt.removedRowIds,
  }
}

export async function pauseAgentChatConversationQueue(input: {
  workspaceId: string
  conversationId: string
  fetchImpl?: FetchLike
  isCurrent?: () => boolean
}): Promise<QueueAuthoritySnapshot> {
  const assertCurrent = () => {
    if (input.isCurrent?.() === false) throw new DOMException("Queue pause scope changed", "AbortError")
  }
  // Lot E — E2 (decision 8): Stop throws this answer away, so the queue on
  // screen learns "paused" from the observation instead of from its next read.
  const paused = (snapshot: QueueAuthoritySnapshot) => {
    publishAgentChatQueueSnapshotObservation({ workspaceId: input.workspaceId, conversationId: input.conversationId, snapshot })
    return snapshot
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assertCurrent()
    const snapshot = await fetchQueueSnapshot(input)
    assertCurrent()
    if (!snapshot) throw new StudioContainerError("queue_pause_failed:snapshot_unavailable")
    // 1.1.70 review #13: messages already held after a failed run become the
    // person's own Stop; only a queue Stop already paused is left as it is.
    if (snapshot.dispatchPaused && snapshot.dispatchPauseReason === "stopped") return paused(snapshot)
    const outcome = await submitQueueIntent({
      ...input,
      expected: snapshot,
      intent: { kind: "pause" },
      idempotencyKey: buildQueueIntentIdempotencyKey("pause", input.workspaceId, input.conversationId,
        `${snapshot.queueGeneration}:${snapshot.sequence}`),
    })
    assertCurrent()
    if (outcome.ok) return paused(outcome.snapshot)
    if (!outcome.reason.startsWith("stale_")) throw new StudioContainerError(`queue_pause_failed:${outcome.reason}`)
  }
  throw new StudioContainerError("queue_pause_failed:concurrent_changes")
}

export async function cancelAgentChatConversationQueueForRun(input: {
  workspaceId: string
  conversationId: string
  serverRunId: string
  serverRunKind: QueueServerRunKind
  expected: QueueAuthorityExpectation | null
  applySnapshot: (snapshot: QueueAuthoritySnapshot) => void
  fetchImpl?: FetchLike
}): Promise<QueueDispositionReceipt | null> {
  try {
    const serverRunId = input.serverRunId.trim()
    if (!serverRunId || !input.expected) return null
    const outcome = await submitQueueIntent({
      ...input,
      expected: input.expected,
      intent: {
        kind: "cancel_conversation",
        serverRunId,
        serverRunKind: input.serverRunKind,
      },
      idempotencyKey: buildQueueIntentIdempotencyKey(
        "cancel_conversation",
        input.workspaceId,
        input.conversationId,
        `${input.serverRunKind}:${serverRunId}`,
      ),
    })
    if (
      !outcome.ok ||
      outcome.disposition?.kind !== "conversation_cancelled" ||
      outcome.disposition.serverRunId !== serverRunId ||
      outcome.snapshot.rows.length !== 0 ||
      outcome.snapshot.claims.length !== 0
    ) return null
    input.applySnapshot(outcome.snapshot)
    publishAgentChatQueueSnapshotObservation({ workspaceId: input.workspaceId, conversationId: input.conversationId, snapshot: outcome.snapshot })
    return outcome.disposition
  } catch {
    return null
  }
}

export function findAgentChatRecoverableServerRun(
  snapshot: QueueAuthoritySnapshot,
  options: { locallyInFlightClaim?: AgentChatQueueHeadClaim | null } = {},
): {
  claim: AgentChatQueueHeadClaim
  draft: StudioChatRunPromptDraft
  serverRunId: string
  serverRunKind: QueueServerRunKind
} | null {
  const started = snapshot.claims.find((claim) =>
    claim.delivery.startedAt !== null &&
    typeof claim.delivery.serverRunId === "string" &&
    claim.delivery.serverRunId.trim() &&
    claim.delivery.serverRunKind !== null,
  )
  if (!started || !started.delivery.serverRunId || !started.delivery.serverRunKind) return null
  if (!isAgentChatRunQueuePayload(started.payload)) return null
  const locallyInFlightClaim = options.locallyInFlightClaim
  if (
    locallyInFlightClaim &&
    locallyInFlightClaim.rowId === started.rowId &&
    locallyInFlightClaim.claimantId === started.delivery.claimantId &&
    locallyInFlightClaim.claimId === started.delivery.claimId &&
    locallyInFlightClaim.snapshotSha256 === started.snapshotSha256
  ) {
    return null
  }
  return {
    claim: {
      rowId: started.rowId,
      claimantId: started.delivery.claimantId,
      claimId: started.delivery.claimId,
      snapshotSha256: started.snapshotSha256,
    },
    draft: started.payload,
    serverRunId: started.delivery.serverRunId.trim(),
    serverRunKind: started.delivery.serverRunKind,
  }
}

const QUEUE_CLAIMANT_SESSION_KEY = "codevalanche.promptQueue.claimant.v1"
const QUEUE_CLAIMANT_ID_PATTERN = /^pqc_[A-Za-z0-9_-]{8,200}$/

function readStoredQueueClaimantId() {
  try {
    const claimantId = globalThis.sessionStorage?.getItem(QUEUE_CLAIMANT_SESSION_KEY)
    return claimantId && QUEUE_CLAIMANT_ID_PATTERN.test(claimantId) ? claimantId : null
  } catch {
    return null
  }
}

function storeQueueClaimantId(claimantId: string) {
  try {
    globalThis.sessionStorage?.setItem(QUEUE_CLAIMANT_SESSION_KEY, claimantId)
  } catch {
    // A storage-denied renderer retains only its current in-memory identity.
  }
}

function getQueueClaimantId() {
  const scope = globalThis as typeof globalThis & { __codevalanchePromptQueueClaimantId?: string }
  if (
    scope.__codevalanchePromptQueueClaimantId &&
    QUEUE_CLAIMANT_ID_PATTERN.test(scope.__codevalanchePromptQueueClaimantId)
  ) {
    return scope.__codevalanchePromptQueueClaimantId
  }
  scope.__codevalanchePromptQueueClaimantId =
    readStoredQueueClaimantId() ?? `pqc_${globalThis.crypto.randomUUID()}`
  storeQueueClaimantId(scope.__codevalanchePromptQueueClaimantId)
  return scope.__codevalanchePromptQueueClaimantId
}

export type AgentChatQueueHeadClaim = {
  rowId: string
  claimantId: string
  claimId: string
  snapshotSha256: string
}

function findOwnedAgentChatQueueClaim(
  snapshot: QueueAuthoritySnapshot,
  input: {
    draftId: string
    claimantId: string
    rowId?: string
    claimId?: string
  },
): AgentChatQueueHeadClaim | null {
  const claim = snapshot.claims.find((candidate) =>
    candidate.payload.id === input.draftId &&
    candidate.delivery.claimantId === input.claimantId &&
    (input.rowId === undefined || candidate.rowId === input.rowId) &&
    (input.claimId === undefined || candidate.delivery.claimId === input.claimId),
  )
  return claim ? {
    rowId: claim.rowId,
    claimantId: claim.delivery.claimantId,
    claimId: claim.delivery.claimId,
    snapshotSha256: claim.snapshotSha256,
  } : null
}

// Runs can complete for a background conversation while the visible hook is
// scoped to another one. Claim through an explicit scope, then project the
// returned snapshot into that same conversation.
export async function claimAgentChatQueueHeadForRun(input: {
  workspaceId: string
  conversationId: string
  draft: StudioChatRunPromptDraft
  applySnapshot: (snapshot: QueueAuthoritySnapshot) => void
  fetchImpl?: FetchLike
}): Promise<AgentChatQueueHeadClaim | null> {
  const capturedDraft = structuredClone(input.draft)
  let attemptedClaim: { rowId: string; claimId: string; generation: string } | null = null
  const executionBinding = (draft: StudioChatRunPromptDraft) => canonicalizeCodevalancheAgentPersistedJson({
        executionContext: draft.executionContext ?? null,
        queuePayloadVersion: draft.queuePayloadVersion,
        nativePermission: draft.nativePermission,
        conversationId: draft.conversationId,
        nativeParameterBindingKey: draft.nativeParameterBindingKey,
        references: draft.references,
        body: draft.body,
        displayBody: draft.displayBody ?? draft.body,
        createdAt: draft.createdAt,
        workspaceRevision: draft.workspaceRevision ?? null,
        modelId: draft.modelId,
        modelChoice: draft.modelChoice ?? null,
        reasoningEffort: draft.reasoningEffort ?? null,
        nativeParameter: draft.nativeParameter ?? null,
        mode: draft.mode,
        attachmentBatchId: draft.attachmentBatchId ?? null,
        attachmentIds: draft.attachments.filter((attachment) => attachment.status === "ready" && attachment.id)
          .map((attachment) => attachment.id),
      })
  try {
    let snapshot = await fetchQueueSnapshot(input)
    if (!isAgentChatRunQueuePayload(capturedDraft)) { if (snapshot) input.applySnapshot(snapshot); return null }
    const claimantId = getQueueClaimantId()
    const durableClaim = snapshot && findOwnedAgentChatQueueClaim(snapshot, {
      draftId: capturedDraft.id,
      claimantId,
    })
    if (snapshot && durableClaim) {
      input.applySnapshot(snapshot)
      // Recovery may find an owned claim after the local drain restamped or
      // edited its draft. Ownership alone does not authorize those new bytes.
      // Refuse reuse; an owned (possibly started) claim must not be rebased.
      const claimedPayload = snapshot.claims.find((row) => row.rowId === durableClaim.rowId)?.payload
      if (!claimedPayload || !isAgentChatRunQueuePayload(claimedPayload) || executionBinding(capturedDraft) !== executionBinding(claimedPayload)) return null
      return durableClaim
    }
    let head = snapshot?.rows.find(row => isAgentChatRunQueuePayload(row.payload))
    if (!snapshot || !head || head.payload.id !== capturedDraft.id) return null
    if (!isAgentChatRunQueuePayload(head.payload)) { input.applySnapshot(snapshot); return null }
    // Only the requested workspace revision may differ before a rebase. Reject
    // every other execution change before the first durable edit, not just claim.
    if (executionBinding(head.payload) !== executionBinding({
      ...capturedDraft, workspaceRevision: head.payload.workspaceRevision,
    })) return null
    const targetWorkspaceRevision = capturedDraft.workspaceRevision?.trim()
    if (targetWorkspaceRevision && head.payload.workspaceRevision !== targetWorkspaceRevision) {
      const rebaseIntent = {
        kind: "edit" as const,
        rowId: head.rowId,
        expectedRowRevision: head.revision,
        payload: { ...head.payload, workspaceRevision: targetWorkspaceRevision },
      }
      let rebasedSnapshot: QueueAuthoritySnapshot | null = null
      try {
        const rebase = await submitQueueIntent({
          ...input,
          expected: { queueGeneration: snapshot.queueGeneration, sequence: snapshot.sequence },
          intent: rebaseIntent,
          idempotencyKey: buildQueueIntentIdempotencyKey("rebase", input.workspaceId,
            input.conversationId, `${head.rowId}:${head.revision}:${targetWorkspaceRevision}`),
        })
        rebasedSnapshot = rebase.snapshot
      } catch {
        // The edit can commit while its response is lost. Re-read durable
        // truth and continue only if the exact requested rebase is visible.
        rebasedSnapshot = await fetchQueueSnapshot(input).catch(() => null)
      }
      const rebasedHead = rebasedSnapshot?.rows.find(row => isAgentChatRunQueuePayload(row.payload))
      if (
        !rebasedSnapshot ||
        !rebasedHead ||
        !isAgentChatRunQueuePayload(rebasedHead.payload) ||
        rebasedHead.rowId !== head.rowId ||
        rebasedHead.payload.id !== capturedDraft.id ||
        rebasedHead.payload.workspaceRevision !== targetWorkspaceRevision
      ) return null
      snapshot = rebasedSnapshot
      head = rebasedHead
      input.applySnapshot(snapshot)
    }
    if (!isAgentChatRunQueuePayload(head.payload) || executionBinding(head.payload) !== executionBinding(capturedDraft)) return null
    const claimId = `pqc_${hashLite(`${input.workspaceId}${input.conversationId}${head.rowId}${claimantId}`)}`
    attemptedClaim = { rowId: head.rowId, claimId, generation: snapshot.queueGeneration }
    const outcome = await submitQueueIntent({
      ...input,
      expected: { queueGeneration: snapshot.queueGeneration, sequence: snapshot.sequence },
      intent: { kind: "claim", rowId: head.rowId, claimantId, claimId },
      idempotencyKey: buildQueueIntentIdempotencyKey(
        "claim",
        input.workspaceId,
        input.conversationId,
        `${head.rowId}:${claimantId}`,
      ),
    })
    if (outcome.snapshot) input.applySnapshot(outcome.snapshot)
    if (!outcome.ok) return null
    const acceptedPayload = outcome.snapshot.claims.find(row => row.rowId === head.rowId)?.payload
    if (outcome.snapshot.queueGeneration !== attemptedClaim.generation || !acceptedPayload || !isAgentChatRunQueuePayload(acceptedPayload) ||
      executionBinding(acceptedPayload) !== executionBinding(capturedDraft)) return null
    return findOwnedAgentChatQueueClaim(outcome.snapshot, {
      draftId: capturedDraft.id,
      claimantId,
      rowId: head.rowId,
      claimId,
    })
  } catch {
    const snapshot = await fetchQueueSnapshot(input).catch(() => null)
    if (!snapshot || !attemptedClaim || snapshot.queueGeneration !== attemptedClaim.generation) return null
    const claim = findOwnedAgentChatQueueClaim(snapshot, {
      draftId: capturedDraft.id,
      claimantId: getQueueClaimantId(),
      rowId: attemptedClaim.rowId,
      claimId: attemptedClaim.claimId,
    })
    const claimedPayload = snapshot.claims.find(row => row.rowId === claim?.rowId)?.payload
    if (!claim || !claimedPayload || !isAgentChatRunQueuePayload(claimedPayload) || executionBinding(claimedPayload) !== executionBinding(capturedDraft)) return null
    input.applySnapshot(snapshot)
    return claim
  }
}

export async function renewAgentChatQueueHeadClaim(input: {
  workspaceId: string
  conversationId: string
  claim: AgentChatQueueHeadClaim
  renewalRequestId: string
  applySnapshot: (snapshot: QueueAuthoritySnapshot) => void
  fetchImpl?: FetchLike
}): Promise<boolean> {
  try {
    const renewalRequestId = input.renewalRequestId.trim()
    if (!renewalRequestId) return false
    const snapshot = await fetchQueueSnapshot(input)
    if (!snapshot) return false
    const stillOwned = snapshot.claims.some((candidate) =>
      candidate.rowId === input.claim.rowId &&
      candidate.snapshotSha256 === input.claim.snapshotSha256 &&
      candidate.delivery.claimantId === input.claim.claimantId &&
      candidate.delivery.claimId === input.claim.claimId &&
      candidate.delivery.startedAt === null,
    )
    if (!stillOwned) return false
    const outcome = await submitQueueIntent({
      ...input,
      expected: { queueGeneration: snapshot.queueGeneration, sequence: snapshot.sequence },
      intent: { kind: "renew_claim", ...input.claim },
      idempotencyKey: buildQueueIntentIdempotencyKey(
        "renew_claim",
        input.workspaceId,
        input.conversationId,
        `${input.claim.rowId}:${input.claim.claimId}:${renewalRequestId}`,
      ),
    })
    if (outcome.snapshot) input.applySnapshot(outcome.snapshot)
    return outcome.ok
  } catch {
    return false
  }
}

export async function settleAgentChatQueueHeadClaim(input: {
  workspaceId: string
  conversationId: string
  claim: AgentChatQueueHeadClaim
  applySnapshot: (snapshot: QueueAuthoritySnapshot) => void
  fetchImpl?: FetchLike
} & (
  | { action: "start_claim"; serverRunId: string; serverRunKind: QueueServerRunKind }
  | { action: "release_claim"; serverRunId?: string }
  | {
      action: "rebind_claim"
      pausedRunId: string
      previousServerRunId: string
      resumeAttemptId: string
      serverRunId: string
      serverRunKind: "agent_loop"
    }
  | { action: "complete_claim"; serverRunId: string }
)): Promise<boolean> {
  try {
    const snapshot = await fetchQueueSnapshot(input)
    if (!snapshot) return false
    if (
      (input.action === "start_claim" ||
        input.action === "complete_claim" ||
        input.action === "rebind_claim") &&
      !input.serverRunId.trim()
    ) return false
    if (input.action === "rebind_claim" && (
      !input.pausedRunId.trim() ||
      !input.previousServerRunId.trim() ||
      !input.resumeAttemptId.trim()
    )) return false
    if (input.action === "release_claim" && input.serverRunId !== undefined && !input.serverRunId.trim()) return false
    const outcome = await submitQueueIntent({
      ...input,
      expected: { queueGeneration: snapshot.queueGeneration, sequence: snapshot.sequence },
      intent: input.action === "start_claim"
        ? {
            kind: "start_claim",
            ...input.claim,
            serverRunId: input.serverRunId.trim(),
            serverRunKind: input.serverRunKind,
          }
        : input.action === "rebind_claim"
          ? {
              kind: "rebind_claim",
              ...input.claim,
              pausedRunId: input.pausedRunId.trim(),
              previousServerRunId: input.previousServerRunId.trim(),
              resumeAttemptId: input.resumeAttemptId.trim(),
              serverRunId: input.serverRunId.trim(),
              serverRunKind: input.serverRunKind,
            }
        : input.action === "complete_claim"
          ? { kind: "complete_claim", ...input.claim, serverRunId: input.serverRunId.trim() }
          : {
            kind: input.action,
            ...input.claim,
            ...(input.serverRunId ? { serverRunId: input.serverRunId.trim() } : {}),
          },
      // A settlement is keyed exactly as the server keys the one it makes at
      // the run's own end (lane L2-A, item 7): whichever arrives second is a
      // replay of the first, never a second settlement and never a refusal.
      idempotencyKey: input.action === "complete_claim" || input.action === "release_claim"
        ? buildWorkspacePromptQueueClaimSettlementIdempotencyKey({
            kind: input.action,
            workspaceId: input.workspaceId,
            conversationId: input.conversationId,
            rowId: input.claim.rowId,
            claimId: input.claim.claimId,
          })
        : buildQueueIntentIdempotencyKey(
            input.action,
            input.workspaceId,
            input.conversationId,
            `${input.claim.rowId}:${input.claim.claimId}`,
          ),
    })
    if (outcome.snapshot) {
      input.applySnapshot(outcome.snapshot)
      // Lot E — E2 (decision 8): the settlement's answer reaches the queue on
      // screen through its ordering rule now, not at its next read.
      publishAgentChatQueueSnapshotObservation({ workspaceId: input.workspaceId, conversationId: input.conversationId, snapshot: outcome.snapshot })
    }
    return outcome.ok
  } catch {
    return false
  }
}

export type LegacyQueueMigrationDecision =
  | { action: "none" }
  | { action: "import" }
  | { action: "clear_legacy" }
  | { action: "conflict" }

export function decideLegacyQueueMigration(input: {
  serverRowCount: number
  serverMigration: QueueAuthoritySnapshot["migration"]
  legacyPrompts: readonly unknown[]
}): LegacyQueueMigrationDecision {
  if (input.legacyPrompts.length === 0) {
    return { action: "none" }
  }
  if (input.serverRowCount === 0 && !input.serverMigration) {
    return { action: "import" }
  }
  if (input.serverMigration) {
    // The server already completed a one-shot import; lingering legacy copies
    // are duplicates of that lineage and are safe to clear locally.
    return { action: "clear_legacy" }
  }
  // Both sides carry rows and no import receipt explains the server state:
  // never merge silently — the user resolves it explicitly.
  return { action: "conflict" }
}

/**
 * The ONE rule that decides whether a queue snapshot may be published.
 *
 * A snapshot is not news because it arrived late. Polls, explicit refreshes and
 * the snapshots that come back on mutation responses all fetch the SAME
 * authority independently, so a read issued before an accepted write can land
 * after it -- and replacing the projection unconditionally made that accepted
 * write disappear from the screen and roll the CAS expectation back to the
 * sequence the server had already consumed (mandate 14.5).
 *
 * `sequence` is the document's own counter and `workspacePromptQueue.ts` sets
 * `next.sequence = document.sequence + 1` on EVERY applied intent -- including
 * the two that rotate the generation, `clear` and `cancel_conversation`. So:
 *
 *  - within one generation the sequence may advance or repeat, never regress;
 *  - a different generation is a legitimate rotation only when the document
 *    advanced with it, which is the only way the server mints one;
 *  - anything else is an older read of the same lineage and is refused.
 *
 * Generations are random UUIDs and carry no order of their own, which is why
 * the decision is made on the sequence and the generation is compared for
 * identity only. The scope fences (workspace/conversation/authority) are a
 * separate, earlier gate: this rule never sees another scope's snapshot.
 */
export type QueueSnapshotPublishDecision =
  | { published: true; reason: "first" | "advanced" | "repeated_sequence" | "generation_advanced" }
  | { published: false; reason: "superseded_sequence" | "superseded_generation" }

export function decideAgentChatQueueSnapshotPublish(input: {
  published: QueueAuthorityExpectation | null
  incoming: QueueAuthorityExpectation
}): QueueSnapshotPublishDecision {
  const { published, incoming } = input
  if (!published) return { published: true, reason: "first" }
  if (published.queueGeneration === incoming.queueGeneration) {
    if (incoming.sequence > published.sequence) return { published: true, reason: "advanced" }
    // The same sequence is the same committed document: a re-read, a replayed
    // idempotent response, or a field the server changed without consuming a
    // sequence. Applying it again is idempotent; refusing it would drop those.
    if (incoming.sequence === published.sequence) return { published: true, reason: "repeated_sequence" }
    return { published: false, reason: "superseded_sequence" }
  }
  if (incoming.sequence > published.sequence) return { published: true, reason: "generation_advanced" }
  return { published: false, reason: "superseded_generation" }
}

export type QueueSnapshotPublishResult = "published" | "superseded" | "out_of_scope" | "no_snapshot"

/**
 * The published queue state, and the only writer of it.
 *
 * It owns the three things a stale snapshot used to be able to rewrite: the
 * snapshot the renderer last saw, the CAS expectation the next intent carries,
 * and the prompt-id -> row identity map every row-addressed intent resolves
 * through. They move together or not at all.
 */
export function createAgentChatQueueSnapshotPublisher() {
  let publishedSnapshot: QueueAuthoritySnapshot | null = null
  let expectation: QueueAuthorityExpectation | null = null
  let rows = new Map<string, { rowId: string; revision: number }>()
  return {
    publishedSnapshot: () => publishedSnapshot,
    expectation: () => expectation,
    rows: () => rows,
    /** A new conversation or a new account starts from its own floor. */
    reset() {
      publishedSnapshot = null
      expectation = null
      rows = new Map()
    },
    publish(snapshot: QueueAuthoritySnapshot): QueueSnapshotPublishDecision {
      const decision = decideAgentChatQueueSnapshotPublish({
        published: expectation,
        incoming: { queueGeneration: snapshot.queueGeneration, sequence: snapshot.sequence },
      })
      if (!decision.published) return decision
      publishedSnapshot = snapshot
      expectation = { queueGeneration: snapshot.queueGeneration, sequence: snapshot.sequence }
      rows = new Map([...snapshot.rows, ...(snapshot.claims ?? []).filter(row => !isAgentChatRunQueuePayload(row.payload)),
        ...(snapshot.steering ?? []).filter(row => !isAgentChatRunQueuePayload(row.payload))].map((row) => [
        row.payload.id,
        { rowId: row.rowId, revision: row.revision },
      ]))
      return decision
    },
  }
}

// --- React hook: the container's single bridge to the authority lives in
// `agentChatQueueAuthorityHook.ts`. It imports this client; this client no longer
// re-exports it (28 Nov 2026), which was the last import cycle of the product.

export type AgentChatQueueAuthority = {
  refresh(): Promise<void>
  applyObservedSnapshot(snapshot: QueueAuthoritySnapshot): QueueSnapshotPublishResult
  pause(): Promise<boolean>
  resume(): Promise<boolean>
  /** 1.1.70 review #14: held messages after a failed run; a later Stop wins. */
  resumeHeld(): Promise<boolean>
  captureExpectation(): QueueAuthorityExpectation | null
  enqueue(draft: StudioChatRunPromptDraft, priority: "back" | "front"): Promise<boolean>
  editByPromptId(promptId: string, draft: StudioChatRunPromptDraft): Promise<AgentChatQueueEditResult>
  removeByPromptId(promptId: string): Promise<boolean>
  promoteByPromptId(promptId: string): Promise<boolean>
  retryByPromptId(promptId: string, previousFailureRowId?: string): Promise<boolean>
  moveByPromptId(promptId: string, targetIndex: number): Promise<boolean>
  clear(): Promise<void>
  steerQueuedPromptByPromptId(promptId: string, runId: string): Promise<StudioQueuedSteerResult>
  /** The user's decision on an exhausted delivery, by the prompt id of its row. */
  resendQueuedSteerByPromptId(promptId: string): Promise<StudioQueuedSteerResult>
  discardQueuedSteerByPromptId(promptId: string): Promise<StudioQueuedSteerResult>
  claimHeadForSend(draft: StudioChatRunPromptDraft): Promise<boolean>
  importLegacy(rows: StudioChatPromptDraft[]): Promise<boolean>
}

export type AgentChatQueueAuthorityScope = {
  workspaceId: string
  conversationId: string
  authorityKey: string
}

export function isAgentChatQueueAuthorityScopeCurrent(
  captured: AgentChatQueueAuthorityScope,
  current: AgentChatQueueAuthorityScope,
) {
  return captured.workspaceId === current.workspaceId &&
    captured.conversationId === current.conversationId &&
    captured.authorityKey === current.authorityKey
}

export async function runAgentChatQueueScopeFencedContinuation<T>(input: {
  capturedScope?: AgentChatQueueAuthorityScope
  readCurrentScope: () => AgentChatQueueAuthorityScope
  prepare: (scope: AgentChatQueueAuthorityScope) => Promise<void>
  continueInScope: (scope: AgentChatQueueAuthorityScope) => Promise<T>
}): Promise<
  | { status: "stale" }
  | { status: "continued"; scope: AgentChatQueueAuthorityScope; value: T }
> {
  const capturedScope = { ...(input.capturedScope ?? input.readCurrentScope()) }
  await input.prepare(capturedScope)
  if (!isAgentChatQueueAuthorityScopeCurrent(capturedScope, input.readCurrentScope())) {
    return { status: "stale" }
  }
  return {
    status: "continued",
    scope: capturedScope,
    value: await input.continueInScope(capturedScope),
  }
}

/**
 * The reason a queue intent could not be sent because the conversation it was
 * aimed at was still moving. Reported, never silent: the composer's notice has
 * to be able to tell the user the truth, and a bare `false` told it nothing.
 * The `stale_` spelling is deliberate — this IS the stale-scope family, and the
 * existing refusal notice already reads that prefix.
 */
export const AGENT_CHAT_QUEUE_SCOPE_UNSETTLED_REFUSAL = "stale_authority_queue_scope_unsettled"

/**
 * WAIT FOR THE SCOPE TO STOP MOVING.
 *
 * The authority's scope changes during a render, so nothing can be subscribed
 * to: this asks, and keeps asking, until two consecutive reads agree. That is
 * "settled" — not "correct", which only the fence downstream can decide.
 *
 * Bounded by a deadline, and `null` when the deadline passes with the scope
 * still moving, so a caller waits for a moment and never for ever.
 */
export async function awaitAgentChatQueueAuthorityScopeSettled(input: {
  readCurrentScope: () => AgentChatQueueAuthorityScope
  timeoutMs?: number
  pollMs?: number
  wait?: (delayMs: number) => Promise<void>
  now?: () => number
}): Promise<AgentChatQueueAuthorityScope | null> {
  const timeoutMs = input.timeoutMs ?? 2_000
  const pollMs = input.pollMs ?? 25
  const now = input.now ?? Date.now
  const wait = input.wait ?? ((delayMs: number) => new Promise<void>((resolve) => { setTimeout(resolve, delayMs) }))
  const deadline = now() + timeoutMs
  let previous = { ...input.readCurrentScope() }
  while (now() < deadline) {
    await wait(pollMs)
    const current = { ...input.readCurrentScope() }
    if (isAgentChatQueueAuthorityScopeCurrent(previous, current)) return current
    previous = current
  }
  return null
}

/**
 * THE SEND THAT ARRIVES WHILE THE CONVERSATION IS STILL BEING CREATED.
 *
 * A first message in a new conversation starts its run and materializes the
 * draft conversation into a real one, so for a moment the authority's scope
 * moves from `draft-new` to `cwc_idem_…`. A follow-up typed inside that window
 * was captured against the OLD scope, the fence saw the new one and refused —
 * before `continueInScope` had posted anything. The sidecar therefore saw no
 * request at all, and the caller got a bare `false`. The message was lost
 * (lane H99's finding, 22 Sep 2026).
 *
 * The fence is right: a request must never be posted into a scope that is no
 * longer the user's. What was missing is the second half — waiting for the
 * scope to settle and then doing the work where it actually belongs.
 *
 * EXACTLY ONCE, BY CONSTRUCTION. `runAgentChatQueueScopeFencedContinuation`
 * returns `stale` only from the check it makes BEFORE calling
 * `continueInScope`, so a retry can only follow an attempt that posted nothing.
 * There is no second attempt after a request has been made.
 */
export async function runAgentChatQueueScopeSettlingContinuation<T>(input: {
  /** The fenced attempt the caller already made. It is the only one that may have posted. */
  first: { status: "stale" } | { status: "continued"; scope: AgentChatQueueAuthorityScope; value: T }
  readCurrentScope: () => AgentChatQueueAuthorityScope
  prepare: (scope: AgentChatQueueAuthorityScope) => Promise<void>
  continueInScope: (scope: AgentChatQueueAuthorityScope) => Promise<T>
  settleTimeoutMs?: number
  settlePollMs?: number
  wait?: (delayMs: number) => Promise<void>
  now?: () => number
}): Promise<
  | { status: "stale"; settled: boolean }
  | { status: "continued"; scope: AgentChatQueueAuthorityScope; value: T; retried: boolean }
> {
  const first = input.first
  if (first.status === "continued") return { ...first, retried: false }
  const settled = await awaitAgentChatQueueAuthorityScopeSettled({
    readCurrentScope: input.readCurrentScope,
    timeoutMs: input.settleTimeoutMs,
    pollMs: input.settlePollMs,
    wait: input.wait,
    now: input.now,
  })
  if (!settled) return { status: "stale", settled: false }
  const second = await runAgentChatQueueScopeFencedContinuation({
    capturedScope: settled,
    readCurrentScope: input.readCurrentScope,
    prepare: input.prepare,
    continueInScope: input.continueInScope,
  })
  if (second.status === "continued") return { ...second, retried: true }
  return { status: "stale", settled: true }
}

/**
 * THE QUEUE'S SAFETY-NET READ (lot E, E2 — decision 8).
 *
 * The queue view re-read itself every 2.5 s while any row or claim existed,
 * through a `setTimeout` chain the Studio's 5 s poll law could not see. What
 * moves the queue is known in this window and now triggers a read at once:
 * the answers to its own intents, a settlement or a pause made elsewhere in
 * the window (snapshot observations), a run starting or ending in the
 * conversation (`agentChatRunBoundarySignal.ts`), the window coming back.
 * What is left is a fallback for what nothing here sees (a phone, another
 * window): at most one read every 5 s, and only while there is something the
 * server can move — rows, claims, a Steer delivery on its way. None otherwise.
 */
export const AGENT_CHAT_QUEUE_FALLBACK_POLL_MS = 5_000

/**
 * When a run ends, the server settles it and starts the next queued row a
 * moment later (`codevalancheDesktopPromptQueueSettleWake.ts`). The read taken
 * at the end is usually too early to see that start, so ONE more read follows
 * — only when rows still wait with nothing claimed, and never re-armed by
 * itself. One read per run end, not a poll.
 */
export const AGENT_CHAT_QUEUE_RUN_END_SECOND_READ_MS = 1_500

export function needsQueuePolling(snapshot: QueueAuthoritySnapshot | null): boolean {
  return snapshot === null || snapshot.rows.length > 0 || snapshot.claims.length > 0 ||
    // A Steer delivery on its way is the server's to settle; an `unknown` one
    // is reconciled only when a snapshot is published. An `unresolved` one
    // waits for the person, not for the server.
    (snapshot.steering ?? []).some((row) => row.delivery.outcome !== "unresolved")
}

export function createQueuePollingController(input: {
  read: () => Promise<QueueAuthoritySnapshot | null>
  onSnapshot: (snapshot: QueueAuthoritySnapshot) => boolean | void
  /** A test seam; never below `AGENT_CHAT_QUEUE_FALLBACK_POLL_MS`. */
  intervalMs?: number
  setTimeoutImpl?: (callback: () => void | Promise<void>, delayMs: number) => unknown
  clearTimeoutImpl?: (handle: unknown) => void
}) {
  const intervalMs = Math.max(AGENT_CHAT_QUEUE_FALLBACK_POLL_MS, input.intervalMs ?? AGENT_CHAT_QUEUE_FALLBACK_POLL_MS)
  const setTimeoutImpl = input.setTimeoutImpl
    ?? ((callback: () => void | Promise<void>, delayMs: number) =>
      globalThis.setTimeout(() => { void callback() }, delayMs))
  const clearTimeoutImpl = input.clearTimeoutImpl
    ?? ((handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>))
  let running = false
  let generation = 0
  let timeout: unknown = null
  let inFlight: Promise<void> | null = null

  const clearScheduledRefresh = () => {
    if (timeout === null) return
    clearTimeoutImpl(timeout)
    timeout = null
  }
  const scheduleRefresh = () => {
    clearScheduledRefresh()
    if (!running) return
    timeout = setTimeoutImpl(() => {
      timeout = null
      return refresh()
    }, intervalMs)
  }
  const observe = (snapshot: QueueAuthoritySnapshot) => {
    if (!running) return
    clearScheduledRefresh()
    if (needsQueuePolling(snapshot)) scheduleRefresh()
  }
  const refresh = () => {
    clearScheduledRefresh()
    if (!running) return Promise.resolve()
    if (inFlight) return inFlight
    const expectedGeneration = generation
    let current!: Promise<void>
    current = Promise.resolve()
      .then(input.read)
      .then((snapshot) => {
        if (!running || generation !== expectedGeneration) return
        if (snapshot === null) {
          scheduleRefresh()
          return
        }
        if (input.onSnapshot(snapshot) === false) return
        observe(snapshot)
      })
      .catch(() => {
        if (running && generation === expectedGeneration) scheduleRefresh()
      })
      .finally(() => {
        if (inFlight === current) inFlight = null
      })
    inFlight = current
    return current
  }

  return {
    start() {
      if (running) return inFlight ?? Promise.resolve()
      running = true
      generation += 1
      return refresh()
    },
    refresh,
    observe,
    stop() {
      running = false
      generation += 1
      clearScheduledRefresh()
      inFlight = null
    },
  }
}

/**
 * THE QUEUE'S REAL TRIGGERS (lot E, E2 — decision 8): the reads that replace
 * the 2.5 s chain, each asked for by an event.
 *
 *  - a wake: the window was raised, shown again, restored or back online — the
 *    Studio's ONE coalesced wake signal (`codevalancheWakeSignal.ts`), so a
 *    resume that delivers several of those events reads the queue once, inside
 *    the signal's ceiling on concurrent wake work. RETIRED HERE: the queue's
 *    own raw `focus` listener;
 *  - a run starts in this conversation (its row moves to Sending / Sent);
 *  - a run ends in this conversation — and, while rows still wait with nothing
 *    claimed, ONE more read `AGENT_CHAT_QUEUE_RUN_END_SECOND_READ_MS` later,
 *    for the row the server starts a moment after.
 *
 * Returns the disposer. Pure wiring over injectable sources, so it runs in a
 * test without a DOM.
 */
export function startAgentChatQueueRefreshTriggers(input: {
  /** `${workspaceId}:${conversationId}` — the chat container's conversation key. */
  conversationKey: string
  refresh: () => Promise<void>
  /** Rows wait and nothing is claimed: the server is about to start the next row. */
  waitsUnclaimed: () => boolean
  /** Defaults to the Studio's coalesced wake signal. */
  subscribeWake?: (listener: () => unknown) => () => void
  schedule?: (callback: () => void | Promise<void>, delayMs: number) => unknown
  cancel?: (handle: unknown) => void
}): () => void {
  const subscribeWake = input.subscribeWake
    ?? ((listener: () => unknown) => subscribeToCodevalancheWake(() => listener()))
  const schedule = input.schedule
    ?? ((callback: () => void | Promise<void>, delayMs: number) =>
      globalThis.setTimeout(() => { void callback() }, delayMs))
  const cancel = input.cancel
    ?? ((handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>))
  let disposed = false
  let secondRead: unknown = null
  const cancelSecondRead = () => {
    if (secondRead === null) return
    cancel(secondRead)
    secondRead = null
  }
  const readNow = (): Promise<void> => (disposed ? Promise.resolve() : input.refresh().catch(() => undefined))
  // The returned read holds its wake slot until it settles.
  const stopWake = subscribeWake(() => readNow())
  const stopRunBoundaries = subscribeAgentChatRunBoundary(input.conversationKey, (boundary) => {
    const read = readNow()
    if (!boundary.settled) return
    void read.then(() => {
      if (disposed || !input.waitsUnclaimed()) return
      cancelSecondRead()
      secondRead = schedule(() => {
        secondRead = null
        return readNow()
      }, AGENT_CHAT_QUEUE_RUN_END_SECOND_READ_MS)
    })
  })
  return () => {
    disposed = true
    cancelSecondRead()
    stopWake()
    stopRunBoundaries()
  }
}

export function resolveAgentChatQueueDraftTransfer(input: {
  snapshot: QueueAuthoritySnapshot
  capturedScope: AgentChatQueueAuthorityScope
  currentScope: AgentChatQueueAuthorityScope
  observedGeneration?: string
}) {
  const { snapshot, capturedScope, currentScope, observedGeneration } = input
  const transfer = snapshot.draftTransfer
  if (!isAgentChatQueueAuthorityScopeCurrent(capturedScope, currentScope) || capturedScope.conversationId !== "draft-new" ||
    snapshot.workspaceId !== capturedScope.workspaceId || snapshot.conversationId !== capturedScope.conversationId ||
    !transfer || transfer.sourceGeneration !== observedGeneration || !/^cwc_idem_[a-f0-9]{48}$/.test(transfer.destinationConversationId)) return null
  return { workspaceId: capturedScope.workspaceId, fromConversationId: capturedScope.conversationId, toConversationId: transfer.destinationConversationId }
}
/** Explicit opt-in for the versioned durable capture contract. No current UI defaults. */
export function buildAgentChatQueuedPromptEditWithPermission(input: Parameters<typeof buildAgentChatQueuedPromptEdit>[0] & {
  nativePermission: NonNullable<StudioChatPromptDraft["nativePermission"]> | null
}): Omit<StudioChatPromptDraft, "nativePermission"> & {
  queuePayloadVersion: 2
  nativePermission: NonNullable<StudioChatPromptDraft["nativePermission"]> | null
} {
  return {
    ...buildAgentChatQueuedPromptEdit(input),
    queuePayloadVersion: 2,
    nativePermission: input.nativePermission === null ? null : {
      ...input.nativePermission,
      native: { ...input.nativePermission.native },
    } as NonNullable<StudioChatPromptDraft["nativePermission"]>,
  }
}
