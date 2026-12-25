/**
 * Provider-neutral pull request read models (V-227). The native adapter
 * translates GitHub CLI fields such as `isDraft` before Studio reads them.
 */

type CodevalanchePullRequestState = "open" | "closed" | "merged"

type CodevalanchePullRequestReviewDecision =
  | "approved"
  | "changes_requested"
  | "review_required"
  | "none"

type CodevalanchePullRequestMergeability = "mergeable" | "conflicting" | "unknown"

type CodevalanchePullRequestCheckState =
  | "queued"
  | "in_progress"
  | "success"
  | "failure"
  | "error"
  | "cancelled"
  | "timed_out"
  | "action_required"
  | "neutral"
  | "skipped"
  | "stale"
  | "expected"

/**
 * A neutral conclusion is distinct from a successful check and from a skip.
 */
export type CodevalanchePullRequestCheckBucket = "passing" | "failing" | "pending" | "skipped" | "neutral"

export type CodevalanchePullRequestCheck = {
  readonly name: string
  readonly state: CodevalanchePullRequestCheckState
  readonly bucket: CodevalanchePullRequestCheckBucket
  readonly detailsUrl: string | null
  readonly startedAtIso: string | null
  readonly completedAtIso: string | null
  readonly workflowName: string | null
}

type CodevalanchePullRequestChecksRollup =
  | "passing"
  | "failing"
  | "pending"
  | "none"

export type CodevalanchePullRequestCheckResults = {
  readonly rollup: CodevalanchePullRequestChecksRollup
  readonly total: number
  readonly passing: number
  readonly failing: number
  readonly pending: number
  readonly skipped: number
  readonly neutral?: number
  readonly checks: readonly CodevalanchePullRequestCheck[]
}

export type CodevalanchePullRequestSummary = {
  readonly number: number
  readonly title: string
  readonly state: CodevalanchePullRequestState
  readonly draft: boolean
  readonly url: string
  /** `null` when the author's account is gone (`ghost`) or was never present. */
  readonly authorLogin: string | null
  readonly headRefName: string
  readonly baseRefName: string
  readonly createdAtIso: string
  readonly updatedAtIso: string
  readonly labels: readonly string[]
}

export type CodevalanchePullRequestDetail = CodevalanchePullRequestSummary & {
  readonly baseSha: string
  readonly headSha: string
  readonly body: string
  readonly mergeability: CodevalanchePullRequestMergeability
  readonly reviewDecision: CodevalanchePullRequestReviewDecision
  readonly additions: number
  readonly deletions: number
  readonly changedFiles: number
  readonly commitCount: number
  readonly checks: CodevalanchePullRequestCheckResults
  /** f30: the conversation and inline review comments, as Activity reads them (native route only). */
  readonly reviewComments?: readonly CodevalanchePullRequestComment[]
  /** Some of them could not be read, so the ones above are not all. */
  readonly reviewCommentsIncomplete?: boolean
}

type CodevalanchePullRequestComment = {
  readonly path: string | null
  readonly line: number | null
  readonly body: string
  readonly createdAt?: string | null
}

export type CodevalanchePullRequestFileStat = {
  readonly path: string
  readonly originPath: string | null
  readonly added: number
  readonly deleted: number
}

export function normalizeCodevalanchePullRequestOid(value: unknown): string | null {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(value) ? value.toLowerCase() : null
}

export type CodevalanchePullRequestErrorCode =
  | "provider_unavailable"
  | "provider_unauthenticated"
  | "provider_failed"
  | "payload_invalid"
  | "pull_request_not_found"
  | "repository_not_on_forge"
  | "request_invalid"
  | "snapshot_changed"

export class CodevalanchePullRequestError extends Error {
  readonly code: CodevalanchePullRequestErrorCode
  readonly detail: string

  constructor(code: CodevalanchePullRequestErrorCode, detail: string) {
    super(`codevalanche_pull_request_${code}: ${detail}`)
    this.name = "CodevalanchePullRequestError"
    this.code = code
    this.detail = detail
  }
}

const CHECK_BUCKETS: Readonly<Record<CodevalanchePullRequestCheckState, CodevalanchePullRequestCheckBucket>> = {
  queued: "pending",
  in_progress: "pending",
  expected: "pending",
  success: "passing",
  neutral: "neutral",
  failure: "failing",
  error: "failing",
  timed_out: "failing",
  action_required: "failing",
  cancelled: "failing",
  skipped: "skipped",
  stale: "skipped",
}

/**
 * `cancelled` counts as failing, not skipped. A cancelled required check is a
 * check that did not pass, and a green pill over a cancelled run is the exact
 * lie this read model exists to prevent.
 */
export function codevalanchePullRequestCheckBucket(
  state: CodevalanchePullRequestCheckState,
): CodevalanchePullRequestCheckBucket {
  return Object.prototype.hasOwnProperty.call(CHECK_BUCKETS, state) ? CHECK_BUCKETS[state] : "pending"
}

export function summarizeCodevalanchePullRequestChecks(
  checks: readonly CodevalanchePullRequestCheck[],
): CodevalanchePullRequestCheckResults {
  let passing = 0
  let failing = 0
  let pending = 0
  let skipped = 0
  let neutral = 0
  for (const check of checks) {
    const bucket = codevalanchePullRequestCheckBucket(check.state)
    if (bucket === "neutral") neutral += 1
    else if (bucket === "passing") passing += 1
    else if (bucket === "failing") failing += 1
    else if (bucket === "pending") pending += 1
    else skipped += 1
  }
  // Failing wins over pending: a run with one red and ten queued is red now,
  // and reporting "pending" would hide a decision the reviewer can already make.
  const rollup: CodevalanchePullRequestChecksRollup = failing > 0
    ? "failing"
    : pending > 0
      ? "pending"
      : passing > 0 ? "passing" : "none"
  return {
    rollup,
    total: checks.length,
    passing,
    failing,
    pending,
    skipped,
    neutral,
    checks,
  }
}
