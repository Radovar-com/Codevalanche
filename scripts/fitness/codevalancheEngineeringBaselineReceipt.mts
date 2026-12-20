/**
 * P4 / G8 (9 Oct 2026): THE `codevalanche.engineering-baseline@1` RECEIPT.
 *
 * Same discipline as the native measurement receipts already in the tree
 * (`codevalanche.desktop.tauri-performance@1`, its comparison receipt): the
 * receipt carries its raw samples, every summary it states is recomputed from
 * those samples by the shape gate below, and the receipt reaches disk with
 * `shapeValid` false rather than losing its data when the gate refuses it.
 *
 * What this receipt adds is the honesty of absence: every cell of the protocol
 * grid appears with a status -- `pass | fail | blocked | not_measured` -- and a
 * reason and evidence, and so does every metric this harness does NOT measure
 * (wire bytes, the native process tree, the packaged start, the UI). A metric
 * that was not measured has no number at all: not 0, not an empty summary.
 *
 * `pass` here means "measured, with valid raw samples and a consistent replay
 * oracle". It is NOT a threshold verdict: the receipt is observe-only and its
 * `enforcement` says so.
 */
import {
  clusterBootstrapInterval,
  fitnessP95,
  nearestRankQuantile,
  type FitnessInterval,
  type FitnessIntervalRefusal,
} from "./codevalancheFitnessStatistics.mts"

export const CODEVALANCHE_ENGINEERING_BASELINE_SCHEMA = "codevalanche.engineering-baseline@1"
export const FITNESS_STATUSES = ["pass", "fail", "blocked", "not_measured"] as const
export type FitnessStatus = (typeof FITNESS_STATUSES)[number]
export const FITNESS_REPLAY_MODES = ["memory", "durable"] as const
export type FitnessReplayMode = (typeof FITNESS_REPLAY_MODES)[number]

/** Raw per-run timings of one replay: the store read, the log validation, the fold. */
export const FITNESS_REPLAY_TIMINGS = ["readMs", "validateMs", "replayMs"] as const
/** Node heap, sampled per session (bytes, `process.memoryUsage().heapUsed`). */
export const FITNESS_HEAP_SAMPLES = ["afterLoadBytes", "afterReplayBytes", "peakBytes"] as const
/** UTF-8 bytes of the JSON answers of `list_events` at a run's head. */
export const FITNESS_JSON_BYTES = ["fullReadBytes", "headStateBytes", "controlBytes"] as const
/** Metrics the receipt must account for even though this harness cannot measure them. */
export const FITNESS_REQUIRED_UNMEASURED = [
  "wire_bytes",
  "native_process_tree_cpu",
  "native_process_tree_memory",
  "packaged_startup",
  "ui",
] as const

export type FitnessSampleSummary = { count: number; p50: number; p95: number; min: number; max: number }

/** Nearest-rank p50/p95 with min/max and the declared sample count; `null` for no samples. */
export function summarizeFitnessSamples(values: readonly number[]): FitnessSampleSummary | null {
  if (values.length === 0) return null
  return {
    count: values.length,
    p50: nearestRankQuantile(values, 50)!,
    p95: nearestRankQuantile(values, 95)!,
    min: Math.min(...values),
    max: Math.max(...values),
  }
}

export type FitnessReplayRunSample = { run: number; readMs: number; validateMs: number; replayMs: number }
export type FitnessReplaySession = {
  session: number
  /** `in_memory`, or how the durable store opened: `scan`, `checkpoint`, `new-or-legacy`. */
  initialization: string
  /** Durable only: opening the store (index + chain verification). Absent in memory mode. */
  openMs?: number
  heap: { afterLoadBytes: number; afterReplayBytes: number; peakBytes: number }
  runs: FitnessReplayRunSample[]
}

export type FitnessReplaySummary = {
  sessions: number
  runReplays: number
  readMs: FitnessSampleSummary | null
  validateMs: FitnessSampleSummary | null
  replayMs: FitnessSampleSummary | null
  totalMs: FitnessSampleSummary | null
  openMs?: FitnessSampleSummary | null
  initializationSources: Record<string, number>
  heapAfterLoadBytes: FitnessSampleSummary | null
  heapAfterReplayBytes: FitnessSampleSummary | null
  heapPeakBytes: FitnessSampleSummary | null
  /** p95 of read+validate+replay per run, with a 95% bootstrap interval over sessions. */
  totalMsP95Interval: FitnessInterval | FitnessIntervalRefusal
}

export const roundFitnessMs = (value: number) => Math.round(value * 1e6) / 1e6

export function summarizeFitnessReplaySessions(
  sessions: readonly FitnessReplaySession[],
  bootstrap: { seed: number; iterations: number; minSessions: number },
): FitnessReplaySummary {
  const runs = sessions.flatMap((session) => session.runs)
  const total = (run: FitnessReplayRunSample) => roundFitnessMs(run.readMs + run.validateMs + run.replayMs)
  const initializationSources: Record<string, number> = {}
  for (const session of sessions) initializationSources[session.initialization] = (initializationSources[session.initialization] ?? 0) + 1
  const durable = sessions.some((session) => session.openMs !== undefined)
  return {
    sessions: sessions.length,
    runReplays: runs.length,
    readMs: summarizeFitnessSamples(runs.map((run) => run.readMs)),
    validateMs: summarizeFitnessSamples(runs.map((run) => run.validateMs)),
    replayMs: summarizeFitnessSamples(runs.map((run) => run.replayMs)),
    totalMs: summarizeFitnessSamples(runs.map(total)),
    ...(durable ? { openMs: summarizeFitnessSamples(sessions.map((session) => session.openMs!)) } : {}),
    initializationSources,
    heapAfterLoadBytes: summarizeFitnessSamples(sessions.map((session) => session.heap.afterLoadBytes)),
    heapAfterReplayBytes: summarizeFitnessSamples(sessions.map((session) => session.heap.afterReplayBytes)),
    heapPeakBytes: summarizeFitnessSamples(sessions.map((session) => session.heap.peakBytes)),
    totalMsP95Interval: clusterBootstrapInterval({
      clusters: sessions.map((session) => session.runs.map(total)),
      statistic: fitnessP95,
      seed: bootstrap.seed,
      iterations: bootstrap.iterations,
      minSessions: bootstrap.minSessions,
    }),
  }
}

export type FitnessJsonBytesRun = { run: number; fullReadBytes: number; headStateBytes: number; controlBytes: number }
export type FitnessJsonBytesSummary = {
  runs: number
  fullReadBytes: FitnessSampleSummary | null
  headStateBytes: FitnessSampleSummary | null
  controlBytes: FitnessSampleSummary | null
}

export function summarizeFitnessJsonBytes(perRun: readonly FitnessJsonBytesRun[]): FitnessJsonBytesSummary {
  return {
    runs: perRun.length,
    fullReadBytes: summarizeFitnessSamples(perRun.map((run) => run.fullReadBytes)),
    headStateBytes: summarizeFitnessSamples(perRun.map((run) => run.headStateBytes)),
    controlBytes: summarizeFitnessSamples(perRun.map((run) => run.controlBytes)),
  }
}

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0
const isSha256 = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value)
const positiveInteger = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0
/** A measured value: finite and strictly positive. A 0 here is a missing value in disguise. */
const measured = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

/** Keys whose numbers are measurements: a 0 under any of them is refused anywhere in the receipt. */
const METRIC_KEY = /(?:Ms|Bytes)$|^(?:p50|p95|min|max|point|lower95|upper95)$/u

function zeroMetrics(value: unknown, at: string, found: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => zeroMetrics(entry, `${at}[${index}]`, found))
    return
  }
  if (!isObject(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (METRIC_KEY.test(key) && entry === 0) found.push(`${at}.${key}`)
    zeroMetrics(entry, `${at}.${key}`, found)
  }
}

function containsNumber(value: unknown): boolean {
  if (typeof value === "number") return true
  if (Array.isArray(value)) return value.some(containsNumber)
  if (isObject(value)) return Object.values(value).some(containsNumber)
  return false
}

function validateStatus(cell: Json, at: string, problems: string[]): void {
  if (!FITNESS_STATUSES.includes(cell.status as FitnessStatus)) problems.push(`${at}.status`)
  if (!nonEmpty(cell.reason)) problems.push(`${at}.reason`)
  if (!nonEmpty(cell.evidence)) problems.push(`${at}.evidence`)
  if (typeof cell.capability !== "boolean") problems.push(`${at}.capability`)
  if (cell.status === "not_measured" && cell.capability === false && cell.reason !== "not_supported") {
    problems.push(`${at}.unsupported_reason_must_be_not_supported`)
  }
}

/**
 * The receipt's shape gate. Returns every problem found (empty = valid).
 * A summary that cannot be recomputed from the raw samples it ships with, a
 * grid cell that is missing, a metric that is missing but reported as a
 * number, and a measured value of 0 are all problems.
 */
export function validateEngineeringBaselineReceipt(receipt: unknown): string[] {
  const problems: string[] = []
  const need = (condition: unknown, name: string) => { if (!condition) problems.push(name) }
  if (!isObject(receipt)) return ["receipt_is_object"]
  const r = receipt
  const commit = isObject(r.commit) ? r.commit : {}
  const hashes = isObject(r.hashes) ? r.hashes : {}
  const machine = isObject(r.machine) ? r.machine : {}
  const os = isObject(r.os) ? r.os : {}
  const versions = isObject(r.versions) ? r.versions : {}
  const protocol = isObject(r.protocol) ? r.protocol : {}
  const enforcement = isObject(r.enforcement) ? r.enforcement : {}

  need(r.schema === CODEVALANCHE_ENGINEERING_BASELINE_SCHEMA, "schema")
  need(r.mode === "observe", "mode_observe")
  need(enforcement.gate === false && enforcement.thresholds === null && nonEmpty(enforcement.reason), "enforcement_observe_only")
  need(typeof r.generatedAt === "string" && !Number.isNaN(Date.parse(r.generatedAt)), "generatedAt")
  need(typeof commit.head === "string" && /^[0-9a-f]{40}$/u.test(commit.head), "commit.head")
  need(typeof commit.worktreeDirty === "boolean", "commit.worktreeDirty")
  if (commit.worktreeDirty === true) need(Array.isArray(commit.changedPaths) && isSha256(commit.changedContentSha256), "commit.changed")
  const runtime = isObject(hashes.runtime) ? hashes.runtime : {}
  need(isSha256(runtime.execPathSha256), "hashes.runtime.execPathSha256")
  need(isObject(hashes.harness) && Object.keys(hashes.harness).length > 0 && Object.values(hashes.harness).every(isSha256), "hashes.harness")
  const source = isObject(hashes.measuredSource) ? hashes.measuredSource : {}
  need(isSha256(source.sha256) && positiveInteger(source.files), "hashes.measuredSource")
  need(isObject(hashes.locks) && Object.keys(hashes.locks).length > 0, "hashes.locks")
  for (const [name, lock] of Object.entries(isObject(hashes.locks) ? hashes.locks : {})) {
    const absent = isObject(lock) && lock.status === "not_measured" && nonEmpty(lock.reason)
    need(isSha256(lock) || absent, `hashes.locks.${name}`)
  }
  need(nonEmpty(machine.cpuModel), "machine.cpuModel")
  need(positiveInteger(machine.logicalProcessors), "machine.logicalProcessors")
  need(positiveInteger(machine.totalMemoryBytes), "machine.totalMemoryBytes")
  need(nonEmpty(os.platform) && nonEmpty(os.release) && nonEmpty(os.arch), "os")
  need(nonEmpty(versions.node) && nonEmpty(versions.v8) && nonEmpty(versions.typescript), "versions")

  const eventCounts = Array.isArray(protocol.eventCounts) ? protocol.eventCounts : []
  const runCounts = Array.isArray(protocol.runCounts) ? protocol.runCounts : []
  const bootstrap = isObject(protocol.bootstrap) ? protocol.bootstrap : {}
  need(Number.isSafeInteger(protocol.seed), "protocol.seed")
  need(eventCounts.length > 0 && eventCounts.every(positiveInteger), "protocol.eventCounts")
  need(runCounts.length > 0 && runCounts.every(positiveInteger), "protocol.runCounts")
  need(protocol.quantile === "nearest-rank" && protocol.resamplingUnit === "session", "protocol.method")
  need(Number.isSafeInteger(bootstrap.iterations) && (bootstrap.iterations as number) >= 100
    && Number.isSafeInteger(bootstrap.minSessions) && bootstrap.confidence === 0.95, "protocol.bootstrap")
  need(isObject(protocol.sessions) && FITNESS_REPLAY_MODES.every((mode) => positiveInteger((protocol.sessions as Json)[mode])), "protocol.sessions")

  const cells = Array.isArray(r.cells) ? r.cells.filter(isObject) : []
  need(cells.length > 0 && cells.length === (r.cells as unknown[]).length, "cells")
  const ids = new Set<string>()
  for (const [index, cell] of cells.entries()) {
    const at = `cells[${index}]`
    need(nonEmpty(cell.id) && !ids.has(cell.id as string), `${at}.id`)
    ids.add(String(cell.id))
    validateStatus(cell, at, problems)
    need(positiveInteger(cell.events) && positiveInteger(cell.runs), `${at}.grid`)
    if (cell.kind === "replay") {
      need(FITNESS_REPLAY_MODES.includes(cell.mode as FitnessReplayMode), `${at}.mode`)
      const sessions = Array.isArray(cell.sessions) ? cell.sessions.filter(isObject) : null
      need(sessions !== null, `${at}.sessions`)
      for (const [sessionIndex, session] of (sessions ?? []).entries()) {
        const sat = `${at}.sessions[${sessionIndex}]`
        need(nonEmpty(session.initialization), `${sat}.initialization`)
        need(cell.mode === "durable" ? measured(session.openMs) : session.openMs === undefined, `${sat}.openMs`)
        const heap = isObject(session.heap) ? session.heap : {}
        need(FITNESS_HEAP_SAMPLES.every((key) => measured(heap[key])), `${sat}.heap`)
        const runs = Array.isArray(session.runs) ? session.runs.filter(isObject) : []
        need(runs.length === cell.runs, `${sat}.runs_count`)
        for (const [runIndex, run] of runs.entries()) {
          need(FITNESS_REPLAY_TIMINGS.every((key) => measured(run[key])), `${sat}.runs[${runIndex}].timings`)
        }
      }
      if (cell.status === "pass") {
        need((sessions ?? []).length > 0, `${at}.pass_without_samples`)
        need(isSha256(cell.fixtureSha256) && isSha256(cell.scheduleSha256), `${at}.hashes`)
        need(isObject(cell.oracle) && cell.oracle.consistent === true && cell.oracle.checkedRuns === (cell.runs as number) * (sessions ?? []).length, `${at}.oracle`)
        const recomputed = summarizeFitnessReplaySessions((sessions ?? []) as unknown as FitnessReplaySession[], {
          seed: protocol.seed as number,
          iterations: bootstrap.iterations as number,
          minSessions: bootstrap.minSessions as number,
        })
        need(same(cell.summary, recomputed), `${at}.summary_not_recomputable_from_samples`)
      } else {
        need(cell.summary === null, `${at}.summary_must_be_null_when_not_pass`)
      }
    } else if (cell.kind === "json_bytes") {
      const perRun = Array.isArray(cell.perRun) ? cell.perRun.filter(isObject) : null
      need(perRun !== null, `${at}.perRun`)
      for (const [runIndex, run] of (perRun ?? []).entries()) {
        need(FITNESS_JSON_BYTES.every((key) => positiveInteger(run[key])), `${at}.perRun[${runIndex}]`)
      }
      if (cell.status === "pass") {
        need((perRun ?? []).length === cell.runs, `${at}.perRun_count`)
        need(isSha256(cell.fixtureSha256) && isSha256(cell.scheduleSha256), `${at}.hashes`)
        need(same(cell.summary, summarizeFitnessJsonBytes((perRun ?? []) as unknown as FitnessJsonBytesRun[])), `${at}.summary_not_recomputable_from_samples`)
      } else {
        need(cell.summary === null, `${at}.summary_must_be_null_when_not_pass`)
      }
    } else {
      problems.push(`${at}.kind`)
    }
  }
  // Every cell of the declared grid is present: a skipped cell is stated, never omitted.
  for (const events of eventCounts) {
    for (const runs of runCounts) {
      for (const mode of FITNESS_REPLAY_MODES) {
        const count = cells.filter((cell) => cell.kind === "replay" && cell.mode === mode && cell.events === events && cell.runs === runs).length
        need(count === 1, `grid.replay.${mode}.e${events}.r${runs}`)
      }
      const bytes = cells.filter((cell) => cell.kind === "json_bytes" && cell.events === events && cell.runs === runs).length
      need(bytes === 1, `grid.json_bytes.e${events}.r${runs}`)
    }
  }

  const unmeasured = Array.isArray(r.unmeasured) ? r.unmeasured.filter(isObject) : []
  need(Array.isArray(r.unmeasured), "unmeasured")
  for (const [index, entry] of unmeasured.entries()) {
    const at = `unmeasured[${index}]`
    need(nonEmpty(entry.metric), `${at}.metric`)
    need(entry.status === "blocked" || entry.status === "not_measured", `${at}.status`)
    validateStatus(entry, at, problems)
    need(!containsNumber(entry), `${at}.carries_a_number`)
  }
  for (const metric of FITNESS_REQUIRED_UNMEASURED) {
    need(unmeasured.filter((entry) => entry.metric === metric).length === 1, `unmeasured.${metric}`)
  }

  need(isObject(r.containment), "containment")
  need(isObject(r.teardown), "teardown")
  need(Array.isArray(r.failures), "failures")
  need(Array.isArray(r.limits) && r.limits.length > 0 && r.limits.every(nonEmpty), "limits")
  const zeros: string[] = []
  zeroMetrics(r, "receipt", zeros)
  for (const at of zeros) problems.push(`zero_metric:${at}`)
  return problems
}
