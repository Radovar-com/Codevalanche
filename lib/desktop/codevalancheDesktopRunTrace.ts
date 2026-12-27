import { getEnvironment } from '../config/environment.ts'
import path from "node:path"

import {
  appendRotatingLogLine,
  type AppendRotatingLogLineInput,
} from "../observability/rotatingFile.ts"

/**
 * A plain step trace for one agent run, written under the user-data
 * directory next to main.log.
 *
 * The durable event log records what a run PROVED (started, a tool requested,
 * a result); it says nothing about where a run is stuck between two of those
 * proofs. In the installed app the sidecar's stdout is closed, so when a run
 * sat at "tool.requested" for minutes with no CLI process ever appearing,
 * there was no way to say which of the six steps before the spawn had not
 * returned. This trace is that way: one JSON line per step, best-effort,
 * never throwing, never on the run's critical path.
 */

import { readCodevalancheAgentRunStatusCapabilities } from "../agent/codevalancheAgentRunStatusTable.ts"
import type { CodevalancheAgentRunState } from "../agent/codevalancheAgentPlatformKernel.ts"
import {
  observeCodevalancheStageTimerFirstToken,
  observeCodevalancheStageTimerJournalEvent,
  observeCodevalancheStageTimerStep,
  observeCodevalancheStageTimerStop,
} from "./codevalancheDesktopStageTimers.ts"

export const CODEVALANCHE_RUN_TRACE_LOG_RELATIVE_PATH = path.join("logs", "run-trace.log")

export function resolveCodevalancheRunTraceLogPath(env: NodeJS.ProcessEnv = getEnvironment()): string | null {
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!userDataDir || !path.isAbsolute(userDataDir)) return null
  return path.join(userDataDir, CODEVALANCHE_RUN_TRACE_LOG_RELATIVE_PATH)
}

export type TraceDetails = Record<string, string | number | boolean | null>

/**
 * Appends one step. Details must already be free of secrets and prompt
 * bytes: this file is meant to be pasted into a bug report.
 *
 * A few steps also feed the turn's clock (see `RunTurnClock`): `run.enter`
 * starts a turn and names the app version that ran it, `spawn.start` is what
 * `first_token` is measured from, and a child's end after a Stop is the Stop's
 * `stop.process_ended`.
 */
export function traceCodevalancheRun(
  runId: string,
  step: string,
  details: TraceDetails = {},
  env: NodeJS.ProcessEnv = getEnvironment(),
): void {
  const logPath = resolveCodevalancheRunTraceLogPath(env)
  if (!logPath) return
  const nowMs = Date.now()
  observeCodevalancheStageTimerStep(runId, step, details, nowMs, env) // W6-TIMING: one record per turn, off this path
  if (step === "run.enter") {
    startRunTurnClock(runId, nowMs)
    // Self-report (9 Oct 2026, §4): no line said which build ran a turn.
    writeTraceLine(logPath, runId, step, { ...details, appVersion: readCodevalancheAppVersion(env) }, nowMs)
    return
  }
  writeTraceLine(logPath, runId, step, details, nowMs)
  if (step === "spawn.start") {
    const clock = runTurnClock(runId, nowMs)
    clock.spawnStartedAtMs ??= nowMs
  } else if (step === "child.exited" || step === "child.released") {
    const clock = runTurnClocks().get(runId)
    if (clock && clock.stopRequestedAtMs !== null && !clock.processEndTraced) {
      clock.processEndTraced = true
      writeTraceLine(logPath, runId, "stop.process_ended", { via: step, sinceStopMs: nowMs - clock.stopRequestedAtMs }, nowMs)
    }
  }
}

export async function appendCodevalancheRunTraceLine(
  input: AppendRotatingLogLineInput,
): Promise<void> {
  await appendRotatingLogLine({ ...input, directoryLifetime: "queue" })
}

/** What the first model output of a turn was. Codes only, never its text. */
export type CodevalancheRunFirstTokenSource =
  | "text_delta"
  | "thinking_delta"
  | "tool_input_delta"
  | "assistant_message"
  | "reasoning_delta"
  | "output_item"
  | "tool_call"

/**
 * `first_token`: the first model output of this turn, once per turn, measured
 * from `spawn.start` and from `run.enter`. The collectors computed this already
 * but published it only in the turn's final usage, so a turn that hung or was
 * stopped before its end never said whether the model had answered at all.
 */
export function traceCodevalancheRunFirstToken(
  runId: string,
  source: CodevalancheRunFirstTokenSource,
  env: NodeJS.ProcessEnv = getEnvironment(),
): void {
  const logPath = resolveCodevalancheRunTraceLogPath(env)
  if (!logPath) return
  const nowMs = Date.now()
  const clock = runTurnClock(runId, nowMs)
  if (clock.firstTokenTraced) return
  clock.firstTokenTraced = true
  observeCodevalancheStageTimerFirstToken(runId, source, nowMs)
  writeTraceLine(logPath, runId, "first_token", {
    source,
    sinceSpawnMs: clock.spawnStartedAtMs === null ? null : nowMs - clock.spawnStartedAtMs,
    sinceRunEnterMs: clock.enteredAtMs === null ? null : nowMs - clock.enteredAtMs,
  }, nowMs)
}

/**
 * `stop.requested`: a person pressed Stop. The first one of a turn; the reason
 * is kept only when it is a code (`user`), anything else is `other`.
 */
export function traceCodevalancheRunStopRequested(
  runId: string,
  input: { readonly liveChild: boolean; readonly reason: string },
  env: NodeJS.ProcessEnv = getEnvironment(),
): void {
  const logPath = resolveCodevalancheRunTraceLogPath(env)
  if (!logPath) return
  const nowMs = Date.now()
  const clock = runTurnClock(runId, nowMs)
  if (clock.stopRequestedAtMs !== null) return
  clock.stopRequestedAtMs = nowMs
  observeCodevalancheStageTimerStop(runId)
  writeTraceLine(logPath, runId, "stop.requested", {
    liveChild: input.liveChild,
    reason: /^[a-z][a-z0-9_.:-]{0,47}$/iu.test(input.reason) ? input.reason : "other",
  }, nowMs)
}

/** Tool spans use journal entries. Only the engine's projection at the
 * same cursor can finish a turn, including one where Stop lost to failure. */
export function traceCodevalancheRunEventAppended(
  event: {
    readonly runId: string
    readonly kind: string
    readonly seq: number
    readonly payload?: unknown
    readonly state?: Pick<CodevalancheAgentRunState, "runId" | "status">
    readonly stateSeq?: number
  },
  env: NodeJS.ProcessEnv = getEnvironment(),
): void {
  const state = event.state?.runId === event.runId && event.stateSeq === event.seq ? event.state : null
  const verdict = state && readCodevalancheAgentRunStatusCapabilities(state.status)
  const outcome = !verdict?.terminal ? undefined
    : verdict.outcome === "succeeded" ? "completed"
    : verdict.outcome === "stopped" ? "cancelled"
    : verdict.outcome === "failed" ? "failed" : undefined
  observeCodevalancheStageTimerJournalEvent(event, Date.now(), outcome)
  if (!state || !outcome) return
  const logPath = resolveCodevalancheRunTraceLogPath(env)
  if (!logPath) return
  const nowMs = Date.now()
  const clock = runTurnClock(event.runId, nowMs)
  if (clock.terminalWrittenAtMs !== null) return
  clock.terminalWrittenAtMs = nowMs
  writeTraceLine(logPath, event.runId, "run.terminal_written", {
    kind: `run.${state.status}`,
    seq: event.seq,
    sinceRunEnterMs: clock.enteredAtMs === null ? null : nowMs - clock.enteredAtMs,
    sinceStopMs: clock.stopRequestedAtMs === null ? null : nowMs - clock.stopRequestedAtMs,
  }, nowMs)
}

function writeTraceLine(logPath: string, runId: string, step: string, details: TraceDetails, nowMs: number): void {
  const line = `${JSON.stringify({ time: new Date(nowMs).toISOString(), runId, step, ...details })}\n`
  void appendCodevalancheRunTraceLine({ logPath, line })
    .catch(() => {
      // Tracing must never become the failure it exists to explain.
    })
}

function readCodevalancheAppVersion(env: NodeJS.ProcessEnv): string | null {
  // The shell hands its own version to the sidecar (`sidecar.rs`); a dev
  // server has only the package's.
  const version = env.CODEVALANCHE_DESKTOP_CURRENT_VERSION?.trim() || env.npm_package_version?.trim() || ""
  return /^[0-9A-Za-z.+-]{1,64}$/u.test(version) ? version : null
}

/**
 * What one turn of a run has traced so far, so each derived step is written
 * once and measured from the right moment. In memory, per process, at most
 * `MAX_RUN_TURN_CLOCKS` runs (the oldest is forgotten first). Kept in a global
 * cell because the route chunks that trace a Stop and the provider that traces
 * the child's end can be different copies of this module.
 */
type RunTurnClock = {
  enteredAtMs: number | null
  spawnStartedAtMs: number | null
  firstTokenTraced: boolean
  stopRequestedAtMs: number | null
  processEndTraced: boolean
  terminalWrittenAtMs: number | null
  transcriptWrites: number
}

const MAX_RUN_TURN_CLOCKS = 128
const RUN_TURN_CLOCKS_CELL = Symbol.for("codevalanche.desktop.runTrace.turnClocks.v1")

function runTurnClocks(): Map<string, RunTurnClock> {
  const scope = globalThis as { [RUN_TURN_CLOCKS_CELL]?: Map<string, RunTurnClock> }
  return scope[RUN_TURN_CLOCKS_CELL] ??= new Map()
}

function startRunTurnClock(runId: string, nowMs: number): RunTurnClock {
  const clocks = runTurnClocks()
  clocks.delete(runId)
  const clock: RunTurnClock = {
    enteredAtMs: nowMs,
    spawnStartedAtMs: null,
    firstTokenTraced: false,
    stopRequestedAtMs: null,
    processEndTraced: false,
    terminalWrittenAtMs: null,
    transcriptWrites: 0,
  }
  clocks.set(runId, clock)
  while (clocks.size > MAX_RUN_TURN_CLOCKS) {
    const oldest = clocks.keys().next().value
    if (oldest === undefined) break
    clocks.delete(oldest)
  }
  return clock
}

/** The run's current turn; one begun here (no `run.enter` seen) has no entry time. */
function runTurnClock(runId: string, nowMs: number): RunTurnClock {
  const existing = runTurnClocks().get(runId)
  if (existing) return existing
  const clock = startRunTurnClock(runId, nowMs)
  clock.enteredAtMs = null
  return clock
}
