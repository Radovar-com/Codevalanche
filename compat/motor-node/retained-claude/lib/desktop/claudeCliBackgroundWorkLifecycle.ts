/**
 * What a Claude CLI run reports about its live background work, and what
 * happens to a child the run let go of while it was still alive.
 *
 * BUGURI-LIVE-20261009 #8 (proved on processes on the reference system):
 * run `be3c3974` released its bounded hold after 120 s, closed stdin and wrote
 * `child.exited exitCode=0`, but claude.exe 17652 kept running with three
 * subagents. The next message spawned claude.exe 30800 with `--resume` on the
 * same session, and both wrote the same session `.jsonl`.
 *
 * F3 (live #14, owner decision 10 Oct 2026, option A "like in the terminal"):
 * the next message used to retire that child, and with it the preview server
 * or watcher it carried. Measured on claude.exe 2.1.296 in stream-json input
 * mode: after `result` the CLI keeps reading stdin, a new user line re-emits
 * `system/init` and runs the next turn in the SAME process, `set_model` and
 * `set_permission_mode` apply natively, `interrupt` ends a turn and leaves
 * background shells alive, and stdin EOF kills them and exits. So a child with
 * live background work is now PARKED with its stdin open, and the next run of
 * the same session ADOPTS it and writes its message there.
 *
 * The rules that live here:
 *   - a released or parked child is RECORDED (`child.released`), never as
 *     exited; `child.exited` is written only when the process really exits;
 *   - one writer per session: a parked child is claimed by exactly one run,
 *     and a child that cannot be adopted is ended — through the same tree
 *     termination Stop uses — before a second one may write the session;
 *   - a parked child lives as long as native tasks or server-owned Projects
 *     work remain; after both quiesce and the CLI is idle, stdin closes.
 *
 * BUGURI-LIVE-20261009 #2: the foreground-command row also needs its end, so
 * the reporters say when the announced command stopped holding the turn.
 *
 * F3 follow-up (live #14 fidelity): a turn the parked CLI starts by itself (a
 * background task ended) is no longer read and dropped. Its `system/init`
 * opens a run of its own through the app's host (claudeCliHarnessTurns.ts);
 * that run alone adopts the child and reads the turn from its first line. A
 * message sent meanwhile waits for it, as typed input waits in the terminal.
 */

import { StringDecoder } from "node:string_decoder"
import { reportLegacyClaudeFailure } from "./legacyClaudeDiagnostics.ts"
import type { ClaudeCliTurnJournalHooks } from "./claudeCliTurnJournalHooks.ts"
import { waitForClosedAgentTurnJournal } from "../../../../../lib/desktop/agentTurnJournalLifecycle.ts"

import type { CodevalancheAgentExternalAgentChildProcessLike } from "../../../../../lib/agent/codevalancheAgentExternalAgentRun.ts"
import { watchCodevalancheAgentRunAnsweredAtStop } from "../agent/codevalancheAgentAnsweredStop.ts"
import { buildCodevalancheHarnessBackgroundWorkEnvelope } from "../../../../../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import { noteClaudeCliHarnessTurnRun, readClaudeCliHarnessTurnHost, type ClaudeCliHarnessTurnAdoptionReceipt, type ClaudeCliHarnessTurnStart, type ClaudeCliNativeNoticePort } from "../../../../../lib/desktop/claudeCliHarnessTurns.ts"
import { createClaudeCliNativeNoticeIngress, capturedParkPrincipal } from "./claudeCliNativeNoticeIngress.ts"
import { forgetClaudeCliParkedWork, noteClaudeCliParkedWork } from "./claudeCliParkedWorkLedger.ts"
import { holdsClaudeCliIdleChild } from "./claudeCliIdleKeep.ts"
import { terminateClaudeCliChildProcessTree } from "./claudeCliRunHelpers.ts"
import { CLAUDE_CLI_TASK_END_STATUSES } from "./claudeCliStreamCollector.ts"
import { registerCodevalancheDesktopAgentRunIdentity } from "./codevalancheDesktopAgentRunIdentityRegistry.ts"
import { traceCodevalancheRun } from "../../../../../lib/desktop/codevalancheDesktopRunTrace.ts"
import { hasClaudeCliProjectsWork, watchClaudeCliProjectsWork, type ClaudeCliProjectsWork } from "./claudeCliProjectsWork.ts"
import { bindClaudeCliProjectsRetainedAnchor, confirmClaudeCliProjectsRetainedChildClosed, createClaudeCliProjectsRetainedProducer, readClaudeCliProjectsRetainedChildTaskCount,
  type ClaudeCliProjectsRetainedAnchor, type ClaudeCliProjectsRetainedClaimFact } from "../../../../../lib/desktop/claudeCliProjectsRetainedTurn.ts"
import { beginClaudeCliProjectsSelectionControl, settleClaudeCliProjectsSelectionControl } from "../../../../../lib/desktop/claudeCliProjectsEffectiveSelection.ts"
export { traceClaudeCliChildSettled, formatClaudeCliBackgroundWorkLine } from "./claudeCliBackgroundWorkTelemetry.ts"

type ClaudeCliRunTrace = (runId: string, step: string, details?: Record<string, string | number | boolean | null>) => void
type ClaudeCliBackgroundTask = { id: string; description: string | null }
/** One live background task of a parked child, in the harness's own words. */
type ClaudeCliSessionProcessTask = { readonly id: string; readonly description: string | null; readonly taskType: string | null }
type ClaudeCliSessionProcessInput = { write(chunk: string): boolean; end(): void }
/** A permission-bridge token the child's MCP server keeps; routed to the run that drives the child. */
type ClaudeCliSessionProcessBridgeLease = {
  route(plan: unknown): void
  /** A turn of the CLI's own is being handed to its run: its permission requests wait for that run. */
  hold?(): void
  release(): Promise<void>
}

/** What a run hands over when it parks its child instead of closing its stdin. */
type ClaudeCliSessionProcessPark = {
  readonly journalHooks?: ClaudeCliTurnJournalHooks
  readonly stdin: ClaudeCliSessionProcessInput
  /** Everything a later run must match to write here; model and permission mode change natively. */
  readonly fingerprint: string
  readonly model: string | null
  readonly permissionMode: string | null
  readonly workspaceId: string | null
  readonly conversationId: string | null
  readonly tasks: readonly ClaudeCliSessionProcessTask[]
  readonly projectsWork?: ClaudeCliProjectsWork
  /** Private metadata from the original resolved Projects attempt, never a permission grant. */
  readonly projectsAnchor?: ClaudeCliProjectsRetainedAnchor
  readonly bridge: ClaudeCliSessionProcessBridgeLease | null
  /** The parking run's caller, as the harness-turn host captured it, for a turn the CLI starts by itself. */
  readonly caller?: unknown
}

/** A turn the parked CLI started by itself, on its way to the run that shows it. */
type HarnessTurn = {
  /** Every line the child wrote from the turn's `system/init` on, verbatim. */
  text: string
  runId: string | null
  adopted: boolean
  adoption: ClaudeCliHarnessTurnAdoptionReceipt | null
  request?: ClaudeCliHarnessTurnStart
}

type ParkedState = {
  readonly journalHooks?: ClaudeCliTurnJournalHooks
  readonly stdin: ClaudeCliSessionProcessInput
  readonly fingerprint: string
  model: string | null
  permissionMode: string | null
  readonly workspaceId: string | null
  readonly conversationId: string | null
  readonly tasks: Map<string, ClaudeCliSessionProcessTask>
  readonly projectsWork?: ClaudeCliProjectsWork
  /** A turn of the CLI's own (a task notification's) is running: no message may start before its result. */
  busy: boolean
  readonly waiters: Set<() => void>
  readonly controls: Map<string, (ok: boolean) => void>
  caller: unknown
  /** The CLI's own notices of background work that ended while no run listened: why it woke. */
  noticePort: ClaudeCliNativeNoticePort | null
  turn: HarnessTurn | null
  observedToken: HarnessTurn | null
  /** The line the child is still writing, not yet ended by a newline. */
  readTail: () => string
  drain: () => void
  detach: () => void
  releaseIdentity: () => void
}

/** A child a turn of its own drives: no other run may write to it until it is parked again or gone. */
type DrivenSession = {
  readonly runId: string
  readonly workspaceId: string | null
  readonly conversationId: string | null
  readonly entry: ReleasedClaudeCliSessionProcess
  readonly turn: HarnessTurn
}

type ReleasedClaudeCliSessionProcess = {
  runId: string
  sessionId: string
  readonly pid: number | null
  readonly child: CodevalancheAgentExternalAgentChildProcessLike
  terminate: () => Promise<boolean>
  /** First actual release owns cleanup options, independently of earlier private attachment. */
  retirementCaptured?: boolean
  releaseTrace?: ClaudeCliRunTrace
  /** Private original pointer/tombstone only. Never a lease brand or execution grant. */
  readonly originalExecutionSourceLease?: Readonly<{ captured: true; value: unknown }>
  /** Pointer eligibility ends before cleanup awaits, even when closure stays unknown. */
  originalExecutionSourceRetired?: boolean
  readonly exited: Promise<void>
  hasExited: boolean
  /** True while a run drives the child: the run, not this registry, reports its exit. */
  adopted: boolean
  claimed: boolean
  bridge: ClaudeCliSessionProcessBridgeLease | null
  park: ParkedState | null
  /** A refused claimed process whose owned closure is still unconfirmed. */
  rejectedClaim?: { workspaceId: string | null; conversationId: string | null }
  projectsRetained?: NonNullable<ReturnType<typeof createClaudeCliProjectsRetainedProducer>>
  projectsClaimTurn?: HarnessTurn | null
  projectsClaimTaskCount?: number
  /** Permanent refusal for this actual anchored child; a later login/repark cannot restore its captured caller. */
  projectsIdentityRevoked?: boolean
  readonly noticeIngress: ReturnType<typeof createClaudeCliNativeNoticeIngress>
}

// One registry per process, not per module copy: Next can load this module in
// more than one chunk, and two maps would each miss the other's children.
const RELEASED_PROCESSES_CELL = Symbol.for("codevalanche.desktop.claudeCli.releasedSessionProcesses.v1")
const RELEASED_CHILDREN_CELL = Symbol.for("codevalanche.desktop.claudeCli.releasedSessionChildren.v1")
const DRIVEN_SESSIONS_CELL = Symbol.for("codevalanche.desktop.claudeCli.harnessDrivenSessions.v1")
const SESSION_WAITERS_CELL = Symbol.for("codevalanche.desktop.claudeCli.sessionWaiters.v1")
const PENDING_HARNESS_RUNS_CELL = Symbol.for("codevalanche.desktop.claudeCli.pendingHarnessTurnRuns.v1")
/** A control request the CLI does not answer is a protocol failure, not a lifecycle limit. */
const CLAUDE_CLI_CONTROL_RESPONSE_TIMEOUT_MS = 10_000
/**
 * How long a kept child stays after a background task's notification for the
 * turn that notification wakes (measured: `system/init` 40 ms after it on
 * claude.exe 2.1.296, 316 ms in lot D19). Ended sooner, the turn never shows.
 */
export const CLAUDE_CLI_HARNESS_TURN_EXPECT_MS = 5_000

function releasedProcesses(): Map<string, ReleasedClaudeCliSessionProcess> {
  const cell = globalThis as typeof globalThis & { [RELEASED_PROCESSES_CELL]?: Map<string, ReleasedClaudeCliSessionProcess> }
  cell[RELEASED_PROCESSES_CELL] ??= new Map()
  return cell[RELEASED_PROCESSES_CELL]
}

function drivenSessions(): Map<string, DrivenSession> {
  const cell = globalThis as typeof globalThis & { [DRIVEN_SESSIONS_CELL]?: Map<string, DrivenSession> }
  cell[DRIVEN_SESSIONS_CELL] ??= new Map()
  return cell[DRIVEN_SESSIONS_CELL]
}

/** Runs handed a turn of the CLI's own that have not taken it yet. */
function pendingHarnessRuns(): Set<string> {
  const cell = globalThis as typeof globalThis & { [PENDING_HARNESS_RUNS_CELL]?: Set<string> }
  cell[PENDING_HARNESS_RUNS_CELL] ??= new Set()
  return cell[PENDING_HARNESS_RUNS_CELL]
}

/** True for a run opened for a turn the CLI started by itself, until it takes that turn: it may take nothing else. */
export function isClaudeCliHarnessTurnRun(runId: string): boolean {
  return pendingHarnessRuns().has(runId)
}

function sessionWaiters(): Map<string, Set<() => void>> {
  const cell = globalThis as typeof globalThis & { [SESSION_WAITERS_CELL]?: Map<string, Set<() => void>> }
  cell[SESSION_WAITERS_CELL] ??= new Map()
  return cell[SESSION_WAITERS_CELL]
}

/** Something changed about who may write this session: every claim waiting on it looks again. */
function wakeSession(sessionId: string): void {
  const waiting = sessionWaiters().get(sessionId)
  if (!waiting) return
  sessionWaiters().delete(sessionId)
  for (const wake of [...waiting]) wake()
}

function waitForSession(sessionId: string, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const waiting = sessionWaiters().get(sessionId) ?? new Set<() => void>()
    sessionWaiters().set(sessionId, waiting)
    const wake = () => {
      waiting.delete(wake)
      if (waiting.size === 0 && sessionWaiters().get(sessionId) === waiting) sessionWaiters().delete(sessionId)
      signal.removeEventListener("abort", wake)
      resolve()
    }
    waiting.add(wake)
    signal.addEventListener("abort", wake, { once: true })
  })
}

/** True while a turn the CLI started by itself holds this session for a run other than `runId`. */
function harnessTurnHolds(sessionId: string, runId: string): boolean {
  const driven = drivenSessions().get(sessionId)
  if (driven && driven.runId !== runId && !driven.entry.hasExited && !driven.entry.projectsIdentityRevoked) return true
  const entry = releasedProcesses().get(sessionId), turn = !entry?.projectsIdentityRevoked ? entry?.park?.turn : null
  return Boolean(turn && turn.runId !== runId)
}

function releasedChildren(): WeakMap<object, ReleasedClaudeCliSessionProcess> {
  const cell = globalThis as typeof globalThis & { [RELEASED_CHILDREN_CELL]?: WeakMap<object, ReleasedClaudeCliSessionProcess> }
  cell[RELEASED_CHILDREN_CELL] ??= new WeakMap()
  return cell[RELEASED_CHILDREN_CELL]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readTask(value: unknown, known?: ClaudeCliSessionProcessTask): ClaudeCliSessionProcessTask | null {
  if (!isRecord(value) || typeof value.task_id !== "string" || !value.task_id.trim()) return null
  return {
    id: value.task_id,
    description: typeof value.description === "string" && value.description.trim() ? value.description.trim() : known?.description ?? null,
    taskType: typeof value.task_type === "string" && value.task_type.trim() ? value.task_type.trim() : known?.taskType ?? null,
  }
}

/** What the parked child says about its own work, read while no run listens to it. */
function observeParkedFrame(entry: ReleasedClaudeCliSessionProcess, park: ParkedState, frame: Record<string, unknown>): void {
  if (frame.type === "control_response" && isRecord(frame.response) && typeof frame.response.request_id === "string") {
    park.controls.get(frame.response.request_id)?.(frame.response.subtype === "success")
    return
  }
  if (frame.type === "result") {
    park.busy = false
    for (const wake of [...park.waiters]) wake()
    return
  }
  if (frame.type !== "system") return
  if (frame.subtype === "init") park.busy = true
  else if (frame.subtype === "background_tasks_changed" && Array.isArray(frame.tasks)) {
    const tasks = frame.tasks.map((task) => readTask(task, isRecord(task) && typeof task.task_id === "string" ? park.tasks.get(task.task_id) : undefined))
    if (tasks.every((task): task is ClaudeCliSessionProcessTask => task !== null)) {
      park.tasks.clear()
      for (const task of tasks) park.tasks.set(task.id, task)
    }
  } else if (frame.subtype === "task_started" && frame.is_backgrounded === true) {
    const task = readTask(frame)
    if (task) park.tasks.set(task.id, task)
  } else if ((frame.subtype === "task_notification" && CLAUDE_CLI_TASK_END_STATUSES.has(String(frame.status)))
    || (frame.subtype === "task_updated" && isRecord(frame.patch) && CLAUDE_CLI_TASK_END_STATUSES.has(String(frame.patch.status)))) {
    if (typeof frame.task_id === "string") park.tasks.delete(frame.task_id)
    // Its own words for what ended ("Background command … completed (exit code 0)"): the turn it wakes opens with them.
    if (frame.subtype === "task_notification") enqueueNativeNotice(entry, park, frame)
  }
}
function enqueueNativeNotice(entry: ReleasedClaudeCliSessionProcess, park: ParkedState, frame: Record<string, unknown>): void {
  if (entry.projectsRetained && frame.session_id !== undefined && frame.session_id !== entry.sessionId) return
  entry.noticeIngress.observe({ sessionId: entry.sessionId, previousRunId: entry.runId,
    workspaceId: park.workspaceId, conversationId: park.conversationId, caller: park.caller, sourceUuid: frame.uuid,
    notice: { taskId: typeof frame.task_id === "string" ? frame.task_id : null,
      status: typeof frame.status === "string" ? frame.status : null, summary: typeof frame.summary === "string" ? frame.summary.trim() : "" },
  }, park.noticePort, () => traceCodevalancheRun(entry.runId, "child.native_notice_pending", { reason: "durable_record_failed" }))
}

/**
 * The CLI started a turn by itself while no run listened. It becomes a run of
 * its own when the app's host can start one as the person who parked the
 * child; otherwise it runs unseen, as before, and the trace says why.
 */
function beginHarnessTurn(entry: ReleasedClaudeCliSessionProcess, park: ParkedState, trace: ClaudeCliRunTrace, nativeSessionId: unknown, topLevel = true): void {
  const observed = { text: "", runId: null, adopted: false, adoption: null } satisfies HarnessTurn
  // A top-level actual init is owed even when no admission host or caller remains.
  park.observedToken = observed
  if (topLevel) entry.projectsRetained?.capture(observed, nativeSessionId)
  const noticeCount = entry.noticeIngress.count()
  const host = readClaudeCliHarnessTurnHost()
  // A message the person sent already waits for this child: the CLI runs its own turn first.
  const reason = entry.projectsIdentityRevoked ? "no_caller" : entry.claimed ? "message_waiting" : !host ? "no_host" : park.caller === null || park.caller === undefined ? "no_caller" : null
  if (reason !== null || !host) {
    entry.projectsRetained?.diagnostic(observed, reason === "message_waiting" ? "message_waiting" : reason === "no_caller" ? "caller_unavailable" : "host_unavailable")
    trace(entry.runId, "child.harness_turn_unsurfaced", { reason: reason ?? "no_host", notices: noticeCount })
    return
  }
  const turn: HarnessTurn = observed
  park.turn = turn
  entry.projectsRetained?.changed()
  // Its permission requests wait for the run that shows it, instead of being refused.
  entry.bridge?.hold?.()
  trace(entry.runId, "child.harness_turn", { notices: noticeCount })
  const started = (async () => {
    if (entry.projectsRetained) {
      const persisted = await entry.projectsRetained.settleObserved(turn)
      if (park.turn !== turn || entry.park !== park || entry.projectsIdentityRevoked || entry.hasExited || park.caller == null) return
      if (persisted === "failed") { entry.projectsRetained.diagnostic(turn, "host_not_committed"); return }
    }
    const notices = await entry.noticeIngress.persist(park.noticePort ?? host)
    const acknowledgeNotices = entry.noticeIngress.captureAcknowledgement(park.noticePort ?? host, notices)
    if (park.turn !== turn || entry.park !== park || entry.projectsIdentityRevoked) return
    const request: ClaudeCliHarnessTurnStart = {
      sessionId: entry.sessionId,
      previousRunId: entry.runId,
      notices,
      caller: park.caller,
      readAdoption: () => turn.adoption,
      assign: (runId) => {
        if (park.turn !== turn || turn.runId !== null || !runId || entry.projectsIdentityRevoked) return
        turn.runId = runId
        park.journalHooks?.assignRun(runId)
        pendingHarnessRuns().add(runId)
        noteClaudeCliHarnessTurnRun({ workspaceId: park.workspaceId, conversationId: park.conversationId, runId })
        trace(entry.runId, "child.harness_turn_assigned", { runId })
        wakeSession(entry.sessionId)
        entry.projectsRetained?.assigned(turn, runId)
      },
    }
    turn.request = request
    entry.projectsRetained?.attachStart(request, turn)
    const commit = await host.start(request)
    if (!commit) entry.projectsRetained?.diagnostic(turn, "host_not_committed")
    if (commit && turn.adoption && (["runId", "previousRunId", "sessionId", "incarnationId"] as const).every((key) => turn.adoption![key] === commit.adoption?.[key])) await acknowledgeNotices(commit)
  })()
  void started.catch(() => { entry.projectsRetained?.diagnostic(turn, "host_failed"); trace(entry.runId, "child.harness_turn_pending", { notices: noticeCount }) }).then(() => {
    if (turn.runId !== null) pendingHarnessRuns().delete(turn.runId)
    // The run ended, or never started, without taking the turn: it runs on unseen, and nothing waits for it.
    if (park.turn !== turn || turn.adopted || entry.park !== park) return
    park.turn = null
    if (park.observedToken === turn) park.observedToken = null
    entry.projectsRetained?.changed()
    trace(entry.runId, "child.harness_turn_unsurfaced", { reason: turn.runId ? "run_did_not_adopt" : "run_not_started", notices: noticeCount })
    entry.bridge?.route(null)
    wakeSession(entry.sessionId)
    park.drain()
  })
}

function startParkedReader(entry: ReleasedClaudeCliSessionProcess, park: ParkedState, trace: ClaudeCliRunTrace): () => void {
  const decoder = new StringDecoder("utf8")
  let buffered = ""
  let draining = false
  let expectingTurn: ReturnType<typeof setTimeout> | null = null
  const stopExpectingTurn = () => {
    if (expectingTurn !== null) clearTimeout(expectingTurn)
    expectingTurn = null
  }
  const drainIfDone = () => {
    // The child lives as long as its background work, or its idle hold (C6, claudeCliIdleKeep.ts): neither left and idle, it ends.
    // A turn the CLI started by itself, or is about to, first goes to the run that shows it.
    if (draining || park.busy || park.turn || expectingTurn !== null || park.tasks.size > 0 || entry.claimed || holdsClaudeCliIdleChild(entry.child, drainIfDone)) return
    if (hasClaudeCliProjectsWork(park.projectsWork, (operation) => trace(entry.runId, "child.projects_work_callback_failed", { operation }))) return
    draining = true
    trace(entry.runId, "child.parked_drained", {})
    try { park.stdin.end() } catch {
      // Already gone.
      reportLegacyClaudeFailure("parked-stdin-end")
    }
  }
  park.drain = drainIfDone
  park.readTail = () => buffered
  const onStdout = (chunk: unknown) => {
    buffered += chunk instanceof Uint8Array ? decoder.write(chunk as Buffer) : String(chunk)
    let newline = buffered.indexOf("\n")
    while (newline >= 0) {
      const raw = buffered.slice(0, newline + 1)
      const line = raw.trim()
      buffered = buffered.slice(newline + 1)
      newline = buffered.indexOf("\n")
      let frame: unknown = null
      if (line) {
        try { frame = JSON.parse(line) } catch { frame = null }
      }
      // The CLI's own turn begins while no run drives the child (no message is being handed over).
      if (isRecord(frame) && frame.type === "system" && frame.subtype === "init" && !park.busy && !park.turn) {
        stopExpectingTurn()
        if (!entry.claimed) park.journalHooks?.beginAutonomousTurn()
        beginHarnessTurn(entry, park, trace, frame.session_id, frame.parent_tool_use_id === undefined || frame.parent_tool_use_id === null)
      }
      const handledHook = isRecord(frame) && frame.type === "control_request" && typeof frame.request_id === "string"
        && isRecord(frame.request) && park.journalHooks?.handle(frame.request_id, frame.request, () => park.stdin)
      if (park.turn && !handledHook) park.turn.text += raw
      const taskCount = park.tasks.size
      if (isRecord(frame)) observeParkedFrame(entry, park, frame)
      if (isRecord(frame) && frame.type === "result") park.observedToken = null
      // #171: the record a restart would leave behind says how much work it would end.
      if (park.tasks.size !== taskCount && entry.park === park) recordParkedWork(entry, park)
      // A notification wakes the CLI's main agent, as in the terminal: wait for that turn, boundedly.
      if (isRecord(frame) && frame.type === "system" && frame.subtype === "task_notification" && !park.busy && !park.turn
        && expectingTurn === null && readClaudeCliHarnessTurnHost() && park.caller !== null && park.caller !== undefined) {
        expectingTurn = setTimeout(() => { expectingTurn = null; drainIfDone() }, CLAUDE_CLI_HARNESS_TURN_EXPECT_MS)
        expectingTurn.unref?.()
      }
      entry.projectsRetained?.changed()
    }
    drainIfDone()
  }
  const onStderr = () => { /* drained, so a full pipe never blocks the child */ }
  entry.child.stdout?.on("data", onStdout)
  entry.child.stderr?.on("data", onStderr)
  const unwatchProjects = watchClaudeCliProjectsWork(park.projectsWork, drainIfDone,
    (operation) => trace(entry.runId, "child.projects_work_callback_failed", { operation }))
  queueMicrotask(drainIfDone)
  return () => {
    draining = true
    unwatchProjects()
    stopExpectingTurn()
    const stdout = entry.child.stdout as { removeListener?: (event: "data", handler: (chunk: unknown) => void) => void } | null
    const stderr = entry.child.stderr as { removeListener?: (event: "data", handler: () => void) => void } | null
    stdout?.removeListener?.("data", onStdout)
    stderr?.removeListener?.("data", onStderr)
  }
}

/** #171: this process holds the child's background work (claudeCliParkedWorkLedger.ts). */
function recordParkedWork(entry: ReleasedClaudeCliSessionProcess, park: ParkedState): void {
  noteClaudeCliParkedWork({ sessionId: entry.sessionId, runId: entry.runId, workspaceId: park.workspaceId,
    conversationId: park.conversationId, taskCount: park.tasks.size })
}

function endPark(entry: ReleasedClaudeCliSessionProcess): void {
  const park = entry.park
  if (!park) return
  entry.park = null
  forgetClaudeCliParkedWork(entry.sessionId)
  park.detach()
  park.releaseIdentity()
  for (const wake of [...park.waiters]) wake()
  for (const answer of [...park.controls.values()]) answer(false)
  wakeSession(entry.sessionId)
}

/** Native may report root exit before delivering final chunks from the same poll. Persistence alone drains those chunks. */
function drainProjectsTurnAfterExit(entry: ReleasedClaudeCliSessionProcess, park: ParkedState): void {
  if (!entry.projectsRetained?.hasPersistence()) return
  const decoder = new StringDecoder("utf8")
  let buffered = park.readTail(), busy = park.busy, discarding = false
  const onData = (chunk: unknown) => {
    buffered += chunk instanceof Uint8Array ? decoder.write(chunk as Buffer) : String(chunk)
    let end: number
    while ((end = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, end); buffered = buffered.slice(end + 1)
      if (discarding) { discarding = false; continue }
      let frame: unknown
      try { frame = JSON.parse(line) } catch { continue }
      if (!isRecord(frame)) continue
      if (frame.type === "system" && frame.subtype === "task_notification" && CLAUDE_CLI_TASK_END_STATUSES.has(String(frame.status))) enqueueNativeNotice(entry, park, frame)
      if (frame.type === "result") busy = false
      if (frame.type === "system" && frame.subtype === "init" && !busy && frame.session_id === entry.sessionId
        && (frame.parent_tool_use_id === undefined || frame.parent_tool_use_id === null)) {
        busy = true
        entry.projectsRetained?.captureExited(Object.freeze({}), frame.session_id)
      }
    }
    // This parser retains no transcript and cannot accumulate an unterminated native message without bound.
    if (buffered.length > 65536) {
      buffered = ""; discarding = true
      traceCodevalancheRun(entry.runId, "child.native_notice_pending", { reason: "native_frame_too_large" })
    }
  }
  entry.child.stdout?.on("data", onData)
  const detach = () => {
    const stdout = entry.child.stdout as { removeListener?: (event: "data", listener: (chunk: unknown) => void) => void } | null
    stdout?.removeListener?.("data", onData)
  }
  ;(entry.child as { once?: (event: "close", listener: () => void) => unknown }).once?.("close", detach)
}

/**
 * Records a child whose run went terminal while the process was still alive.
 * Must be called synchronously from the release, while the run still listens
 * to the child, so its real exit cannot slip between the two listeners. Called
 * with `park`, it keeps the child's stdin open for the next run of the session.
 */
type ClaudeCliSessionChildRegistration = {
  sessionId: string
  runId: string
  child: CodevalancheAgentExternalAgentChildProcessLike
  platform?: NodeJS.Platform
  terminateProcessTree?: NonNullable<Parameters<typeof terminateClaudeCliChildProcessTree>[1]>["terminateProcessTree"]
  trace?: ClaudeCliRunTrace
}

function ensureSessionChildEntry(input: ClaudeCliSessionChildRegistration, activeOwner: boolean, originalLease?: unknown): ReleasedClaudeCliSessionProcess {
  const trace = input.trace ?? traceCodevalancheRun
  const registry = releasedProcesses()
  let entry = releasedChildren().get(input.child)
  if (!entry || entry.hasExited) {
    let markExited: () => void = () => {}
    const exited = new Promise<void>((resolve) => { markExited = resolve })
    const created: ReleasedClaudeCliSessionProcess = {
      runId: input.runId,
      sessionId: input.sessionId,
      pid: typeof input.child.pid === "number" ? input.child.pid : null,
      child: input.child,
      terminate: () => terminateClaudeCliChildProcessTree(input.child, {
        platform: input.platform,
        terminateProcessTree: input.terminateProcessTree,
      }),
      exited,
      hasExited: false,
      adopted: activeOwner,
      retirementCaptured: !activeOwner,
      releaseTrace: trace,
      originalExecutionSourceLease: Object.freeze({ captured: true as const, value: originalLease }),
      claimed: false,
      bridge: null,
      park: null,
      noticeIngress: createClaudeCliNativeNoticeIngress(),
    }
    entry = created
    releasedChildren().set(input.child, created)
    input.child.on("exit", (code) => {
      if (created.hasExited) return
      created.hasExited = true
      if (!created.rejectedClaim && registry.get(created.sessionId) === created) registry.delete(created.sessionId)
      if (created.park) drainProjectsTurnAfterExit(created, created.park)
      endPark(created)
      void created.noticeIngress.release("exited").catch(() => trace(created.runId, "child.native_notice_pending", { reason: "durable_record_failed" }))
      if (drivenSessions().get(created.sessionId)?.entry === created) drivenSessions().delete(created.sessionId)
      wakeSession(created.sessionId)
      void created.bridge?.release().catch(() => undefined)
      markExited()
      created.projectsRetained?.changed()
      // The real exit, late but true: the only place a released child earns it.
      // A child a run is driving again is that run's to report.
      if (!created.adopted) (created.releaseTrace ?? trace)(created.runId, "child.exited", { ok: true, exitCode: typeof code === "number" ? code : null, afterRelease: true })
    })
  }
  return entry
}

/** Refusal only; a failed owned cleanup never restores pointer eligibility. */
function refuseClaudeCliSessionProcessOriginalExecutionSourceLease(child: object): void {
  const entry = releasedChildren().get(child)
  if (entry) entry.originalExecutionSourceRetired = true
}

export function registerReleasedClaudeCliSessionProcess(input: ClaudeCliSessionChildRegistration & { park?: ClaudeCliSessionProcessPark }): void {
  const trace = input.trace ?? traceCodevalancheRun, registry = releasedProcesses()
  if (input.park?.projectsAnchor) bindClaudeCliProjectsRetainedAnchor(input.child, input.park.projectsAnchor, input.sessionId, null)
  const entry = ensureSessionChildEntry(input, false)
  if (!entry.retirementCaptured) {
    entry.terminate = () => terminateClaudeCliChildProcessTree(input.child, { platform: input.platform, terminateProcessTree: input.terminateProcessTree })
    entry.retirementCaptured = true
    entry.releaseTrace = trace
  }
  entry.runId = input.runId
  entry.sessionId = input.sessionId
  entry.adopted = false
  entry.projectsClaimTurn = null
  registry.set(input.sessionId, entry)
  // The run that drove the child for a turn of the CLI's own let it go: a waiting message may claim it now.
  if (drivenSessions().get(input.sessionId)?.entry === entry) drivenSessions().delete(input.sessionId)
  const retainedEntry = entry
  const retainedScope = input.park ? { workspaceId: input.park.workspaceId, conversationId: input.park.conversationId } : null
  entry.projectsRetained ??= createClaudeCliProjectsRetainedProducer(input.child, input.sessionId, () => {
    if (retainedEntry.rejectedClaim && registry.get(retainedEntry.sessionId) === retainedEntry) {
      return { drivingRunId: retainedEntry.runId, nativeTaskCount: null, turnPhase: "unknown_cleanup", cleanupUnknown: true }
    }
    if (retainedEntry.hasExited) return null
    const park = retainedEntry.park
    if (park) return { drivingRunId: retainedEntry.runId, nativeTaskCount: park.tasks.size,
      turnPhase: park.turn ? park.turn.runId ? "assigned" : "observed" : park.busy || park.observedToken ? "observed" : "idle", cleanupUnknown: retainedEntry.projectsIdentityRevoked === true,
      turn: park.turn ?? park.observedToken, assignedRunId: park.turn?.runId, parking: park }
    if (retainedEntry.adopted) {
      const currentTaskCount = readClaudeCliProjectsRetainedChildTaskCount(retainedEntry.child)
      const nativeTaskCount = currentTaskCount === undefined ? retainedEntry.projectsClaimTaskCount ?? null : currentTaskCount
      return { drivingRunId: retainedEntry.runId, nativeTaskCount,
        turnPhase: "claimed", cleanupUnknown: nativeTaskCount === null || retainedEntry.projectsIdentityRevoked === true, claimedTurn: retainedEntry.projectsClaimTurn }
    }
    return null
  }, retainedScope ? (runId) => retireClaimedSessionProcess(retainedEntry, retainedScope, runId, trace) : undefined) ?? undefined
  if (input.park && !entry.park) startPark(entry, input.park, trace)
  entry.projectsRetained?.changed()
  wakeSession(input.sessionId)
}

function startPark(parked: ReleasedClaudeCliSessionProcess, input: ClaudeCliSessionProcessPark, trace: ClaudeCliRunTrace): void {
  parked.bridge = input.bridge
  const host = readClaudeCliHarnessTurnHost()
  const park: ParkedState = {
    journalHooks: input.journalHooks,
    stdin: input.stdin,
    fingerprint: input.fingerprint,
    model: input.model,
    permissionMode: input.permissionMode,
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    tasks: new Map(input.tasks.map((task) => [task.id, task])),
    projectsWork: input.projectsWork,
    busy: false,
    waiters: new Set(),
    controls: new Map(),
    caller: parked.projectsIdentityRevoked ? null : input.caller ?? null,
    noticePort: host?.captureNoticeIngress?.({ sessionId: parked.sessionId, previousRunId: parked.runId,
      workspaceId: input.workspaceId, conversationId: input.conversationId, caller: input.caller ?? null }) ?? host,
    turn: null,
    observedToken: null,
    readTail: () => "",
    drain: () => {},
    detach: () => {},
    releaseIdentity: () => {},
  }
  parked.park = park
  park.noticePort ??= parked.projectsRetained?.captureNoticeIngress(park) ?? null
  recordParkedWork(parked, park)
  parked.bridge?.route(null)
  trace(parked.runId, "child.parked", { pid: parked.pid, taskCount: park.tasks.size })
  park.detach = startParkedReader(parked, park, trace)
  // A sign-out or an account switch ends a parked child like any run of its identity.
  park.releaseIdentity = registerCodevalancheDesktopAgentRunIdentity({
    runId: `claude-session-process:${parked.sessionId}`,
    ...(parked.projectsRetained ? { principal: parked.projectsIdentityRevoked ? null : capturedParkPrincipal(park.caller) } : {}),
    abort: () => {
      if (!parked.projectsRetained) { void retireReleasedClaudeCliSessionProcess({ sessionId: parked.sessionId, runId: parked.runId, trace }); return }
      // Refuse synchronously, before owned cleanup can await/fail. This latch belongs to the child, not today's login.
      parked.projectsIdentityRevoked = true
      park.caller = null
      for (const wake of [...park.waiters]) wake()
      for (const answer of [...park.controls.values()]) answer(false)
      parked.projectsRetained.changed()
      wakeSession(parked.sessionId)
      void retireSessionProcessEntry(parked, { sessionId: parked.sessionId, runId: parked.runId, trace, ownedOnly: true }).catch(() => {})
    },
  })
}

/**
 * Ends the released child of `sessionId`, if one is still alive, before a new
 * child is spawned for the same session. Answers null when there was none,
 * otherwise whether it is confirmed gone, with the background work that ended
 * with it; a caller must not spawn when it is not.
 */
async function retireReleasedClaudeCliSessionProcess(input: {
  sessionId: string
  runId: string
  /** How long an unconfirmed termination may still be confirmed by the exit itself. */
  exitGraceMs?: number
  trace?: ClaudeCliRunTrace
}): Promise<{ previousRunId: string; terminated: boolean; tasks: readonly ClaudeCliSessionProcessTask[] } | null> {
  const registry = releasedProcesses()
  const entry = registry.get(input.sessionId)
  if (!entry) return null
  return retireSessionProcessEntry(entry, input)
}

async function retireSessionProcessEntry(entry: ReleasedClaudeCliSessionProcess, input: {
  sessionId: string; runId: string; exitGraceMs?: number; trace?: ClaudeCliRunTrace; ownedOnly?: boolean
}) {
  refuseClaudeCliSessionProcessOriginalExecutionSourceLease(entry.child)
  const registry = releasedProcesses()
  const tasks = entry.park ? [...entry.park.tasks.values()] : []
  const ownedOnly = input.ownedOnly || !!entry.rejectedClaim
  let terminated = false
  try {
    terminated = ownedOnly
      ? await entry.child.stopOwned?.() === true && await entry.child.waitOwnedClosed?.() === true
      : await entry.terminate()
  } catch { terminated = false }
  if (!terminated && !ownedOnly) {
    let timer: ReturnType<typeof setTimeout> | null = null
    terminated = await Promise.race([
      entry.exited.then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), input.exitGraceMs ?? 2_000) }),
    ])
    if (timer !== null) clearTimeout(timer)
  }
  if (terminated) {
    endPark(entry)
    await waitForClosedAgentTurnJournal(entry.child)
  }
  if (terminated && registry.get(input.sessionId) === entry) registry.delete(input.sessionId)
  if (terminated) {
    entry.adopted = false
    confirmClaudeCliProjectsRetainedChildClosed(entry.child, ownedOnly)
  }
  entry.projectsRetained?.changed()
  ;(input.trace ?? traceCodevalancheRun)(input.runId, "child.released_retired", {
    previousRunId: entry.runId,
    pid: entry.pid,
    terminated,
  })
  return { previousRunId: entry.runId, terminated, tasks }
}

/** A rejected claim still belongs to this registry until owned closure is confirmed. */
async function retireClaimedSessionProcess(entry: ReleasedClaudeCliSessionProcess, context: Pick<ParkedState, "workspaceId" | "conversationId">,
  runId: string, trace: ClaudeCliRunTrace): Promise<boolean> {
  entry.adopted = false
  entry.rejectedClaim = { workspaceId: context.workspaceId, conversationId: context.conversationId }
  if (!releasedProcesses().has(entry.sessionId)) releasedProcesses().set(entry.sessionId, entry)
  entry.projectsRetained?.changed()
  const retired = await retireSessionProcessEntry(entry, { sessionId: entry.sessionId, runId, trace, ownedOnly: true })
  if (!retired.terminated && !releasedProcesses().has(entry.sessionId)) releasedProcesses().set(entry.sessionId, entry)
  if (retired.terminated && drivenSessions().get(entry.sessionId)?.entry === entry) drivenSessions().delete(entry.sessionId)
  entry.projectsRetained?.changed()
  return retired.terminated
}

/**
 * Ends every parked child of a conversation (or of a whole workspace): the
 * conversation was deleted, the project removed, or another session of the
 * same conversation is about to start. Answers the background work that ended.
 */
export async function retireClaudeCliSessionProcessesForConversation(input: {
  workspaceId: string
  conversationId?: string
  exceptSessionId?: string
  runId?: string
  trace?: ClaudeCliRunTrace
  /** Fresh owner availability may change while another child retirement awaits. */
  beforeRetire?: () => void
}): Promise<{ terminated: boolean; tasks: ClaudeCliSessionProcessTask[] }> {
  const tasks: ClaudeCliSessionProcessTask[] = []
  let terminated = true
  for (const [sessionId, entry] of [...releasedProcesses()]) {
    const park = entry.park ?? entry.rejectedClaim
    if (!park || sessionId === input.exceptSessionId || park.workspaceId !== input.workspaceId) continue
    if (input.conversationId !== undefined && park.conversationId !== input.conversationId) continue
    input.beforeRetire?.()
    const retired = await retireReleasedClaudeCliSessionProcess({ sessionId, runId: input.runId ?? entry.runId, trace: input.trace })
    if (retired && !retired.terminated) terminated = false
    if (retired?.terminated) tasks.push(...retired.tasks)
  }
  return { terminated, tasks }
}

function writeControl(entry: ReleasedClaudeCliSessionProcess, park: ParkedState, request: Record<string, unknown>, signal: AbortSignal): Promise<boolean> {
  const requestId = `codevalanche_${String(request.subtype)}_${Math.random().toString(36).slice(2)}`
  return new Promise<boolean>((resolve) => {
    let open = true
    const done = (ok: boolean) => {
      if (!open) return
      open = false
      park.controls.delete(requestId)
      clearTimeout(timer)
      signal.removeEventListener("abort", aborted)
      settleClaudeCliProjectsSelectionControl(entry.child, requestId, ok && !signal.aborted ? "ack_success" : "unanswered")
      resolve(ok && !signal.aborted)
    }
    const aborted = () => done(false)
    const timer = setTimeout(() => done(false), CLAUDE_CLI_CONTROL_RESPONSE_TIMEOUT_MS)
    park.controls.set(requestId, done)
    signal.addEventListener("abort", aborted, { once: true })
    if (signal.aborted) { done(false); return }
    try {
      beginClaudeCliProjectsSelectionControl(entry.child, { requestId, request })
      park.stdin.write(`${JSON.stringify({ type: "control_request", request_id: requestId, request })}\n`)
    } catch {
      done(false)
    }
  })
}

/**
 * The next run of a session asks for its parked child. Exactly one run gets
 * it: the answer is `adopted` (the run now writes into it), `retired` (it could
 * not be adopted and was ended, or could not be ended and must not be raced:
 * `terminated: false`) or null (nothing parked, or the run was stopped while
 * it waited). A model or permission-mode change is applied natively first.
 */
export async function claimClaudeCliSessionProcess(input: {
  sessionId: string
  runId: string
  /** Null: this run cannot adopt any child (another route); one that is parked is ended. */
  fingerprint: string | null
  projectsOwnerKey?: string
  model: string | null
  permissionMode: string | null
  signal: AbortSignal
  trace?: ClaudeCliRunTrace
}): Promise<
  | { kind: "adopted"; previousRunId: string; child: CodevalancheAgentExternalAgentChildProcessLike; stdin: ClaudeCliSessionProcessInput; tasks: readonly ClaudeCliSessionProcessTask[]; bridge: ClaudeCliSessionProcessBridgeLease | null; harnessTurn?: ClaudeCliHarnessTurnAdoption; projectsRetainedClaim?: ClaudeCliProjectsRetainedClaimFact; retire(): Promise<boolean> }
  | { kind: "retired"; previousRunId: string; terminated: boolean; tasks: readonly ClaudeCliSessionProcessTask[] }
  | null
> {
  const trace = input.trace ?? traceCodevalancheRun
  // A turn the CLI started by itself is a run of its own: a message waits for it, as typed input waits in the terminal.
  if (harnessTurnHolds(input.sessionId, input.runId)) {
    trace(input.runId, "child.harness_turn_waited", {})
    while (harnessTurnHolds(input.sessionId, input.runId) && !input.signal.aborted) await waitForSession(input.sessionId, input.signal)
    if (input.signal.aborted) return null
  }
  const entry = releasedProcesses().get(input.sessionId)
  if (!entry) return null
  if (entry.rejectedClaim || entry.projectsIdentityRevoked) return { kind: "retired", previousRunId: entry.runId, terminated: false, tasks: [] }
  if (entry.park?.turn && entry.park.turn.runId === input.runId) {
    if (entry.park.projectsWork?.ownerKey !== input.projectsOwnerKey) {
      const retired = await retireReleasedClaudeCliSessionProcess({ sessionId: input.sessionId, runId: input.runId, trace })
      return retired ? { kind: "retired", ...retired } : null
    }
    return adoptHarnessTurn(entry, entry.park, input.runId, trace)
  }
  // Its turn is gone (the child was ended meanwhile): the notice it carries must never reach the child as a message.
  if (pendingHarnessRuns().has(input.runId)) return null
  // One writer per session: a child another run is adopting is never raced.
  if (entry.claimed) return { kind: "retired", previousRunId: entry.runId, terminated: false, tasks: [] }
  const retire = async () => {
    const retired = await retireReleasedClaudeCliSessionProcess({ sessionId: input.sessionId, runId: input.runId, trace })
    return retired ? { kind: "retired" as const, ...retired } : null
  }
  const park = entry.park
  if (!park || input.fingerprint === null || park.fingerprint !== input.fingerprint) return retire()
  entry.claimed = true
  let applied = true
  try {
    // A turn of the CLI's own is running: the message waits for its result, as typed input does.
    while (park.busy && entry.park === park && !input.signal.aborted && !entry.projectsIdentityRevoked) {
      await new Promise<void>((resolve) => {
        const wake = () => { park.waiters.delete(wake); input.signal.removeEventListener("abort", wake); resolve() }
        park.waiters.add(wake)
        input.signal.addEventListener("abort", wake, { once: true })
      })
    }
    if (entry.projectsIdentityRevoked) return { kind: "retired", previousRunId: entry.runId, terminated: false, tasks: [] }
    if (entry.park !== park || input.signal.aborted) return null
    if (input.model && park.model !== input.model) {
      applied = await writeControl(entry, park, { subtype: "set_model", model: input.model }, input.signal)
      if (entry.projectsIdentityRevoked) return { kind: "retired", previousRunId: entry.runId, terminated: false, tasks: [] }
      if (applied) park.model = input.model
    }
    if (applied && input.permissionMode && park.permissionMode !== input.permissionMode) {
      applied = await writeControl(entry, park, { subtype: "set_permission_mode", mode: input.permissionMode }, input.signal)
      if (entry.projectsIdentityRevoked) return { kind: "retired", previousRunId: entry.runId, terminated: false, tasks: [] }
      if (applied) park.permissionMode = input.permissionMode
    }
    if (entry.park !== park || input.signal.aborted) return null
  } finally {
    entry.claimed = false
    queueMicrotask(park.drain)
  }
  if (!applied) {
    trace(input.runId, "child.adoption_refused", { previousRunId: entry.runId })
    return retire()
  }
  const tasks = [...park.tasks.values()]
  const previousRunId = entry.runId
  endPark(entry)
  void entry.noticeIngress.release("claimed").catch(() => trace(input.runId, "child.native_notice_pending", { reason: "durable_record_failed" }))
  if (releasedProcesses().get(input.sessionId) === entry) releasedProcesses().delete(input.sessionId)
  entry.adopted = true
  entry.runId = input.runId
  entry.projectsClaimTurn = null
  entry.projectsClaimTaskCount = tasks.length
  entry.projectsRetained?.changed()
  trace(input.runId, "child.adopted", { previousRunId, pid: entry.pid, taskCount: tasks.length })
  return { kind: "adopted", previousRunId, child: entry.child, stdin: park.stdin, tasks, bridge: entry.bridge,
    retire: () => retireClaimedSessionProcess(entry, park, input.runId, trace) }
}

/** What the run of a turn the CLI started by itself takes over with the child. */
type ClaudeCliHarnessTurnAdoption = {
  /** Everything the child wrote since the turn began, the line it is still writing included: read first. */
  readonly replay: string
  /** The child's own launch, which this run did not make: it parks again as what it is. */
  readonly fingerprint: string
  readonly model: string | null
  readonly permissionMode: string | null
}

function adoptHarnessTurn(entry: ReleasedClaudeCliSessionProcess, park: ParkedState, runId: string, trace: ClaudeCliRunTrace) {
  const turn = park.turn!
  turn.adopted = true
  pendingHarnessRuns().delete(runId)
  const harnessTurn: ClaudeCliHarnessTurnAdoption = {
    replay: turn.text + park.readTail(),
    fingerprint: park.fingerprint,
    model: park.model,
    permissionMode: park.permissionMode,
  }
  turn.adoption = { runId, replay: harnessTurn.replay, previousRunId: entry.runId, sessionId: entry.sessionId, incarnationId: entry.noticeIngress.incarnationId }
  const tasks = [...park.tasks.values()]
  const previousRunId = entry.runId
  endPark(entry)
  void entry.noticeIngress.release("claimed").catch(() => trace(runId, "child.native_notice_pending", { reason: "durable_record_failed" }))
  if (releasedProcesses().get(entry.sessionId) === entry) releasedProcesses().delete(entry.sessionId)
  entry.adopted = true
  entry.runId = runId
  drivenSessions().set(entry.sessionId, { runId, workspaceId: park.workspaceId, conversationId: park.conversationId, entry, turn })
  entry.projectsClaimTurn = turn
  entry.projectsClaimTaskCount = tasks.length
  const projectsRetainedClaim = entry.projectsRetained?.claimed(turn, runId) ?? undefined
  trace(runId, "child.adopted", { previousRunId, pid: entry.pid, taskCount: tasks.length, harnessTurn: true })
  return { kind: "adopted" as const, previousRunId, child: entry.child, stdin: park.stdin, tasks, bridge: entry.bridge, harnessTurn,
    ...(projectsRetainedClaim ? { projectsRetainedClaim } : {}),
    retire: () => retireClaimedSessionProcess(entry, park, runId, trace) }
}

/**
 * The run's background-work reporters for `runClaudeCliChild`. W2-A04: they
 * REPORT; none of them ends a run or kills anything. The release additionally
 * records the still-living child for its session (#8).
 */
export function createClaudeCliBackgroundWorkReporters(input: {
  runId: string
  sessionId: string
  child: CodevalancheAgentExternalAgentChildProcessLike
  emitStdout: (line: string) => void
  trace?: ClaudeCliRunTrace
  /**
   * The run-owner cancel race (codevalancheAgentAnsweredStop.ts): when the
   * person's Stop reaches a run whose answer is already complete -- held on its
   * background work, or settled and writing its last steps -- it is said in
   * the abort's own tick, before the cancel route can journal a cancel.
   */
  answeredAtStop?: { signal: AbortSignal; isStopRequested: () => boolean; hasAnswer: () => boolean }
}) {
  const trace = input.trace ?? traceCodevalancheRun
  if (input.answeredAtStop) watchCodevalancheAgentRunAnsweredAtStop({ runId: input.runId, ...input.answeredAtStop })
  const emit = (state: "foreground_command" | "foreground_command_ended" | "held" | "released", taskCount: number, tasks: readonly ClaudeCliBackgroundTask[]) => {
    input.emitStdout(`${buildCodevalancheHarnessBackgroundWorkEnvelope({ source: "claude_cli", state, taskCount, tasks })}\n`)
  }
  return {
    onForegroundCommandNotice: (watch: { taskId: string; description: string | null }) => {
      trace(input.runId, "turn.foreground_command_holding", { taskId: watch.taskId })
      emit("foreground_command", 1, [{ id: watch.taskId, description: watch.description }])
    },
    onForegroundCommandEnded: (ended: { taskId: string }) => {
      trace(input.runId, "turn.foreground_command_ended", { taskId: ended.taskId })
      emit("foreground_command_ended", 0, [{ id: ended.taskId, description: null }])
    },
    onBackgroundHoldStarted: (held: { taskCount: number; tasks: readonly ClaudeCliBackgroundTask[] }) => {
      trace(input.runId, "turn.background_hold_started", { taskCount: held.taskCount })
      emit("held", held.taskCount, held.tasks)
    },
    onBackgroundHoldReleased: (release: { taskCount: number; tasks: readonly ClaudeCliBackgroundTask[] }) => {
      trace(input.runId, "turn.background_hold_released", { taskCount: release.taskCount })
      emit("released", release.taskCount, release.tasks)
      registerReleasedClaudeCliSessionProcess({ sessionId: input.sessionId, runId: input.runId, child: input.child, trace })
    },
  }
}
