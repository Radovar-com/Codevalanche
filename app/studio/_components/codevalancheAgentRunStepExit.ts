import type { CodevalancheAgentRunStep } from "@/lib/agent/codevalancheAgentRunSteps"
import type { CodevalancheAgentStudioProjection } from "@/lib/agent/codevalancheAgentStudioProjection"

// Codex clears the activity on matching item/completed. The journal closes
// open steps with the turn, so its timestamp alone cannot prove a process exit.
export function codexCommandMayStillRun(record: CodevalancheAgentRunStep | Pick<CodevalancheAgentStudioProjection, "status" | "agentPlan">): boolean {
  if ("agentPlan" in record) {
    return record.status === "cancelled" && record.agentPlan?.source === "codex_app_server" && record.agentPlan.activity?.kind === "run"
  }
  return record.status === "stopped" && record.kind === "command" && record.id.startsWith("codex:")
    && record.exitCode === null && record.background !== "ended" && !record.review
}

type OutcomeStep = Pick<CodevalancheAgentRunStep, "kind" | "status" | "exitCode" | "output" | "review">

/**
 * Maintainer, 5 Dec 2026 (1.1.78.2): "Check whether port 4002 is in use: Failed",
 * in red, when the port being free WAS the answer the agent wanted, and it
 * went on. A command that ran and exited with a non-zero code answered the
 * agent; it is not a failure of the turn. Like Codex and Claude Code, such a
 * row says its exit code in the row's muted colour and counts toward no
 * "N failed" -- unless what it printed says it really broke (see below).
 */
const EXIT_CODE_LINE = /^\s*(?:error:\s*)?exit code\s+(-?\d+)\b/iu

/** The non-zero code a finished command exited with, from the step or its first printed line; null otherwise. */
export function readCodevalancheAgentRunStepExitCode(step: OutcomeStep): number | null {
  if (step.kind !== "command" || step.status !== "failed") return null
  if (step.review?.status.trim().toLowerCase() === "denied") return null
  if (step.exitCode !== null && step.exitCode !== 0) return step.exitCode
  // Claude Code reports it as the first line of the result ("Exit code 1"); a tail that lost its head cannot say.
  const output = step.output
  const head = output && (output.omittedLineCount === 0 || output.omitted === "after") ? output.lines : []
  const first = head.find((line) => line.trim().length > 0)
  const match = first ? EXIT_CODE_LINE.exec(first) : null
  const code = match ? Number(match[1]) : NaN
  return Number.isSafeInteger(code) && code !== 0 ? code : null
}

/**
 * Mandate 5 Dec 2026, A4: a search that found nothing answered the agent ("no
 * matches" is a valid negative result); it is not a red failure of the turn.
 */
const EMPTY_SEARCH_LINE = /^\s*(?:no (?:matches|files|results|lines)(?: (?:were )?found)?|found 0 (?:files|matches|results))\b/iu
function isCodevalancheAgentRunStepEmptySearch(step: Pick<CodevalancheAgentRunStep, "kind" | "status" | "output" | "review">): boolean {
  if (step.kind !== "search" || step.status !== "failed" || step.review) return false
  const first = step.output?.lines.find((line) => line.trim().length > 0)
  return first !== undefined && EMPTY_SEARCH_LINE.test(first)
}

/**
 * Mandate 5 Dec 2026, A4 (the port probe's four outcomes): refused access is
 * not an answer -- it is its own state, apart from a plain failure.
 */
const ACCESS_DENIED_LINE = /\b(?:access (?:is )?denied|permission denied|EACCES|operation not permitted|EPERM|not (?:allowed|permitted))\b/iu
function isCodevalancheAgentRunStepAccessDenied(step: Pick<CodevalancheAgentRunStep, "kind" | "status" | "output">): boolean {
  if (step.kind !== "command" || step.status !== "failed") return false
  return (step.output?.lines ?? []).some((line) => ACCESS_DENIED_LINE.test(line))
}

/**
 * COR-E (execuție 36, T06): what a failed command printed says it really
 * broke -- a compiler/build/tool error, not a probe's quiet "no". Only explicit
 * error markers count: "error TS2304:", "error[E0425]:", "Error: ...",
 * "npm ERR!", "fatal: ...", a panic or a traceback, "Build FAILED". A port
 * probe's "WARNING: TCP connect ... failed" or a grep's plain silence is not
 * evidence. The "Exit code N" line the harness prepends is never evidence.
 */
const EXPLICIT_ERROR_LINE = /(?:^|[\s:(])error(?:\s+[A-Z]{1,4}\d+|\[[A-Z]?\d+\])?\s*:|^\s*(?:npm ERR!|fatal:|ERROR\b|FATAL ERROR\b|Traceback \(most recent call last\)|Uncaught \w*Error\b)|\bpanicked at\b|\b(?:Build|Compilation) FAILED\b|\bcould not compile\b|^\s*\w*Error: /u
function hasCodevalancheAgentRunStepExplicitError(step: Pick<CodevalancheAgentRunStep, "output">): boolean {
  return (step.output?.lines ?? []).some((line) => !EXIT_CODE_LINE.test(line) && EXPLICIT_ERROR_LINE.test(line))
}

/**
 * COR-E (execuție 36, T06) -- one classification for every finished step,
 * read by the row (its mark), the group (its "N failed") and the saved
 * history alike, from the step's own fields only (so a reopened chat says the
 * same as the live one):
 *  - "retried"       a failed attempt a later identical step did: muted;
 *  - "no-matches"    a search that found nothing: muted, a valid "no";
 *  - "access-denied" refused access: its own state, red, counted;
 *  - "failed"        what really blocks the work -- an explicit error in what
 *                    it printed (a build with "error TS..." and exit 2), a
 *                    denied or unanswered step, a failed non-command tool:
 *                    red, counted;
 *  - "exit-code"     a command that exited non-zero with no sign of breaking
 *                    (a free port, grep's "no"): its exit code, muted;
 *  - "inconclusive"  a probe that gave no answer and no evidence of failure
 *                    (no exit code, no error): muted "Inconclusive", the
 *                    command and its raw output in the row's details;
 *  - "denied" / "unanswered" as the harness reported them: red, counted;
 *  - "done" / "running" / "stopped" as they are.
 */
type CodevalancheAgentRunStepOutcome =
  | "running" | "done" | "stopped"
  | "retried" | "no-matches" | "exit-code" | "inconclusive"
  | "access-denied" | "failed" | "denied" | "unanswered"

const PROBE_KINDS: ReadonlySet<string> = new Set(["command", "search"])

export function classifyCodevalancheAgentRunStepOutcome(step: OutcomeStep, recovered = false): CodevalancheAgentRunStepOutcome {
  if (step.status !== "failed") return step.status
  if (recovered) return "retried"
  if (isCodevalancheAgentRunStepEmptySearch(step)) return "no-matches"
  if (isCodevalancheAgentRunStepAccessDenied(step)) return "access-denied"
  if (step.kind === "approval" || step.review?.status.trim().toLowerCase() === "denied") return "denied"
  if (step.kind === "question") return "unanswered"
  if (!PROBE_KINDS.has(step.kind)) return "failed"
  if (hasCodevalancheAgentRunStepExplicitError(step)) return "failed"
  if (readCodevalancheAgentRunStepExitCode(step) !== null) return "exit-code"
  return "inconclusive"
}

const COUNTED_OUTCOMES: ReadonlySet<CodevalancheAgentRunStepOutcome> = new Set(["access-denied", "failed", "denied", "unanswered"])

/** A step that really failed: drawn in red and counted in "N failed". */
export function isCodevalancheAgentRunStepRealFailure(step: OutcomeStep, recovered = false): boolean {
  return COUNTED_OUTCOMES.has(classifyCodevalancheAgentRunStepOutcome(step, recovered))
}

/**
 * Mandate 5 Dec 2026, A4: the ids of failed steps a later step of the same kind
 * and target then did (a retry that recovered). They say "Retried", muted, and
 * count toward no "N failed": a recovered retry is not a series of alarms.
 */
export function readCodevalancheAgentRunRecoveredStepIds(steps: readonly Pick<CodevalancheAgentRunStep, "id" | "kind" | "label" | "status">[]): ReadonlySet<string> {
  const recovered = new Set<string>()
  steps.forEach((step, index) => {
    if (step.status !== "failed" || !step.label) return
    if (steps.slice(index + 1).some((later) => later.status === "done" && later.kind === step.kind && later.label === step.label)) recovered.add(step.id)
  })
  return recovered
}
