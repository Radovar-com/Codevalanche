/**
 * Autosave: owns the revision counter, coalesces bursts of edits into one
 * write, and reports exactly one of four states to the surface.
 *
 *   saving / saved   -- the write reached the disk, with the time it did
 *   save_failed      -- it did not, and the pending work is still held
 *   conflict         -- another writer owns the record; nothing was overwritten
 *
 * "Saved" is never optimistic. It is set from the store's own answer, and the
 * last-saved time the composer displays is the time of the last write that
 * actually succeeded -- a failed attempt does not move it, because a user
 * reading "saved a moment ago" after a failed write is being lied to.
 *
 * Nothing here schedules a timer. The caller decides when to tick
 * (`flushIfDue`), so the same coordinator drives a React effect, an Electron
 * `before-quit`, and a test with a fake clock without changing behaviour.
 */
import {
  buildCodevalancheSessionSnapshot,
  canonicalCodevalancheRecoveryJson,
  type CodevalancheSessionDraft,
  type CodevalancheSessionProject,
  type CodevalancheSessionRunPointer,
  type CodevalancheSessionSnapshot,
} from "./sessionSnapshotContract.ts"
import type { CodevalancheSessionSnapshotStore, CodevalancheSessionTakeOver } from "./sessionSnapshotStore.ts"

/** Long enough that typing does not thrash the disk, short enough that a crash costs a sentence. */
export const CODEVALANCHE_SESSION_AUTOSAVE_COALESCE_MS = 750

export type CodevalancheSessionAutosaveContent = {
  readonly project: CodevalancheSessionProject | null
  readonly conversationId: string | null
  readonly draft: CodevalancheSessionDraft | null
  readonly run: CodevalancheSessionRunPointer | null
}

type CodevalancheSessionAutosaveState =
  | "idle"
  | "dirty"
  | "saved"
  | "save_failed"
  | "conflict"

export type CodevalancheSessionAutosaveStatus = {
  readonly state: CodevalancheSessionAutosaveState
  /** The moment of the last write that actually succeeded. Never an attempt. */
  readonly lastSavedAt: string | null
  readonly lastError: string | null
  readonly conflictingWriterId: string | null
  readonly hasUnsavedWork: boolean
  readonly revision: number
}

/**
 * Two statuses that read the same to every surface. The status is a flat
 * record of primitives, rebuilt by `status()` on every call; a hook that
 * stores it in React state must keep the previous object when nothing in it
 * changed, or every keystroke (which marks the same "dirty" state again)
 * re-renders whatever owns that state -- in the desktop, the whole Studio shell
 * (performance audit, 7 Nov 2026).
 */
export function sameCodevalancheSessionAutosaveStatus(
  left: CodevalancheSessionAutosaveStatus | null,
  right: CodevalancheSessionAutosaveStatus | null,
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return left.state === right.state
    && left.lastSavedAt === right.lastSavedAt
    && left.lastError === right.lastError
    && left.conflictingWriterId === right.conflictingWriterId
    && left.hasUnsavedWork === right.hasUnsavedWork
    && left.revision === right.revision
}

type CodevalancheSessionAutosaveResult =
  | { readonly state: "saved"; readonly revision: number; readonly savedAt: string }
  | { readonly state: "failed"; readonly reason: string }
  | { readonly state: "conflict"; readonly stored: CodevalancheSessionSnapshot }
  | { readonly state: "clean" }
  | { readonly state: "deferred"; readonly dueInMs: number }

export type CodevalancheSessionAutosaveCoordinator = {
  /** Recover this writer's counter before its first write in a new document. */
  seedRevision(snapshot: Pick<CodevalancheSessionSnapshot, "writerId" | "revision">): void
  markDirty(content: CodevalancheSessionAutosaveContent): void
  /** Write now, ignoring the coalescing window. Use on shutdown and on demand. */
  flush(): CodevalancheSessionAutosaveResult
  /** Write only if the coalescing window has elapsed. Safe to call on a tick. */
  flushIfDue(): CodevalancheSessionAutosaveResult
  /** Explicitly claim a record another writer owns. Only valid while in conflict. */
  takeOverConflict(): CodevalancheSessionAutosaveResult
  /**
   * Teach the coordinator what a remote store actually did with its last write.
   *
   * When the disk is on the other side of a request, `save` cannot answer
   * truthfully at call time. The caller applies the real outcome here, so the
   * revision counter and the four states track what landed rather than what was
   * attempted. Without this the counter drifts ahead of the record on every
   * rejected write, and every later save is refused as stale.
   */
  reconcile(outcome: CodevalancheSessionAutosaveRemoteOutcome, requestRevision?: number): CodevalancheSessionAutosaveStatus
  status(): CodevalancheSessionAutosaveStatus
}

export type CodevalancheSessionAutosaveRemoteOutcome =
  | { readonly state: "saved"; readonly revision: number; readonly savedAt: string }
  | { readonly state: "conflict"; readonly storedRevision: number; readonly storedWriterId: string }
  | { readonly state: "stale"; readonly storedRevision: number }
  | { readonly state: "failed"; readonly reason: string }

export function createCodevalancheSessionAutosaveCoordinator(input: {
  store: CodevalancheSessionSnapshotStore
  writerId: string
  nowMs: () => number
  coalesceMs?: number
  /** A remote store acknowledges writes through reconcile, not save's placeholder. */
  remote?: boolean
}): CodevalancheSessionAutosaveCoordinator {
  const coalesceMs = input.coalesceMs ?? CODEVALANCHE_SESSION_AUTOSAVE_COALESCE_MS

  let pending: CodevalancheSessionAutosaveContent | null = null
  /** The content of the most recent flush, kept so `reconcile` can restore it. */
  let attempted: CodevalancheSessionAutosaveContent | null = null
  /**
   * The last-saved time as it stood BEFORE the current flush. A remote store
   * has to answer optimistically at call time, so `reconcile` needs somewhere
   * to roll the displayed time back to when the write turns out to have failed
   * -- otherwise a failed save would leave "Saved just now" on screen.
   */
  let savedAtBeforeAttempt: string | null = null
  /**
   * The coalescing window is measured from the last write ATTEMPT, not from the
   * moment the edit arrived. That gives a leading-edge flush -- the first
   * keystroke after a quiet period is on disk immediately -- while a burst of
   * typing still collapses into one write. Measuring from the attempt rather
   * than the success also stops a failing disk from being retried every tick.
   */
  let lastAttemptMs = Number.NEGATIVE_INFINITY
  let savedFingerprint: string | null = null
  let state: CodevalancheSessionAutosaveState = "idle"
  let lastSavedAt: string | null = null
  let lastError: string | null = null
  let conflictingWriterId: string | null = null
  /**
   * The record another writer was last seen holding. Until a claim lands, an
   * ordinary save proposes exactly its revision and claims nothing, so the store
   * refuses it for as long as the record is the other writer's. Only
   * `takeOverConflict` names the record, which is what lets a save replace it.
   */
  let held: CodevalancheSessionTakeOver | null = null
  /**
   * The record named by a claim still on its way. Saves made meanwhile go after
   * it and name the same record, so either may arrive first; a claim that failed
   * is undone.
   */
  let claiming: CodevalancheSessionTakeOver | null = null
  let revision = 0
  let latestRequestRevision = 0

  function seedRevision(snapshot: Pick<CodevalancheSessionSnapshot, "writerId" | "revision">): void {
    if (latestRequestRevision !== 0 || revision !== 0 || snapshot.writerId !== input.writerId) return
    if (Number.isSafeInteger(snapshot.revision) && snapshot.revision > 0 && snapshot.revision < Number.MAX_SAFE_INTEGER) {
      revision = snapshot.revision
    }
  }

  function fingerprint(content: CodevalancheSessionAutosaveContent): string {
    return canonicalCodevalancheRecoveryJson(content)
  }

  function markDirty(content: CodevalancheSessionAutosaveContent): void {
    // Content identical to what is already on disk is not a change. Marking it
    // dirty would flip a settled "Saved" back to "Saving" for no reason, which
    // reads to the user as churn.
    if (state === "saved" && fingerprint(content) === savedFingerprint) return
    pending = content
    if (state !== "conflict" && state !== "save_failed") state = "dirty"
  }

  function apply(
    result: ReturnType<CodevalancheSessionSnapshotStore["save"]>,
    content: CodevalancheSessionAutosaveContent,
    attemptedRevision: number,
  ): CodevalancheSessionAutosaveResult {
    if (result.state === "saved") {
      revision = attemptedRevision
      if (input.remote) {
        pending = content
        state = held !== null && attemptedRevision <= held.revision ? "conflict" : "dirty"
        return { state: "saved", revision: result.revision, savedAt: result.savedAt }
      }
      lastSavedAt = result.savedAt
      lastError = null
      conflictingWriterId = null
      held = null
      claiming = null
      savedFingerprint = fingerprint(content)
      pending = null
      state = "saved"
      return { state: "saved", revision: result.revision, savedAt: result.savedAt }
    }
    if (result.state === "conflict") {
      conflictingWriterId = result.stored.writerId
      held = { writerId: result.stored.writerId, revision: result.stored.revision }
      claiming = null
      lastError = null
      state = "conflict"
      return { state: "conflict", stored: result.stored }
    }
    if (result.state === "stale") {
      // Our own counter is behind the record -- a relaunch, or a flush that
      // raced a peer of ours. Adopting the disk's revision is safe because the
      // record is ours; retry once at the next number.
      held = null
      revision = result.stored.revision
      return saveAt(revision + 1, content)
    }
    held ??= claiming
    claiming = null
    lastError = result.reason
    state = "save_failed"
    return { state: "failed", reason: result.reason }
  }

  function saveAt(nextRevision: number, content: CodevalancheSessionAutosaveContent): CodevalancheSessionAutosaveResult {
    const snapshot: CodevalancheSessionSnapshot = buildCodevalancheSessionSnapshot({
      revision: nextRevision,
      savedAt: new Date(input.nowMs()).toISOString(),
      writerId: input.writerId,
      project: content.project,
      conversationId: content.conversationId,
      draft: content.draft,
      run: content.run,
    })
    attempted = content
    latestRequestRevision = nextRevision
    return apply(input.store.save(snapshot, claiming ?? undefined), content, nextRevision)
  }

  function flush(): CodevalancheSessionAutosaveResult {
    if (!pending) return { state: "clean" }
    lastAttemptMs = input.nowMs()
    savedAtBeforeAttempt = lastSavedAt
    return saveAt(held?.revision ?? revision + 1, pending)
  }

  function flushIfDue(): CodevalancheSessionAutosaveResult {
    if (!pending) return { state: "clean" }
    const sinceAttempt = input.nowMs() - lastAttemptMs
    if (sinceAttempt < coalesceMs) return { state: "deferred", dueInMs: coalesceMs - sinceAttempt }
    return flush()
  }

  function takeOverConflict(): CodevalancheSessionAutosaveResult {
    if (state !== "conflict") return { state: "failed", reason: "no_conflict_to_take_over" }
    if (!pending) return { state: "failed", reason: "no_pending_work_to_save" }
    const stored = input.store.load()
    const claimed = stored.state === "loaded" || stored.state === "recovered" ? stored.snapshot : held
    if (!claimed) return { state: "failed", reason: "no_conflict_to_take_over" }
    revision = claimed.revision
    claiming = { writerId: claimed.writerId, revision: claimed.revision }
    held = null
    conflictingWriterId = null
    state = "dirty"
    savedAtBeforeAttempt = lastSavedAt
    return saveAt(claimed.revision + 1, pending)
  }

  function reconcile(outcome: CodevalancheSessionAutosaveRemoteOutcome, requestRevision?: number): CodevalancheSessionAutosaveStatus {
    if (requestRevision !== undefined && requestRevision !== latestRequestRevision) return currentStatus()
    const claimed = claiming
    claiming = null
    if (outcome.state === "saved") {
      // HTTP responses may arrive out of order. A success for an older flush
      // cannot settle newer pending work or replace its failure/conflict.
      if (outcome.revision < revision) return currentStatus()
      if (input.remote && attempted) {
        savedFingerprint = fingerprint(attempted)
        if (pending && fingerprint(pending) === savedFingerprint) pending = null
      }
      revision = outcome.revision
      lastSavedAt = outcome.savedAt
      lastError = null
      conflictingWriterId = null
      held = null
      state = pending ? "dirty" : "saved"
      return currentStatus()
    }
    // Every non-saved outcome means the pending content is still only in
    // memory, so it is put back rather than left believed-written, and the
    // displayed save time rolls back to the last one that really landed.
    // Content marked dirty while the request was in flight is newer and whole,
    // so it stays; only when nothing newer arrived does the attempt come back.
    pending = pending ?? attempted
    lastSavedAt = savedAtBeforeAttempt
    if (outcome.state === "conflict") {
      revision = Math.max(revision, outcome.storedRevision)
      held = { writerId: outcome.storedWriterId, revision: outcome.storedRevision }
      conflictingWriterId = outcome.storedWriterId
      lastError = null
      state = "conflict"
      return currentStatus()
    }
    if (outcome.state === "stale") {
      // The record is ahead of our counter. Adopt it so the next flush lands
      // instead of being refused forever.
      revision = Math.max(revision, outcome.storedRevision)
      held = null
      conflictingWriterId = null
      state = "dirty"
      return currentStatus()
    }
    held ??= claimed
    lastError = outcome.reason
    state = "save_failed"
    return currentStatus()
  }

  function currentStatus(): CodevalancheSessionAutosaveStatus {
    return {
      state,
      lastSavedAt,
      lastError,
      conflictingWriterId,
      hasUnsavedWork: pending !== null,
      revision,
    }
  }

  return {
    seedRevision,
    markDirty,
    flush,
    flushIfDue,
    takeOverConflict,
    reconcile,
    status: () => ({
      state,
      lastSavedAt,
      lastError,
      conflictingWriterId,
      hasUnsavedWork: pending !== null,
      revision,
    }),
  }
}
