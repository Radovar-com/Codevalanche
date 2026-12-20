/**
 * What the user is shown when they come back to an interrupted session.
 *
 * Two independent sources, kept independent on purpose:
 *
 *   `runState`  -- replayed from the durable event log. The only truth about
 *                  what the run did. This module never edits it.
 *   `liveness`  -- whether a process is still working under that run id, read
 *                  from the worker lease. The log cannot know this: a run
 *                  killed by SIGKILL still reads as "running" forever.
 *
 * `disposition` is the two combined, and it is the only field the surface
 * should branch on. Keeping `status` visible next to it means a support
 * conversation can always ask "what did the log say" separately from "what did
 * we show".
 *
 * The bucket rule is the point of the whole file: a tool call whose outcome was
 * never written down is `inFlight` or `unverified`, never `finished`. The log
 * records what was observed, and "the process died while this was running" is
 * not an observation that it succeeded.
 */
import type { CodevalancheAgentRunState, CodevalancheAgentRunStatus } from "../../agent/codevalancheAgentPlatformKernel.ts"
import { hasCodevalancheAgentRunStatusCapability } from "../../agent/codevalancheAgentRunStatusTable.ts"

export type CodevalancheRecoveryRunLiveness = "worker_in_this_app" | "worker_live" | "worker_dead" | "unknown"

/** A project without Git has no list of changes; nothing failed. */
export const CODEVALANCHE_RECOVERY_NOT_A_GIT_REPOSITORY = "not_a_git_repository"

/**
 * `pending`: the run or its liveness could not be read yet (the lifecycle host
 * is composed after the first read); the Studio asks again quietly and shows
 * nothing. `unknown` is what builds before ui-1141 answered for a run with no
 * live worker; it is shown as nothing too.
 */
export type CodevalancheRecoveryDisposition = "clean" | "interrupted" | "still_running" | "pending" | "unknown"

export type CodevalancheRecoveryActionId = "continue_safely" | "review_changes" | "end_run"

type CodevalancheRecoveryOperation = {
  readonly toolCallId: string
  readonly capabilityId: string
  readonly providerId: string
  readonly startedAt: string | null
  readonly errorCode: string | null
}

export type CodevalancheRecoveryChangedFile = {
  readonly path: string
  readonly change: "added" | "modified" | "deleted" | "renamed" | "unknown"
}

/**
 * Deliberately not `readonly CodevalancheRecoveryChangedFile[]`. An empty array and
 * "the diff could not be read" are different answers, and collapsing them is
 * how a surface ends up telling a user nothing changed when it never looked.
 */
export type CodevalancheRecoveryChangedFilesReading =
  | { readonly state: "available"; readonly files: readonly CodevalancheRecoveryChangedFile[] }
  | { readonly state: "unavailable"; readonly reason: string }

export type CodevalancheInterruptedRunReport = {
  readonly runId: string | null
  readonly conversationId: string | null
  readonly workspaceRootRef: string | null
  /** Verbatim from the durable replay. */
  readonly status: CodevalancheAgentRunStatus
  readonly liveness: CodevalancheRecoveryRunLiveness
  /** Status and liveness combined. The field surfaces branch on. */
  readonly disposition: CodevalancheRecoveryDisposition
  readonly interruptedAt: string | null
  readonly finished: readonly CodevalancheRecoveryOperation[]
  readonly failed: readonly CodevalancheRecoveryOperation[]
  readonly inFlight: readonly CodevalancheRecoveryOperation[]
  readonly unverified: readonly CodevalancheRecoveryOperation[]
  readonly changedFiles: CodevalancheRecoveryChangedFilesReading
  /** True only when the diff was readable AND non-empty. */
  readonly hasReviewableChanges: boolean
  readonly availableActions: readonly CodevalancheRecoveryActionId[]
}

/**
 * Nothing to recover: the run never began, or its end is recorded (`started`
 * and `terminal` in the one status table, `lib/agent/codevalancheAgentRunStatusTable.ts`).
 */
function isCodevalancheRecoveryStatusAtRest(status: CodevalancheAgentRunStatus): boolean {
  return !hasCodevalancheAgentRunStatusCapability(status, "started")
    || hasCodevalancheAgentRunStatusCapability(status, "terminal")
}

export function buildCodevalancheInterruptedRunReport(input: {
  runState: CodevalancheAgentRunState | null
  liveness: CodevalancheRecoveryRunLiveness
  changedFiles: CodevalancheRecoveryChangedFilesReading
}): CodevalancheInterruptedRunReport {
  const state = input.runState
  const status: CodevalancheAgentRunStatus = state?.status ?? "idle"
  const disposition = deriveDisposition(status, input.liveness)
  const changedFiles = normalizeChangedFiles(input.changedFiles)
  const hasReviewableChanges = changedFiles.state === "available" && changedFiles.files.length > 0

  const toolCalls = state?.toolCalls ?? []
  return {
    runId: state?.runId ?? null,
    conversationId: state?.workspace?.conversationId ?? state?.goal?.conversationId ?? null,
    workspaceRootRef: state?.workspace?.rootRef ?? null,
    status,
    liveness: input.liveness,
    disposition,
    interruptedAt: state?.recovery?.interruptedAt ?? null,
    finished: collect(toolCalls, (call) => call.status === "resolved"),
    failed: collect(toolCalls, (call) => call.status === "failed"),
    inFlight: collect(toolCalls, (call) => call.status === "requested" || call.status === "running"),
    unverified: collect(toolCalls, (call) => call.status === "needs_verification"),
    changedFiles,
    hasReviewableChanges,
    availableActions: deriveActions(disposition),
  }
}

function deriveDisposition(
  status: CodevalancheAgentRunStatus,
  liveness: CodevalancheRecoveryRunLiveness,
): CodevalancheRecoveryDisposition {
  // This app is running it and shows it in its own conversation. Recovery is
  // for what a stopped app left behind; a project switch stopped nothing.
  if (liveness === "worker_in_this_app") return "clean"
  // A live worker outranks everything the log says. If something is executing
  // under this run id, the session is not interrupted no matter how the log
  // reads, and nothing that could duplicate work may be offered.
  if (liveness === "worker_live") {
    return isCodevalancheRecoveryStatusAtRest(status) ? "clean" : "still_running"
  }
  if (isCodevalancheRecoveryStatusAtRest(status)) return "clean"
  if (status === "interrupted") return "interrupted"
  // Non-terminal in the log with no worker behind it: the process is gone and
  // the run never got to write its ending.
  if (liveness === "worker_dead") return "interrupted"
  // ui-1141 (9 Nov 2026): no live worker and no mark that a restart cut it is
  // a stopped run, and offers nothing. This was "unknown" and opened a large
  // panel with End run on every start, over runs that had long finished.
  return "clean"
}

function deriveActions(disposition: CodevalancheRecoveryDisposition): readonly CodevalancheRecoveryActionId[] {
  if (disposition === "clean" || disposition === "pending" || disposition === "unknown") return []
  // Continue is offered only when we are certain nothing is still executing.
  // Offering it against a live or unknown worker is how the same operation gets
  // run twice, which is the failure this feature exists to prevent.
  if (disposition === "interrupted") return ["continue_safely", "review_changes", "end_run"]
  return ["review_changes", "end_run"]
}

function collect(
  toolCalls: CodevalancheAgentRunState["toolCalls"],
  predicate: (call: CodevalancheAgentRunState["toolCalls"][number]) => boolean,
): readonly CodevalancheRecoveryOperation[] {
  return toolCalls.filter(predicate).map((call) => ({
    toolCallId: call.toolCallId,
    capabilityId: call.capabilityId,
    providerId: call.providerId,
    startedAt: call.startedAt ?? null,
    errorCode: call.error?.code ?? null,
  }))
}

function normalizeChangedFiles(reading: CodevalancheRecoveryChangedFilesReading): CodevalancheRecoveryChangedFilesReading {
  if (reading.state === "unavailable") return reading
  // Sorted so two reads of the same working tree render identically; an
  // order that shuffles between launches reads as churn the user must diff.
  return {
    state: "available",
    files: [...reading.files].sort((left, right) => left.path.localeCompare(right.path)),
  }
}
