/**
 * F3 follow-up (live #14 fidelity, 10 Oct 2026): the door through which a turn
 * Claude Code starts by itself, in a parked child, becomes a run of its own.
 *
 * Measured on claude.exe 2.1.296 (claude-haiku), a background `sleep 6` ending
 * after its turn's `result`: `task_notification completed` → 40 ms →
 * `system/init` (same session) → the model's words → `result` with
 * `origin: { kind: "task-notification" }`, `num_turns: 1`. No user frame is
 * replayed for it. A user line written 156 ms into that turn was not folded
 * into it: the CLI finished the turn, then ran the line as its own next turn.
 * Lot D19 (run_14_354ce1a2) shows the same for a failed background dev
 * server, tools included. In the terminal the person sees that reaction; the
 * parked reader used to drop it, while it stayed in the model's context.
 *
 * The lifecycle cannot start a run: that is the app's run machinery, and
 * lib/ must not import app/api/. So the app registers a HOST, on `globalThis`
 * like the registries beside it (Next can load this module more than once).
 */

/** What the CLI said, while no run listened, about the background work whose end woke it. */
export type ClaudeCliHarnessTurnNotice = {
  readonly noticeId?: string
  readonly incarnationId?: string
  readonly sourceUuid?: string | null
  readonly origin?: ClaudeCliNativeNoticeOrigin
  readonly taskId: string | null
  readonly status: string | null
  readonly summary: string
}

export type ClaudeCliNativeNotice = ClaudeCliHarnessTurnNotice & {
  readonly noticeId: string
  readonly incarnationId: string
  readonly sourceUuid: string | null
  readonly origin: ClaudeCliNativeNoticeOrigin
}

type ClaudeCliNativeNoticeOrigin = Readonly<{
  sessionId: string; previousRunId: string; workspaceId: string | null; conversationId: string | null
}>

/** Authority stays in memory. Only the IDs and masked notice enter the durable control stream. */
export type ClaudeCliNativeNoticeIngress = {
  readonly sessionId: string
  readonly previousRunId: string
  readonly workspaceId: string | null
  readonly conversationId: string | null
  readonly caller: unknown
  readonly notices: readonly ClaudeCliNativeNotice[]
}

type ClaudeCliHarnessTurnAdoptionBinding = Readonly<{ runId: string; previousRunId: string; sessionId: string; incarnationId: string }>
export type ClaudeCliHarnessTurnCommit = { readonly runId: string; readonly evidenceEventId: string; readonly adoption: ClaudeCliHarnessTurnAdoptionBinding }
export type ClaudeCliHarnessTurnAdoptionReceipt = ClaudeCliHarnessTurnAdoptionBinding & { readonly replay: string }

export type ClaudeCliHarnessTurnStart = {
  readonly sessionId: string
  /** The run whose child this is: the turn takes its workspace, conversation, model and permission. */
  readonly previousRunId: string
  readonly notices: readonly ClaudeCliHarnessTurnNotice[]
  /** What {@link ClaudeCliHarnessTurnHost.capture} answered while that run was live. */
  readonly caller: unknown
  /** Hands the parked child to `runId`, and to no other run. Called before that run executes. */
  readonly assign: (runId: string) => void
  /** Actual kept-child claim, never assignment/admission alone. */
  readonly readAdoption?: () => ClaudeCliHarnessTurnAdoptionReceipt | null
}

export type ClaudeCliNativeNoticePort = {
  /** Commits before admission and returns the masked, committed readback. */
  recordNotices(input: ClaudeCliNativeNoticeIngress): Promise<readonly ClaudeCliNativeNotice[]> | readonly ClaudeCliNativeNotice[]
  /** Commits an idempotent ACK only against the adopted run's readable durable evidence. */
  acknowledgeNotices(input: ClaudeCliNativeNoticeIngress & ClaudeCliHarnessTurnCommit): Promise<void> | void
  /** Committed ACK readback resolves an ambiguous ACK response without starting another turn. */
  readAcknowledgedNotices?(input: ClaudeCliNativeNoticeIngress): Promise<readonly string[]> | readonly string[]
  /** Restores committed debt after a claim released RAM; never supplies a caller or execution grant. */
  readPendingNotices?(input: Omit<ClaudeCliNativeNoticeIngress, "notices">): Promise<readonly ClaudeCliNativeNotice[]> | readonly ClaudeCliNativeNotice[]
}

export type ClaudeCliHarnessTurnHost = ClaudeCliNativeNoticePort & {
  /** The caller of `runId`, read while that run is live; null when there is none to carry. */
  capture(runId: string): unknown
  /** Runs the turn as a run of its own; settles when that run has settled (or could not start). */
  start(turn: ClaudeCliHarnessTurnStart): Promise<ClaudeCliHarnessTurnCommit | void>
  /** Captures only the persistence scope at parking; grants no cold caller or execution authority. */
  captureNoticeIngress?(input: Omit<ClaudeCliNativeNoticeIngress, "notices">): ClaudeCliNativeNoticePort
}

const HOST_CELL = Symbol.for("codevalanche.desktop.claudeCli.harnessTurnHost.v1")
const RUNS_CELL = Symbol.for("codevalanche.desktop.claudeCli.harnessTurnRuns.v1")
const RUNS_MAX = 256

type Cells = typeof globalThis & {
  [HOST_CELL]?: ClaudeCliHarnessTurnHost | null
  [RUNS_CELL]?: Map<string, string>
}

export function registerClaudeCliHarnessTurnHost(host: ClaudeCliHarnessTurnHost): () => void {
  const cells = globalThis as Cells
  cells[HOST_CELL] = host
  return () => {
    if (cells[HOST_CELL] === host) cells[HOST_CELL] = null
  }
}

export function readClaudeCliHarnessTurnHost(): ClaudeCliHarnessTurnHost | null {
  return (globalThis as Cells)[HOST_CELL] ?? null
}

function latestRuns(): Map<string, string> {
  const cells = globalThis as Cells
  cells[RUNS_CELL] ??= new Map()
  return cells[RUNS_CELL]
}

function conversationKey(workspaceId: string, conversationId: string): string {
  return `${workspaceId}\u001f${conversationId}`
}

/**
 * The newest run Claude Code started by itself in a conversation, kept until a
 * person's run of that conversation follows it (`runId: null`).
 */
export function noteClaudeCliHarnessTurnRun(input: { workspaceId: string | null; conversationId: string | null; runId: string | null }): void {
  if (!input.workspaceId || !input.conversationId) return
  const runs = latestRuns()
  const key = conversationKey(input.workspaceId, input.conversationId)
  runs.delete(key)
  if (!input.runId) return
  runs.set(key, input.runId)
  // Forgetting the oldest costs one conversation a refresh it would have had, never a wrong run.
  while (runs.size > RUNS_MAX) runs.delete(runs.keys().next().value!)
}
