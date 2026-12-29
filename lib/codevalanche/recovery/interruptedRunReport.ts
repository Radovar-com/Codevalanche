/**
 * What the user is shown when they come back to an interrupted session.
 *
 * Two independent sources, kept independent on purpose:
 *
 *   `runState`  -- replayed from the durable event log. The only truth about
 *                  what the run did.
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
 *
 * Only the answer's shape is here. The engine writes it: codevalanche-projects/src/recovery_report.rs.
 */
import type { CodevalancheAgentRunStatus } from "../../agent/codevalancheAgentPlatformKernel.ts"

type CodevalancheRecoveryRunLiveness = "worker_in_this_app" | "worker_live" | "worker_dead" | "unknown"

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

type CodevalancheRecoveryChangedFile = {
  readonly path: string
  readonly change: "added" | "modified" | "deleted" | "renamed" | "unknown"
}

/**
 * Deliberately not `readonly CodevalancheRecoveryChangedFile[]`. An empty array and
 * "the diff could not be read" are different answers, and collapsing them is
 * how a surface ends up telling a user nothing changed when it never looked.
 */
type CodevalancheRecoveryChangedFilesReading =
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
