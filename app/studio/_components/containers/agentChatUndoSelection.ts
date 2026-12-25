import { isCodevalancheWorkspaceOperationForRun } from "../../../../lib/codevalanche/workspace/operations/undoRunIdentity.ts"
import { CODEVALANCHE_WORKSPACE_OPERATION_UNDO_MAX_PATHS } from "../../../../lib/codevalanche/workspace/operations/undoLimits.ts"
import type { CodevalancheStudioDisplayMessage } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
/**
 * An Undo is a statement about ONE operation the user reviewed.
 *
 * The changed-files card owns the identity of what is on screen — workspace,
 * conversation, run and the paths it lists — and `CodevalancheStudioChangedFilesCard`
 * had all of it (`:68-71`) while its Undo button called back with nothing.
 * `useAgentChatRunningReview` then asked the route for "the latest operation",
 * showed the user that plan, and posted a body that named no operation at all,
 * so the route rebuilt "latest" a second time at POST. A conversation that
 * finished between the two requests became the new latest — and that is what
 * was undone, reported as success (mandate 20.2, H44).
 *
 * So the identity is captured ONCE, when the reviewed plan comes back, and the
 * request carries it: workspace, conversation, run, operation, revision, paths.
 * The server validates that tuple instead of recomputing a target, and the
 * response echoes it back so a reply about another operation can never be
 * painted as this card's success.
 *
 * Deliberately dependency-free: the card, the hook and the tests all need this
 * rule, and it has to be provable without a DOM.
 */

export type CodevalancheStudioUndoCardIdentity = Readonly<{
  workspaceId: string
  /** The conversation the reviewed card is being read in. */
  conversationId: string | null
  /** The agent run whose changed files the card lists. */
  runId: string
  paths: readonly string[]
}>

export type CodevalancheStudioReviewedUndoSelection = Readonly<{
  workspaceId: string
  conversationId: string | null
  runId: string | null
  operationRunId: string
  operationRevision: string
  affectedPaths: readonly string[]
}>

/** What the server says the files hold after an Undo, whatever else failed after them. */
export type CodevalancheStudioUndoRecovery = Readonly<{
  fileChanges?: readonly unknown[]
  recoveryReport?: Readonly<{ completedIntendedScope?: boolean }> | null
}>

/**
 * `unchanged`: nothing says a file was written. `restored`: every file was read
 * back with its earlier content. `unconfirmed`: files were written, and at least
 * one does not read back as it was.
 */
export function readCodevalancheStudioUndoFiles(
  accepted: boolean,
  result: CodevalancheStudioUndoRecovery | null | undefined,
): "unchanged" | "restored" | "unconfirmed" {
  const report = result?.recoveryReport
  if (!report) return accepted ? "restored" : "unchanged"
  return report.completedIntendedScope === true ? "restored" : "unconfirmed"
}

/** The operation-undo plan shape the `agent-undo` GET returns. */
export type CodevalancheStudioUndoPlanPayload = Readonly<{
  mode?: string
  reason?: string
  operationRunId?: string
  operationRevision?: string
  affectedPaths?: readonly string[]
  snapshotFallbackAllowed?: boolean
  snapshotFallbackReason?: string
}>

export type CodevalancheStudioUndoAttempt =
  | {
    kind: "operation"
    selection: CodevalancheStudioReviewedUndoSelection
    body: { reviewedSelection: CodevalancheStudioReviewedUndoSelection }
  }
  | { kind: "snapshot"; body: { fallbackSnapshotId: string } }
  | { kind: "unavailable"; reason: CodevalancheStudioDisplayMessage }

const CODEVALANCHE_STUDIO_UNDO_REVIEW_CHANGED =
  "The workspace changed while this Undo was being prepared. Review the changed files again before undoing them."

export const CODEVALANCHE_STUDIO_UNDO_OTHER_OPERATION =
  "Undo stopped: the server answered about a different operation than the one reviewed on this card."

const UNDO_UNAVAILABLE = "Undo is not available for the latest result."

/**
 * Turns the card the user pressed plus the plan the server just showed into the
 * request that is allowed to be sent.
 *
 * A card from another workspace produces NO request: there is no version of
 * that question this workspace may answer. A reviewed operation produces a
 * request that names it and nothing else — never a snapshot fallback next to
 * it, because restoring the whole reviewed baseline is a different, larger
 * action than the one the user asked for.
 */
export function planCodevalancheStudioUndoRequest(input: {
  card: CodevalancheStudioUndoCardIdentity | null
  currentWorkspaceId: string
  fallbackSnapshotId: string | null
  plan: CodevalancheStudioUndoPlanPayload | null
  planError?: string | null
}): CodevalancheStudioUndoAttempt {
  if (input.card && input.card.workspaceId !== input.currentWorkspaceId) {
    return { kind: "unavailable", reason: CODEVALANCHE_STUDIO_UNDO_REVIEW_CHANGED }
  }
  if (input.card && input.card.paths.length > CODEVALANCHE_WORKSPACE_OPERATION_UNDO_MAX_PATHS) {
    return { kind: "unavailable", reason: { key: "studio.undo.incompleteFiles" } }
  }
  if (!undoPlanPathsBelongToCard(input.card, input.plan)) {
    return { kind: "unavailable", reason: { key: "studio.undo.pathsNotOnCard" } }
  }
  if (!undoPlanRunBelongsToCard(input.card, input.plan)) {
    return { kind: "unavailable", reason: { key: "studio.undo.otherTurn" } }
  }
  if (input.card && input.plan?.snapshotFallbackAllowed === false) {
    return { kind: "unavailable", reason: { key: input.plan.snapshotFallbackReason === "incomplete_preimage"
      ? "studio.undo.incompleteFiles" : "studio.undo.otherTurn" } }
  }

  const selection = captureCodevalancheStudioUndoSelection({
    card: input.card,
    currentWorkspaceId: input.currentWorkspaceId,
    plan: input.plan,
  })
  if (selection) {
    return { kind: "operation", selection, body: { reviewedSelection: selection } }
  }

  // The snapshot on hand is the project's latest, not this card's: restoring it
  // would put back another turn's files. A card without its own operation says why.
  if (input.fallbackSnapshotId && !input.card) {
    return { kind: "snapshot", body: { fallbackSnapshotId: input.fallbackSnapshotId } }
  }

  return {
    kind: "unavailable",
    reason: input.planError || input.plan?.reason || UNDO_UNAVAILABLE,
  }
}

function captureCodevalancheStudioUndoSelection(input: {
  card: CodevalancheStudioUndoCardIdentity | null
  currentWorkspaceId: string
  plan: CodevalancheStudioUndoPlanPayload | null
}): CodevalancheStudioReviewedUndoSelection | null {
  const plan = input.plan
  if (
    !plan ||
    plan.mode !== "operation" ||
    !plan.operationRunId ||
    !plan.operationRevision ||
    !plan.affectedPaths ||
    plan.affectedPaths.length === 0
  ) {
    return null
  }
  if (input.card && input.card.workspaceId !== input.currentWorkspaceId) return null
  if (!undoPlanPathsBelongToCard(input.card, plan)) return null
  if (!undoPlanRunBelongsToCard(input.card, plan)) return null
  return {
    workspaceId: input.currentWorkspaceId,
    conversationId: input.card?.conversationId ?? null,
    runId: input.card?.runId ?? null,
    operationRunId: plan.operationRunId,
    operationRevision: plan.operationRevision,
    affectedPaths: [...plan.affectedPaths],
  }
}

function undoPlanPathsBelongToCard(
  card: CodevalancheStudioUndoCardIdentity | null,
  plan: CodevalancheStudioUndoPlanPayload | null,
): boolean {
  if (!card || plan?.mode !== "operation" || !plan.affectedPaths) return true
  const reviewedPaths = new Set(card.paths)
  return plan.affectedPaths.every((candidate) => reviewedPaths.has(candidate))
}

function undoPlanRunBelongsToCard(card: CodevalancheStudioUndoCardIdentity | null, plan: CodevalancheStudioUndoPlanPayload | null): boolean {
  return !card || plan?.mode !== "operation" || !plan.operationRunId
    || isCodevalancheWorkspaceOperationForRun(card.runId, plan.operationRunId)
}

/**
 * Does this response answer the question this card asked?
 *
 * A `false` is never treated as success: the caller reports the refusal
 * instead, so a reply about another operation cannot close the user's undo.
 */
export function isCodevalancheStudioUndoResponseForSelection(
  selection: CodevalancheStudioReviewedUndoSelection | null,
  echoed:
    | Readonly<{ workspaceId?: string; operationRunId?: string; operationRevision?: string }>
    | null
    | undefined,
): boolean {
  // Snapshot-mode undo never selects an operation, so there is nothing to echo.
  if (!selection) return true
  if (!echoed) return false
  return (
    echoed.workspaceId === selection.workspaceId &&
    echoed.operationRunId === selection.operationRunId &&
    echoed.operationRevision === selection.operationRevision
  )
}
