import { getEnvironment } from '../config/environment.ts'
import { createHash } from "node:crypto"
import path from "node:path"

import { appendRotatingLogLine } from "../observability/rotatingFile.ts"
import { isCodevalancheFeatureRemotelyDisabled } from "./codevalancheDesktopRemoteKillSwitch.ts"

/**
 * W6-TIMING (item 9): one stage-timer record per agent turn.
 *
 * The run trace (`logs/run-trace.log`) says WHAT happened in a turn, one line
 * per step, and is meant to be read by a person next to a bug report. It never
 * answered the product question "is there really a 1-2 minute wait before the
 * first word, and where does it go?" without joining a dozen lines by hand.
 * This module folds the same moments into ONE line per turn:
 *
 *   agent start        run.enter  -> spawn.start
 *   local preparation  the `local_preparation.<step>.end` durations (local engine)
 *   first token        spawn.start / run.enter -> the first model output
 *   first visible word (local engine) run.enter -> the first visible answer text
 *   tools              each tool call: name and duration, never input or output
 *   turn end           child exit (or the run's terminal journal event)
 *
 * COST: timestamps only. The run trace already stamps every one of these
 * moments; this module reads those same calls (no new clock, no new I/O on the
 * run's path) and writes ONE line at the end of the turn, off the run's path,
 * best effort, through the rotating sink with a hard size cap.
 *
 * PRIVACY: the record holds closed-vocabulary codes, durations, the harness
 * name, the model id and the app version. No prompt, no path, no tool input or
 * output; the run id is a one-way hash. It stays on this machine: nothing
 * uploads it.
 *
 * KILL SWITCH: feature id `stageTimers` (signed update feed). When it is
 * disabled no turn is started here and nothing is written: the previous
 * behaviour, exactly.
 */

const CODEVALANCHE_STAGE_TIMERS_FEATURE_ID = "stageTimers"
export const CODEVALANCHE_STAGE_TIMERS_FORMAT = "codevalanche.stage_timers.v1"
const CODEVALANCHE_STAGE_TIMERS_LOG_RELATIVE_PATH = path.join("logs", "stage-timers.jsonl")
/** Hard cap of the local file: MAX_BYTES per generation, GENERATIONS generations (768 KiB in all). */
export const CODEVALANCHE_STAGE_TIMERS_MAX_BYTES = 256 * 1024
export const CODEVALANCHE_STAGE_TIMERS_GENERATIONS = 3
/** Tool calls kept per record; the rest are only counted. */
export const CODEVALANCHE_STAGE_TIMERS_MAX_TOOLS = 32

const MAX_OPEN_TURNS = 128
const MAX_OPEN_TOOLS = 256
const TURNS_CELL = Symbol.for("codevalanche.desktop.stageTimers.turns.v1")

export type CodevalancheStageTimerWaitBucket = "lt_5s" | "5_15s" | "15_60s" | "60_120s" | "gt_120s"
type CodevalancheStageTimerOutcome = "completed" | "failed" | "cancelled" | "exited"

type CodevalancheStageTimerTool = Readonly<{ tool: string; ms: number; error: boolean }>

export type CodevalancheStageTimerRecord = Readonly<{
  format: typeof CODEVALANCHE_STAGE_TIMERS_FORMAT
  endedAt: string
  /** SHA-256 of the run id, first 16 hex characters: correlates lines, reveals nothing. */
  runKey: string
  appVersion: string | null
  harness: string
  route: string | null
  model: string | null
  outcome: CodevalancheStageTimerOutcome
  /** run.enter -> the turn's last event. With `backgroundReleased` it includes background work the harness kept running. */
  totalMs: number
  /** run.enter -> the foreground child ended or was released to background work; null if neither was seen. */
  foregroundMs: number | null
  /** The harness child was released to finish background work, so `totalMs` is longer than the foreground turn. */
  backgroundReleased: boolean
  /** run.enter -> spawn.start: everything Codevalanche and the harness launcher do before the agent exists. */
  agentStartMs: number | null
  /** Local engine only: summed `local_preparation.<step>` durations, by step. */
  localPreparationMs: Readonly<Record<string, number>> | null
  firstTokenSource: string | null
  firstTokenSinceSpawnMs: number | null
  firstTokenSinceEnterMs: number | null
  /** Local engine only: run.enter -> first visible answer text. */
  firstVisibleWordSinceEnterMs: number | null
  /** The answer to "is there a 1-2 minute wait before the first word": run.enter -> first token, bucketed. */
  firstTokenWait: CodevalancheStageTimerWaitBucket | null
  tools: readonly CodevalancheStageTimerTool[]
  toolCount: number
  toolsTotalMs: number
  /** Calls still open when the turn ended (their duration is unknown). */
  toolsOpen: number
  /** Only present when a journal event could not be read. Tool totals are partial. */
  toolTimingIncomplete?: true
}>

type OpenTool = { tool: string; startedAtMs: number }

type StageTimerTurn = {
  runId: string
  harness: string
  route: string | null
  model: string | null
  appVersion: string | null
  logPath: string
  enteredAtMs: number
  spawnStartedAtMs: number | null
  firstTokenAtMs: number | null
  firstTokenSource: string | null
  firstVisibleWordSinceEnterMs: number | null
  prep: Map<string, number>
  openTools: Map<string, OpenTool>
  tools: CodevalancheStageTimerTool[]
  toolCount: number
  toolTimingIncomplete?: true
  toolsTotalMs: number
  stopRequested: boolean
  foregroundEndedAtMs: number | null
  backgroundReleased: boolean
}

function turns(): Map<string, StageTimerTurn> {
  const scope = globalThis as { [TURNS_CELL]?: Map<string, StageTimerTurn> }
  return scope[TURNS_CELL] ??= new Map()
}

export function resolveCodevalancheStageTimersLogPath(env: NodeJS.ProcessEnv = getEnvironment()): string | null {
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!userDataDir || !path.isAbsolute(userDataDir)) return null
  return path.join(userDataDir, CODEVALANCHE_STAGE_TIMERS_LOG_RELATIVE_PATH)
}

function isCodevalancheStageTimersEnabled(env: NodeJS.ProcessEnv = getEnvironment()): boolean {
  try {
    return !isCodevalancheFeatureRemotelyDisabled(CODEVALANCHE_STAGE_TIMERS_FEATURE_ID, env)
  } catch {
    return true
  }
}

export function bucketCodevalancheStageTimerWait(ms: number | null): CodevalancheStageTimerWaitBucket | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null
  if (ms < 5_000) return "lt_5s"
  if (ms < 15_000) return "5_15s"
  if (ms < 60_000) return "15_60s"
  if (ms <= 120_000) return "60_120s"
  return "gt_120s"
}

const SAFE_CODE = /^[A-Za-z0-9._:@+-]{1,120}$/u
const code = (value: unknown, fallback: string | null = null): string | null =>
  typeof value === "string" && SAFE_CODE.test(value) ? value : fallback
const ms = (value: number): number => Math.max(0, Math.round(value))
const num = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? ms(value) : null

/** Local-preparation steps that are durations of work; the rest are moments handled on their own. */
const PREP_STEP_END = /^local_preparation\.([a-z_]{1,40})\.end$/u
const PREP_MOMENT_STEPS: ReadonlySet<string> = new Set(["first_token", "first_visible_word"])

/**
 * Called from the run trace for every step (same clock reading the trace
 * uses). Never throws.
 */
export function observeCodevalancheStageTimerStep(
  runId: string,
  step: string,
  details: Record<string, string | number | boolean | null>,
  nowMs: number,
  env: NodeJS.ProcessEnv = getEnvironment(),
): void {
  try {
    if (step === "run.enter") return startTurn(runId, details, nowMs, env)
    const turn = turns().get(runId)
    if (!turn) return
    if (step === "spawn.start") {
      turn.spawnStartedAtMs ??= nowMs
    } else if (step === "tool.call_seen") {
      openTool(turn, code(details.toolUseId) ?? `anon-${turn.toolCount}`, code(details.tool, "unknown")!, nowMs)
    } else if (step === "tool.result_seen") {
      closeTool(turn, code(details.toolUseId), code(details.tool, "unknown")!, details.isError === true, nowMs)
    } else if (step === "child.released") {
      turn.foregroundEndedAtMs ??= nowMs
      turn.backgroundReleased = true
    } else if (step === "child.exited") {
      turn.foregroundEndedAtMs ??= nowMs
      finishTurn(turn, details.exitCode === 0 ? "completed" : "failed", nowMs)
    } else if (step === "fail") {
      finishTurn(turn, "failed", nowMs)
    } else if (step.startsWith("local_preparation.")) {
      observePreparation(turn, step, details)
    }
  } catch {
    // Timing must never become the failure it measures.
  }
}

export function observeCodevalancheStageTimerFirstToken(runId: string, source: string, nowMs: number): void {
  try {
    const turn = turns().get(runId)
    if (!turn || turn.firstTokenAtMs !== null) return
    turn.firstTokenAtMs = nowMs
    turn.firstTokenSource = code(source)
  } catch { /* see above */ }
}

export function observeCodevalancheStageTimerStop(runId: string): void {
  const turn = turns().get(runId)
  if (turn) turn.stopRequested = true
}

/**
 * Codevalanche's own journal: tool lifecycle events bracket a tool call
 * (`tool.requested` .. `tool.exited` / `tool.resolved` / `tool.failed`) and a
 * terminal event closes a turn that no child exit closed.
 */
export function observeCodevalancheStageTimerJournalEvent(
  event: { readonly runId: string; readonly kind: string; readonly payload?: unknown },
  nowMs: number,
  outcome?: Exclude<CodevalancheStageTimerOutcome, "exited">,
): void {
  let turn: StageTimerTurn | undefined
  try {
    turn = turns().get(event.runId)
    if (!turn) return
    const kind = event.kind
    if (kind === "tool.requested" || kind === "tool.exited" || kind === "tool.resolved" || kind === "tool.failed") {
      const data = event.payload
      const payload = data && typeof data === "object" ? data as Record<string, unknown> : {}
      const id = code(payload.toolCallId)
      if (id && kind === "tool.requested") openTool(turn, `j:${id}`, code(payload.capabilityId, "unknown")!, nowMs)
      else if (id) closeTool(turn, `j:${id}`, code(payload.capabilityId, "unknown")!, kind === "tool.failed", nowMs)
    }
  } catch {
    // The engine verdict is independent of tool metadata. Never log the payload or exception.
    if (turn) turn.toolTimingIncomplete = true
  }
  if (turn && outcome) finishTurn(turn, outcome, nowMs, "engine")
}

/**
 * Codex app-server tool items (command, file change, MCP call, ...): the
 * protocol event bracket. Called with the raw event; only the item's type,
 * name and id are read.
 */
export function observeCodevalancheStageTimerCodexItem(runId: string, method: string, params: unknown, nowMs: number): void {
  try {
    if (method !== "item/started" && method !== "item/completed") return
    const turn = turns().get(runId)
    if (!turn || !params || typeof params !== "object") return
    const item = (params as Record<string, unknown>).item
    if (!item || typeof item !== "object") return
    const record = item as Record<string, unknown>
    const type = code(record.type)
    if (!type || NON_TOOL_CODEX_ITEMS.has(type)) return
    const id = code(record.id)
    if (!id) return
    const name = type === "mcpToolCall" && code(record.tool) ? `${type}:${code(record.tool)}` : type
    if (method === "item/started") openTool(turn, `x:${id}`, name, nowMs)
    else closeTool(turn, `x:${id}`, name, record.status === "failed", nowMs)
  } catch { /* see above */ }
}
const NON_TOOL_CODEX_ITEMS: ReadonlySet<string> = new Set(["agentMessage", "userMessage", "reasoning", "plan", "contextCompaction"])

function startTurn(runId: string, details: Record<string, string | number | boolean | null>, nowMs: number, env: NodeJS.ProcessEnv): void {
  const logPath = resolveCodevalancheStageTimersLogPath(env)
  const all = turns()
  all.delete(runId)
  if (!logPath || !isCodevalancheStageTimersEnabled(env)) return
  const version = env.CODEVALANCHE_DESKTOP_CURRENT_VERSION?.trim() || env.npm_package_version?.trim() || ""
  all.set(runId, {
    runId,
    harness: code(details.provider, "unknown")!,
    route: code(details.credentialRoute),
    model: code(details.model),
    appVersion: /^[0-9A-Za-z.+-]{1,64}$/u.test(version) ? version : null,
    logPath,
    enteredAtMs: nowMs,
    spawnStartedAtMs: null,
    firstTokenAtMs: null,
    firstTokenSource: null,
    firstVisibleWordSinceEnterMs: null,
    prep: new Map(),
    openTools: new Map(),
    tools: [],
    toolCount: 0,
    toolsTotalMs: 0,
    stopRequested: false,
    foregroundEndedAtMs: null,
    backgroundReleased: false,
  })
  while (all.size > MAX_OPEN_TURNS) all.delete(all.keys().next().value!)
}

function observePreparation(turn: StageTimerTurn, step: string, details: Record<string, string | number | boolean | null>): void {
  if (step === "local_preparation.first_visible_word.event" || step === "local_preparation.first_visible_word.end") {
    turn.firstVisibleWordSinceEnterMs ??= num(details.sinceRunEnterMs)
    return
  }
  const matched = PREP_STEP_END.exec(step)
  if (!matched || PREP_MOMENT_STEPS.has(matched[1]!) || matched[1] === "spawn") return
  const elapsed = num(details.elapsedMs)
  if (elapsed !== null) turn.prep.set(matched[1]!, (turn.prep.get(matched[1]!) ?? 0) + elapsed)
}

function openTool(turn: StageTimerTurn, key: string, tool: string, nowMs: number): void {
  turn.openTools.delete(key)
  turn.openTools.set(key, { tool, startedAtMs: nowMs })
  while (turn.openTools.size > MAX_OPEN_TOOLS) turn.openTools.delete(turn.openTools.keys().next().value!)
}

function closeTool(turn: StageTimerTurn, key: string | null, tool: string, error: boolean, nowMs: number): void {
  // Harness results may lack an id: pair with the oldest open call of the same tool.
  const pairedKey = key && turn.openTools.has(key) ? key
    : [...turn.openTools.entries()].find(([, open]) => open.tool === tool)?.[0] ?? null
  const open = pairedKey ? turn.openTools.get(pairedKey) : undefined
  if (!pairedKey || !open) return
  turn.openTools.delete(pairedKey)
  const duration = ms(nowMs - open.startedAtMs)
  turn.toolCount += 1
  turn.toolsTotalMs += duration
  if (turn.tools.length < CODEVALANCHE_STAGE_TIMERS_MAX_TOOLS) turn.tools.push({ tool: open.tool, ms: duration, error })
}

function buildCodevalancheStageTimerRecord(
  turn: Pick<StageTimerTurn, "runId" | "harness" | "route" | "model" | "appVersion" | "enteredAtMs" | "spawnStartedAtMs" | "firstTokenAtMs" | "firstTokenSource" | "firstVisibleWordSinceEnterMs" | "prep" | "openTools" | "tools" | "toolCount" | "toolsTotalMs" | "toolTimingIncomplete" | "foregroundEndedAtMs" | "backgroundReleased">,
  outcome: CodevalancheStageTimerOutcome,
  endedAtMs: number,
): CodevalancheStageTimerRecord | null {
  const endedAt = new Date(endedAtMs)
  if (!Number.isFinite(endedAt.getTime())) return null
  const sinceEnter = turn.firstTokenAtMs === null ? null : ms(turn.firstTokenAtMs - turn.enteredAtMs)
  return {
    format: CODEVALANCHE_STAGE_TIMERS_FORMAT,
    endedAt: endedAt.toISOString(),
    runKey: createHash("sha256").update(turn.runId).digest("hex").slice(0, 16),
    appVersion: turn.appVersion,
    harness: turn.harness,
    route: turn.route,
    model: turn.model,
    outcome,
    totalMs: ms(endedAtMs - turn.enteredAtMs),
    foregroundMs: turn.foregroundEndedAtMs === null ? null : ms(turn.foregroundEndedAtMs - turn.enteredAtMs),
    backgroundReleased: turn.backgroundReleased,
    agentStartMs: turn.spawnStartedAtMs === null ? null : ms(turn.spawnStartedAtMs - turn.enteredAtMs),
    localPreparationMs: turn.prep.size ? Object.fromEntries([...turn.prep].map(([step, value]) => [step, ms(value)])) : null,
    firstTokenSource: turn.firstTokenSource,
    firstTokenSinceSpawnMs: turn.firstTokenAtMs === null || turn.spawnStartedAtMs === null ? null : ms(turn.firstTokenAtMs - turn.spawnStartedAtMs),
    firstTokenSinceEnterMs: sinceEnter,
    firstVisibleWordSinceEnterMs: turn.firstVisibleWordSinceEnterMs,
    firstTokenWait: bucketCodevalancheStageTimerWait(sinceEnter),
    tools: turn.tools.slice(0, CODEVALANCHE_STAGE_TIMERS_MAX_TOOLS),
    toolCount: turn.toolCount,
    toolsTotalMs: ms(turn.toolsTotalMs),
    toolsOpen: turn.openTools.size,
    ...(turn.toolTimingIncomplete ? { toolTimingIncomplete: true as const } : {}),
  }
}

function finishTurn(turn: StageTimerTurn, outcome: CodevalancheStageTimerOutcome, nowMs: number, source: "child" | "engine" = "child"): void {
  if (!turns().delete(turn.runId)) return
  const record = buildCodevalancheStageTimerRecord(turn, source === "child" && turn.stopRequested && outcome !== "completed" ? "cancelled" : outcome, nowMs)
  if (!record) return // A terminal turn with an invalid clock cannot supply a duration.
  void appendRotatingLogLine({
    logPath: turn.logPath,
    line: `${JSON.stringify(record)}\n`,
    maxBytes: CODEVALANCHE_STAGE_TIMERS_MAX_BYTES,
    generations: CODEVALANCHE_STAGE_TIMERS_GENERATIONS,
  }).catch(() => undefined)
}

/** Test seam: forget every open turn. */
export function resetCodevalancheStageTimersForTests(): void {
  turns().clear()
}
