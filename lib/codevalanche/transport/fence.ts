/**
 * Cursor resume + high-water fence.
 *
 * Given a snapshot taken at revision R and a live stream, the client must end
 * up holding exactly the snapshot plus every event after R, once each, in
 * order. Three failures are possible and all three are handled explicitly:
 *
 *   - re-delivery of an event already covered by the snapshot or already
 *     applied  -> dropped (idempotent, silent, correct);
 *   - the next event is the one expected                 -> delivered;
 *   - the next event skips ahead                         -> GAP.
 *
 * The gap is the case this module exists for. It is the "backlog larger than
 * the page size" durability scenario: the client snapshots at R, the server has
 * accumulated thousands of events, and the live tap starts at whatever is in
 * the bounded live window — far past R+1. A client that papers over that hole
 * renders a truncated answer that LOOKS complete, which is strictly worse than
 * an error (see the non-prefix reconcile branch documented in
 * `docs/design/2026-08-05-stream-cursor-resume-and-remote-foundation.md` §1.3).
 *
 * So: a gap fences the stream. Once fenced, the fence delivers nothing further
 * until it is rebuilt from a fresh snapshot. There is no "resync by guessing".
 *
 * This mirrors the desktop plane's fail-closed gap throw at
 * `lib/agent/codevalancheAgentProtocolDeliveryProjection.ts` — the difference is that
 * this one is client-side, so its recovery is `snapshot_required` rather than
 * the server-side `durable_replay_required`.
 */

import {
  CodevalancheTransportError,
  assertCodevalancheTransportRevision,
  isCodevalancheTransportRevision,
} from "./contracts.ts"

export type CodevalancheTransportGap = Readonly<{
  /** First revision the client is missing. */
  fromRevision: number
  /** Last revision the client is missing. */
  toRevision: number
  count: number
  recovery: "snapshot_required"
}>

export type CodevalancheTransportFenceState = Readonly<{
  /** Revision the snapshot was taken at; everything at or below is already held. */
  snapshotRevision: number
  /** Highest revision handed to the application. Never decreases. */
  lastDeliveredRevision: number
  deliveredCount: number
  droppedCount: number
  gap: CodevalancheTransportGap | null
}>

export type CodevalancheTransportFenceOutcome =
  | { action: "delivered"; revision: number }
  | { action: "dropped_at_or_below_high_water"; revision: number }
  | { action: "gap"; gap: CodevalancheTransportGap }
  /** The fence is already gapped; nothing may be delivered until re-snapshot. */
  | { action: "fenced"; gap: CodevalancheTransportGap }

export type CodevalancheTransportFenceStep = Readonly<{
  state: CodevalancheTransportFenceState
  outcome: CodevalancheTransportFenceOutcome
}>

export function createCodevalancheTransportHighWaterFence(
  snapshotRevision: number,
): CodevalancheTransportFenceState {
  assertCodevalancheTransportRevision(snapshotRevision)
  return {
    snapshotRevision,
    lastDeliveredRevision: snapshotRevision,
    deliveredCount: 0,
    droppedCount: 0,
    gap: null,
  }
}

/**
 * Feeds one live event revision through the fence. Pure: returns the next state
 * and what happened. Never throws for a gap — the gap is a value, so a caller
 * can render it. Use `assertNoCodevalancheTransportGap` when the throwing shape is
 * wanted.
 */
export function admitCodevalancheTransportRevision(
  state: CodevalancheTransportFenceState,
  revision: number,
): CodevalancheTransportFenceStep {
  if (!isCodevalancheTransportRevision(revision) || revision === 0) {
    throw new CodevalancheTransportError("transport_invalid_revision", {
      value: typeof revision === "number" ? revision : typeof revision,
    })
  }
  if (state.gap) {
    // Fail-closed: a fenced stream stays fenced. Delivering "the rest" after a
    // hole is exactly the silent-truncation failure this module prevents.
    return { state, outcome: { action: "fenced", gap: state.gap } }
  }
  if (revision <= state.lastDeliveredRevision) {
    return {
      state: { ...state, droppedCount: state.droppedCount + 1 },
      outcome: { action: "dropped_at_or_below_high_water", revision },
    }
  }
  const expected = state.lastDeliveredRevision + 1
  if (revision > expected) {
    const gap: CodevalancheTransportGap = Object.freeze({
      fromRevision: expected,
      toRevision: revision - 1,
      count: revision - expected,
      recovery: "snapshot_required" as const,
    })
    return { state: { ...state, gap }, outcome: { action: "gap", gap } }
  }
  return {
    state: {
      ...state,
      lastDeliveredRevision: revision,
      deliveredCount: state.deliveredCount + 1,
    },
    outcome: { action: "delivered", revision },
  }
}

/** Throwing form, for callers that want the repo's fail-closed idiom. */
export function assertNoCodevalancheTransportGap(step: CodevalancheTransportFenceStep): CodevalancheTransportFenceStep {
  if (step.outcome.action === "gap" || step.outcome.action === "fenced") {
    throw new CodevalancheTransportError("transport_stream_gap", {
      fromRevision: step.outcome.gap.fromRevision,
      toRevision: step.outcome.gap.toRevision,
      recovery: step.outcome.gap.recovery,
    })
  }
  return step
}

export type CodevalancheTransportLiveWindow<TEvent> = Readonly<{
  state: CodevalancheTransportFenceState
  delivered: readonly TEvent[]
  droppedRevisions: readonly number[]
  gap: CodevalancheTransportGap | null
  /** Events after a gap are withheld, not delivered. Counted so it is visible. */
  withheldCount: number
}>

/**
 * Batch form: pushes a page of live events through the fence in order. Stops
 * delivering at the first gap and reports how many events were withheld, so a
 * caller can never mistake a partial page for a complete one.
 */
export function projectCodevalancheTransportLiveWindow<TEvent extends { revision: number }>(input: {
  state: CodevalancheTransportFenceState
  events: readonly TEvent[]
}): CodevalancheTransportLiveWindow<TEvent> {
  let state = input.state
  const delivered: TEvent[] = []
  const droppedRevisions: number[] = []
  let withheldCount = 0

  for (const event of input.events) {
    if (state.gap) {
      withheldCount += 1
      continue
    }
    const step = admitCodevalancheTransportRevision(state, event.revision)
    state = step.state
    if (step.outcome.action === "delivered") delivered.push(event)
    else if (step.outcome.action === "dropped_at_or_below_high_water") {
      droppedRevisions.push(step.outcome.revision)
    }
  }

  return {
    state,
    delivered,
    droppedRevisions,
    gap: state.gap,
    withheldCount,
  }
}

/**
 * Rebuilds the fence after a gap has been repaired by taking a fresh snapshot.
 * The new snapshot revision must be at least the last delivered revision — a
 * lower one would rewind the user's transcript, which is refused.
 */
export function resnapshotCodevalancheTransportFence(
  state: CodevalancheTransportFenceState,
  snapshotRevision: number,
): CodevalancheTransportFenceState {
  assertCodevalancheTransportRevision(snapshotRevision)
  if (snapshotRevision < state.lastDeliveredRevision) {
    throw new CodevalancheTransportError("transport_invalid_revision", {
      snapshotRevision,
      lastDeliveredRevision: state.lastDeliveredRevision,
    })
  }
  return {
    snapshotRevision,
    lastDeliveredRevision: snapshotRevision,
    deliveredCount: state.deliveredCount,
    droppedCount: state.droppedCount,
    gap: null,
  }
}
