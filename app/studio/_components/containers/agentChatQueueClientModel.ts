import { buildWorkspacePromptQueueIntentIdempotencyKey } from "../../../../lib/codevalanche/workspace/workspacePromptQueueIntentKeys.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import type { StudioChatPromptDraft, StudioChatQueuePauseReason, StudioChatQueuedPromptDelivery } from "../../_state/studioReducer.ts"
import { formatStudioChatPromptForDisplay } from "../previewAnnotationDisplay.ts"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import { isCodevalancheAgentDefaultRunChoice, readCodevalancheAgentDefaultRunSelection } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import { StudioContainerError } from "./studioContainerErrors.ts"
import { isWorkspacePromptQueueExactPayload, isWorkspacePromptQueuePayloadBlocked } from "../../../../lib/codevalanche/workspace/workspacePromptQueueBlockedPayload.ts"

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>
export type QueueServerRunKind = "agent_loop" | "desktop_agent"

export type QueueAuthoritySnapshot = {
  draftTransfer?: { sourceGeneration: string; destinationConversationId: string }
  workspaceId: string
  conversationId: string
  queueGeneration: string
  sequence: number
  dispatchPaused?: boolean
  /** Why the queue is paused; only a paused snapshot names one (8 Nov 2026). */
  dispatchPauseReason?: StudioChatQueuePauseReason
  previousFailure?: { rowId: string; body: string }
  rows: Array<{
    rowId: string
    revision: number
    snapshotSha256: string
    actor: string
    createdAt: string
    updatedAt: string
    idempotencyKey: string
    payload: StudioChatRunPromptDraft
    /** SOL-24n 0009: held when a newer message was sent while the queue was paused; never sent on its own. */
    held?: boolean
    editing?: boolean
  }>
  claims: Array<{
    rowId: string
    revision: number
    snapshotSha256: string
    actor: string
    createdAt: string
    updatedAt: string
    idempotencyKey: string
    payload: StudioChatRunPromptDraft
    delivery: {
      state: "claimed"
      claimId: string
      claimantId: string
      startedAt: string | null
      serverRunId: string | null
      serverRunKind: QueueServerRunKind | null
    }
  }>
  // Rows a live Steer reserved (mandate 12.2). They are neither runnable nor
  // claims: the queued-Steer authority owns them until it settles the
  // delivery. Older servers omit the field.
  steering?: Array<{
    rowId: string
    revision: number
    snapshotSha256: string
    actor: string
    createdAt: string
    updatedAt: string
    idempotencyKey: string
    payload: StudioChatRunPromptDraft
    delivery: {
      state: "steering"
      steerId: string
      deliveryId: string
      runId: string
      reservedAt: string
      outcome: "reserved" | "unknown" | "unresolved"
    }
  }>
  migration: {
    importedAt: string
    importedRowCount: number
    sourceFingerprintSha256: string
    receiptSha256: string
  } | null
  // Nonfatal server fact: a legacy-path queue file diverged after migration
  // and was quarantined server-side (QC-0025/QC-0026). Older servers omit it.
  legacyConflict?: {
    kind: "legacy_advanced_after_migration" | "legacy_appeared_after_live_rows"
    legacySourceSha256: string
    observedAt: string
    quarantinedTo: string
  } | null
  capabilities: { liveInterjection: boolean }
}

export type StudioQueueProjectedPrompt = StudioChatPromptDraft & {
  queueRowId: string
  queueRowRevision: number
  queueEditing?: boolean
}

export type QueueAuthorityExpectation = {
  queueGeneration: string
  sequence: number
}

export type QueueDispositionReceipt = {
  kind: "conversation_cancelled"
  serverRunId: string
  removedRowIds: string[]
}

export type WaitingMessageChange =
  | { kind: "begin_edit" | "cancel_edit" | "remove"; rowId: string; expectedRowRevision: number }
  | { kind: "save_edit"; rowId: string; expectedRowRevision: number; payload: string }

export type QueueClientIntent =
  | WaitingMessageChange
  | { kind: "pause" }
  | { kind: "resume"; onlyIfPausedFor?: "previous_failed" }
  | { kind: "claim"; rowId: string; claimantId: string; claimId: string }
  | { kind: "renew_claim"; rowId: string; claimantId: string; claimId: string }
  | { kind: "start_claim"; rowId: string; claimantId: string; claimId: string; serverRunId: string; serverRunKind: QueueServerRunKind }
  | { kind: "release_claim"; rowId: string; claimantId: string; claimId: string; serverRunId?: string }
  | {
      kind: "rebind_claim"
      rowId: string
      claimantId: string
      claimId: string
      pausedRunId: string
      previousServerRunId: string
      resumeAttemptId: string
      serverRunId: string
      serverRunKind: "agent_loop"
    }
  | { kind: "complete_claim"; rowId: string; claimantId: string; claimId: string; serverRunId: string }
  | { kind: "cancel_conversation"; serverRunId: string; serverRunKind: QueueServerRunKind }
  | { kind: "enqueue"; priority: "back" | "front"; payload: StudioChatRunPromptDraft }
  | { kind: "edit"; rowId: string; expectedRowRevision: number; payload: StudioChatRunPromptDraft }
  | { kind: "remove"; rowId: string }
  | { kind: "move"; rowId: string; targetIndex: number }
  | { kind: "promote"; rowId: string }
  | { kind: "retry"; rowId: string }
  | { kind: "clear" }
  | { kind: "import_legacy"; rows: StudioChatRunPromptDraft[] }

export function buildAgentChatQueueEditIntent(input: {
  rowId: string
  expectedRowRevision: number
  payload: StudioChatRunPromptDraft
}): Extract<QueueClientIntent, { kind: "edit" }> {
  return { kind: "edit", ...input }
}

export function buildAgentChatQueuedPromptEdit(input: {
  queuedPrompt: Omit<StudioChatPromptDraft, "modelId" | "modelChoice">
  body: string
  workspaceRevision: string
  modelId: string
  modelChoice?: StudioChatPromptDraft["modelChoice"]
  reasoningEffort: StudioChatPromptDraft["reasoningEffort"]
  mode: StudioChatPromptDraft["mode"]
  attachments: StudioChatPromptDraft["attachments"]
  references?: StudioChatPromptDraft["references"]
  attachmentBatchId?: string
  nativeParameter?: StudioChatPromptDraft["nativeParameter"]
  nativeParameterBindingKey?: StudioChatPromptDraft["nativeParameterBindingKey"]
  isRunningAgent?: boolean
  deleg\u0061tionRequested?: boolean
}): StudioChatPromptDraft {
  const attachments = input.attachments
  const attachmentBatchId = input.attachmentBatchId
  const references = input.references ?? input.queuedPrompt.references
  return {
    id: input.queuedPrompt.id,
    ...(input.queuedPrompt.conversationId ? { conversationId: input.queuedPrompt.conversationId } : {}),
    body: input.body,
    ...(input.body === input.queuedPrompt.body && input.queuedPrompt.displayBody
      ? { displayBody: input.queuedPrompt.displayBody } : {}),
    createdAt: input.queuedPrompt.createdAt,
    ...(input.queuedPrompt.executionContext ? { executionContext: input.queuedPrompt.executionContext } : {}),
    workspaceRevision: input.workspaceRevision,
    modelId: input.modelId,
    ...(input.modelChoice ? { modelChoice: input.modelChoice } : {}),
    ...(input.nativeParameter && input.nativeParameterBindingKey
      ? {
          nativeParameter: input.nativeParameter,
          nativeParameterBindingKey: input.nativeParameterBindingKey,
        }
      : {}),
    reasoningEffort: input.reasoningEffort,
    mode: input.mode,
    attachments,
    ...(references?.length ? { references: [...references] } : {}),
    ...(attachments.length > 0 && attachmentBatchId
      ? { attachmentBatchId }
      : {}),
    ...(input.deleg\u0061tionRequested
      ? { orchestr\u0061tionRequested: true }
      : {}),
    ...(input.queuedPrompt.replaceRunId !== undefined
      ? { replaceRunId: input.queuedPrompt.replaceRunId }
      : {}),
  }
}

type AgentChatQueuedRunPromptEditInput = Omit<Parameters<typeof buildAgentChatQueuedPromptEdit>[0], "queuedPrompt" | "modelId" | "modelChoice"> & {
  queuedPrompt: StudioChatRunPromptDraft
} & ({ modelId: string; modelChoice?: StudioChatPromptDraft["modelChoice"] } | {
  modelId?: never; modelChoice: import("../../../../lib/ai/codevalancheProviderContracts.ts").CodevalancheAgentDefaultChoice
})

/** Edits preserve a model-less selection without passing a fake id through an exact-only builder. */
function buildAgentChatQueuedRunPromptEdit(input: AgentChatQueuedRunPromptEditInput): StudioChatRunPromptDraft {
  const modelChoice = readCodevalancheAgentDefaultRunSelection(input)
  if (!modelChoice) {
    if (typeof input.modelId !== "string" || isCodevalancheAgentDefaultRunChoice(input.modelChoice)) throw new StudioContainerError("invalid_model_choice")
    return buildAgentChatQueuedPromptEdit({ ...input, modelId: input.modelId, modelChoice: input.modelChoice })
  }
  return {
    id: input.queuedPrompt.id,
    ...(input.queuedPrompt.conversationId ? { conversationId: input.queuedPrompt.conversationId } : {}),
    body: input.body,
    ...(input.body === input.queuedPrompt.body && input.queuedPrompt.displayBody ? { displayBody: input.queuedPrompt.displayBody } : {}),
    createdAt: input.queuedPrompt.createdAt,
    ...(input.queuedPrompt.executionContext ? { executionContext: structuredClone(input.queuedPrompt.executionContext) } : {}),
    workspaceRevision: input.workspaceRevision, modelChoice: structuredClone(modelChoice), reasoningEffort: input.reasoningEffort,
    ...(input.nativeParameter && input.nativeParameterBindingKey ? { nativeParameter: structuredClone(input.nativeParameter), nativeParameterBindingKey: input.nativeParameterBindingKey } : {}),
    mode: input.mode, attachments: input.attachments,
    ...((input.references ?? input.queuedPrompt.references)?.length ? { references: [...(input.references ?? input.queuedPrompt.references)!] } : {}),
    ...(input.attachments.length && input.attachmentBatchId ? { attachmentBatchId: input.attachmentBatchId } : {}),
    ...(input.deleg\u0061tionRequested ? { orchestr\u0061tionRequested: true } : {}),
    ...(input.queuedPrompt.replaceRunId !== undefined ? { replaceRunId: input.queuedPrompt.replaceRunId } : {}),
  }
}

export function buildAgentChatQueuedRunPromptEditWithPermission(input: AgentChatQueuedRunPromptEditInput & {
  nativePermission: NonNullable<StudioChatPromptDraft["nativePermission"]> | null
}): StudioChatRunPromptDraft {
  return { ...buildAgentChatQueuedRunPromptEdit(input), queuePayloadVersion: 2,
    nativePermission: input.nativePermission === null ? null : structuredClone(input.nativePermission) }
}

export type AgentChatQueueEditResult =
  | { ok: true }
  | { ok: false; reason: string }

export async function runStudioQueuedPromptEnqueue(input: {
  enqueue: () => Promise<boolean>
  onAdmitted: () => void
}) {
  const admitted = await input.enqueue()
  if (!admitted) return false
  input.onAdmitted()
  return true
}

/**
 * The order of effects for a row command: pending projection first, durable
 * result second, success ONLY on acceptance (mandate 12.2).
 *
 * `remove`, `promote` and `move` used to paint their own projection and toast
 * success in the same tick, with the durable intent still in flight -- unlike
 * `enqueue`, `edit` and `clear`, which already waited for the authority's
 * answer. A refusal therefore left a success sentence standing over a queue
 * that never changed.
 *
 * `isCommandCurrent` is the generation guard: a refusal reconciles the queue
 * IT was issued against, never a projection a newer command (or a newer draft
 * the authority already admitted) has since established. The two sentences
 * belong to the caller: this owns the ORDER of the effects, not the copy.
 */
export async function runStudioQueuedPromptCommand(input: {
  messages: { success: string; refusal: string }
  applyPendingProjection: () => void
  submit: () => Promise<boolean>
  isCommandCurrent: () => boolean
  reconcile: () => Promise<void>
  onAccepted: (message: string) => void
  onRefused: (message: string) => void
}): Promise<boolean> {
  const messages = input.messages
  input.applyPendingProjection()
  let accepted = false
  try {
    accepted = await input.submit()
  } catch {
    accepted = false
  }
  if (!input.isCommandCurrent()) return accepted
  if (accepted) {
    input.onAccepted(messages.success)
    return true
  }
  await input.reconcile().catch(() => undefined)
  if (!input.isCommandCurrent()) return false
  input.onRefused(messages.refusal)
  return false
}

export function resolveAgentChatQueuedPromptEditDisposition(
  result: AgentChatQueueEditResult,
): {
  clearComposer: boolean
  retainDraft: boolean
  successMessage: string | null
  error: string | null
} {
  if (result.ok) {
    return {
      clearComposer: true,
      retainDraft: false,
      successMessage: studioT("studio.queue.updated"),
      error: null,
    }
  }
  if (result.reason === "row_not_found") {
    return {
      clearComposer: false,
      retainDraft: true,
      successMessage: null,
      error: studioT("studio.queue.editRowGone"),
    }
  }
  if (result.reason.startsWith("stale_")) {
    return {
      clearComposer: false,
      retainDraft: true,
      successMessage: null,
      error: studioT("studio.queue.editStale"),
    }
  }
  return {
    clearComposer: false,
    retainDraft: true,
    successMessage: null,
    error: studioT("studio.queue.editFailed"),
  }
}

export type QueueIntentOutcome =
  | {
      ok: true
      snapshot: QueueAuthoritySnapshot
      disposition: QueueDispositionReceipt | null
    }
  | {
      ok: false
      reason: string
      snapshot: QueueAuthoritySnapshot | null
      /**
       * True when the refusal is KNOWN: the server stated a reason, or nothing
       * was posted at all. False when the answer was lost, unreadable or a
       * server error without a reason — the intent may well have been applied
       * (lane L2-A, round 5). Absent on older call sites: read as known.
       */
      definite?: boolean
    }

/**
 * Nobody can say whether the queue took the message: the answer was lost and
 * the queue could not be read to find out. Never reported as "not sent" — that
 * sentence invites the second send that runs it twice (lane L2-A, round 5).
 */
export class AgentChatQueueOutcomeUnknownError extends Error {
  readonly draftId: string
  constructor(draftId: string) {
    super("queue_outcome_unknown")
    this.name = "AgentChatQueueOutcomeUnknownError"
    this.draftId = draftId
  }
}

/**
 * The composer's list, in queue order, with every row's delivery state.
 *
 * Claims come first (the server only claims the head) and are listed as
 * `sending` until they bind a run and `sent` until that run ends. They used to
 * be dropped here, so a follow-up VANISHED from the list the moment it was
 * claimed and reappeared if the claim was released -- the "appears and
 * disappears by itself" the owner reported on 2026-09-04. The pending rows
 * follow as `queued`. Callers that need the next prompt to send use
 * `selectAgentChatQueuedPromptHead`; callers that count what is still waiting
 * use `countAgentChatPendingQueuedPrompts`.
 */
export function projectQueueSnapshotToPrompts(
  snapshot: QueueAuthoritySnapshot,
): StudioQueueProjectedPrompt[] {
  // `claims` is tolerated absent: an older server (or a fixture) that hands
  // rows only still projects its pending rows.
  const claimed: StudioQueueProjectedPrompt[] = (snapshot.claims ?? []).filter(hasExactQueuePayload).map((claim) => ({
    ...claim.payload,
    queueRowId: claim.rowId,
    queueRowRevision: claim.revision,
    queueDelivery: claim.delivery.startedAt
      ? { state: "sent", serverRunId: claim.delivery.serverRunId }
      : { state: "sending" },
  }))
  // A row a live Steer reserved is on its way to the running agent, so it is
  // listed exactly like a claimed row being sent: visible, never runnable, no
  // Retry offered -- a Retry on a delivery whose outcome is unknown is the one
  // thing that would send the same words twice.
  const steering: StudioQueueProjectedPrompt[] = (snapshot.steering ?? []).filter(hasExactQueuePayload).map((row) => ({
    ...row.payload,
    queueRowId: row.rowId,
    queueRowRevision: row.revision,
    // An exhausted delivery stops pretending to be in flight: it says so and
    // waits for the user to send it again or discard it.
    queueDelivery: { state: row.delivery.outcome === "unresolved" ? "delivery_unknown" : "sending" },
  }))
  const waiting = readQueueWaitingDelivery(snapshot)
  const pending: StudioQueueProjectedPrompt[] = snapshot.rows.filter(hasExactQueuePayload).map((row) => ({
    ...row.payload,
    queueRowId: row.rowId,
    queueRowRevision: row.revision,
    ...(row.editing ? { queueEditing: true } : {}),
    queueDelivery: row.held ? HELD_DELIVERY : waiting,
  }))
  return [...claimed, ...steering, ...pending]
}

export function projectQueueSnapshotToRunPromptState(snapshot: QueueAuthoritySnapshot) {
  return { prompts: projectQueueSnapshotToRunPrompts(snapshot), blockedDefaultRows: readQueueBlockedDefaultRows(snapshot) }
}

export type StudioRunQueueProjectedPrompt = StudioChatRunPromptDraft & { queueRowId: string; queueRowRevision: number; queueEditing?: boolean }

/** Canonical UI projection; immutable submitted native intent never becomes an exact model id. */
export function projectQueueSnapshotToRunPrompts(snapshot: QueueAuthoritySnapshot): StudioRunQueueProjectedPrompt[] {
  const waiting = readQueueWaitingDelivery(snapshot)
  const project = (row: QueueAuthoritySnapshot["rows"][number], queueDelivery: StudioChatPromptDraft["queueDelivery"]): StudioRunQueueProjectedPrompt => ({
    ...structuredClone(row.payload), ...(row.editing ? { queueEditing: true } : {}), queueRowId: row.rowId, queueRowRevision: row.revision, queueDelivery,
  })
  return [
    ...(snapshot.claims ?? []).map(row => project(row, !row.delivery.startedAt && !row.delivery.serverRunId && !isAgentChatRunQueuePayload(row.payload)
      ? { state: "blocked", reason: studioT("studio.previewAnnotation.turn.modelBinding") }
      : row.delivery.startedAt ? { state: "sent", serverRunId: row.delivery.serverRunId } : { state: "sending" })),
    ...(snapshot.steering ?? []).map(row => project(row, !isAgentChatRunQueuePayload(row.payload)
      ? { state: "blocked", reason: studioT("studio.previewAnnotation.turn.modelBinding") }
      : { state: row.delivery.outcome === "unresolved" ? "delivery_unknown" : "sending" })),
    ...snapshot.rows.map(row => project(row, isAgentChatRunQueuePayload(row.payload)
      ? (row.held ? HELD_DELIVERY : waiting)
      : { state: "blocked", reason: studioT("studio.previewAnnotation.turn.modelBinding") })),
  ]
}

/** Same strict default codec as transport; inert historical content stays non-admitting.
 * The ONE shared queue predicate: the reducer, route and desktop dispatcher skip exactly these rows. */
export function isAgentChatRunQueuePayload(payload: StudioChatRunPromptDraft): boolean {
  return !isWorkspacePromptQueuePayloadBlocked(payload)
}

function hasExactQueuePayload<T extends { payload: StudioChatRunPromptDraft }>(row: T): row is T & { payload: StudioChatPromptDraft } {
  return isExactAgentChatQueuePayload(row.payload)
}

function isExactAgentChatQueuePayload(payload: StudioChatRunPromptDraft): payload is StudioChatPromptDraft {
  return isWorkspacePromptQueueExactPayload(payload)
}

/** Complete non-admitting rows for the model-less UI; never turn their row key into a model id. */
function readQueueBlockedDefaultRows(snapshot: QueueAuthoritySnapshot) {
  return [...snapshot.rows, ...(snapshot.claims ?? []), ...(snapshot.steering ?? [])]
    .filter(row => isCodevalancheAgentDefaultRunChoice(row.payload.modelChoice) && !isAgentChatRunQueuePayload(row.payload))
    .map(row => ({ state: "native_default_ui_unqualified" as const, row: structuredClone(row) }))
}

/** SOL-24n 0009: a row held behind a newer message reads as paused (Retry / Edit / Remove), whatever the queue does. */
const HELD_DELIVERY: StudioChatQueuedPromptDelivery = { state: "paused", held: true }

const QUEUE_PAUSE_REASONS: readonly StudioChatQueuePauseReason[] = ["stopped", "could_not_start", "previous_failed", "session_expired"]

/**
 * A waiting row's delivery, with the queue's reason when it is paused. An
 * unknown or missing reason (an older app wrote the queue) stays a bare
 * "paused", which the screen reads as the person's own Stop.
 */
export function readQueueWaitingDelivery(
  snapshot: Pick<QueueAuthoritySnapshot, "dispatchPaused" | "dispatchPauseReason" | "previousFailure">,
): StudioChatQueuedPromptDelivery {
  if (!snapshot.dispatchPaused) return { state: "queued" }
  const reason = snapshot.dispatchPauseReason
  if (reason === "previous_failed" && snapshot.previousFailure) {
    return { state: "paused", pauseReason: reason, previousFailure: {
      rowId: snapshot.previousFailure.rowId, body: formatStudioChatPromptForDisplay(snapshot.previousFailure.body),
    } }
  }
  return reason && QUEUE_PAUSE_REASONS.includes(reason) ? { state: "paused", pauseReason: reason } : { state: "paused" }
}

/** Why the rows a new message now waits behind are paused, read from the queue after the send. */
export function resolveAgentChatQueuePauseReason(
  after: readonly Pick<StudioChatPromptDraft, "queueDelivery">[],
): StudioChatQueuePauseReason | null {
  for (const prompt of after) {
    const delivery = prompt.queueDelivery
    if (delivery?.state === "paused" && !delivery.held) return delivery.pauseReason ?? "stopped"
  }
  return null
}

/** True for a row that is still waiting to be sent (a draft without a state is a legacy pending row). */
function isAgentChatPendingQueuedPrompt(prompt: Pick<StudioChatPromptDraft, "queueDelivery">): boolean {
  const state = prompt.queueDelivery?.state
  return state === undefined || state === "queued" || state === "failed" || state === "paused"
}

/**
 * B10: a pending row that will run without the person doing anything -- not
 * paused (after a Stop) and not failed. Only these hold a NEW message's place
 * in line; a paused or failed row waits for Resume or Retry, not for it.
 */
function isAgentChatRunnableQueuedPrompt(prompt: Pick<StudioChatPromptDraft, "queueDelivery">): boolean {
  const state = prompt.queueDelivery?.state
  return state === undefined || state === "queued"
}

export function countAgentChatRunnableQueuedPrompts(
  prompts: readonly Pick<StudioChatPromptDraft, "queueDelivery">[],
): number {
  return prompts.filter((prompt) => isAgentChatRunnableQueuedPrompt(prompt)).length
}

/** The first row the drain may claim: never a row another session already holds. */
export function selectAgentChatQueuedPromptHead<T extends Pick<StudioChatPromptDraft, "queueDelivery">>(
  prompts: readonly T[],
): T | null {
  return prompts.find((prompt) => isAgentChatPendingQueuedPrompt(prompt) && prompt.queueDelivery?.state !== "paused") ?? null
}

export function countAgentChatPendingQueuedPrompts(
  prompts: readonly Pick<StudioChatPromptDraft, "queueDelivery">[],
): number {
  return prompts.filter((prompt) => isAgentChatPendingQueuedPrompt(prompt)).length
}

/**
 * Why the rows a new message now waits behind will NOT start on their own.
 *
 *   `paused`  Stop, a queued run that was stopped, or a head the background
 *             dispatcher could not start paused the queue, and only Retry
 *             un-pauses it. Read from the queue AS THE AUTHORITY RETURNED IT
 *             after the send: a stopped queue holds the new row as well, which
 *             the list taken before the send cannot show — and a queue resumed
 *             meanwhile holds nothing, whatever the old list said.
 *   `failed`  this tab's own "Did not start" mark on a head that refused to
 *             start. A fresh snapshot never carries it, so the rows as they
 *             stood when the message was sent count too.
 *
 * Null when the queue will move by itself.
 */
export type AgentChatQueueHold = "paused" | "failed"

export function resolveAgentChatQueueHold(input: {
  before: readonly Pick<StudioChatPromptDraft, "queueDelivery">[]
  after: readonly Pick<StudioChatPromptDraft, "queueDelivery">[]
}): AgentChatQueueHold | null {
  // SOL-24n 0009: rows held behind the new message do not hold it.
  if (input.after.some((prompt) => prompt.queueDelivery?.state === "paused" && !prompt.queueDelivery.held)) return "paused"
  if ([...input.before, ...input.after].some((prompt) => prompt.queueDelivery?.state === "failed")) return "failed"
  return null
}

/**
 * Stamp the rows whose head refused to start after the whole drain budget as
 * `failed`, so the list says so and offers Retry instead of a row that looks
 * queued and never moves. Rows that are not in the failed set are untouched.
 */
export function markAgentChatFailedQueuedPrompts<T extends StudioChatRunPromptDraft>(
  prompts: readonly T[],
  failedPromptIds: ReadonlySet<string>,
): T[] {
  if (failedPromptIds.size === 0) return [...prompts]
  return prompts.map((prompt) =>
    failedPromptIds.has(prompt.id) && isAgentChatPendingQueuedPrompt(prompt)
      ? { ...prompt, queueDelivery: { state: "failed" as const } }
      : prompt,
  )
}

// Stable per logical action so a timeout/crash retry replays as the SAME
// request server-side instead of appending twice. The definition is shared
// with the server, which settles a queued run's claim at the run's own end
// under the very key this renderer uses (lane L2-A, item 7).
export function buildQueueIntentIdempotencyKey(
  kind: string,
  workspaceId: string,
  conversationId: string,
  subject: string,
) {
  return buildWorkspacePromptQueueIntentIdempotencyKey(kind, workspaceId, conversationId, subject)
}

