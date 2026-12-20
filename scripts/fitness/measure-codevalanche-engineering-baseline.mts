// The isolation helper is the FIRST import: product modules must see the
// sandboxed locators before anything captures a path (see the helper).
import { CODEVALANCHE_TEST_ISOLATED_ROOT } from "../../tests/_helpers/codevalancheTestSandboxIsolate.mts"

/**
 * P4 / G8 (9 Oct 2026): ENGINEERING BASELINE, OBSERVE MODE. NO GATE.
 *
 * Replays the agent journal the way the product reads it, in memory and
 * durable, over a seeded fixture of 100 / 1,000 / 10,000 events per run and
 * 1 / 5 / 10 / 20 independent runs per journal, and records:
 *   - replay time per run (store read, log validation, fold), raw, with
 *     nearest-rank p50/p95 and a 95% bootstrap interval over sessions;
 *   - Node heap per session (V8 heapUsed after a forced GC);
 *   - the UTF-8 bytes of the JSON answers of a full read and of the F01
 *     control read at a run's head (the API runtime's own answers);
 * into a `codevalanche.engineering-baseline@1` receipt. What this harness
 * cannot measure -- wire bytes, the native process tree, the packaged start,
 * the UI -- is in the receipt as `blocked` / `not_measured` with its reason.
 *
 * It reuses what is already in the tree: the product's run owner, stores,
 * replay and API runtime; the test sandbox; the machine probe of
 * `scripts/measure-codevalanche-desktop-performance.mjs`; that harness's
 * receipt discipline (raw samples, recomputable summary, shape gate).
 * No network, no provider, no process launch, no profile.
 *
 * Usage (Node 24, from the repository root):
 *   node --expose-gc --experimental-strip-types --experimental-specifier-resolution=node \
 *     scripts/fitness/measure-codevalanche-engineering-baseline.mts --out docs/fitness/baseline-YYYYMMDD.json
 * Options: --seed N  --events 100,1000,10000  --runs 1,5,10,20  --memory-sessions 10
 *   --durable-sessions 5  --durable-max-journal-events N  --total-budget-ms N  --cell-budget-ms N  --bootstrap-iterations N
 */
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath, pathToFileURL } from "node:url"

import { createJsonlCodevalancheAgentEventStore, createJsonlCodevalancheAgentEventStoreRuntime } from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import { readCodevalancheAgentEventsForProjection } from "../../lib/agent/codevalancheAgentEventStore.ts"
import { validateCodevalancheAgentEventLog, type CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createInMemoryCodevalancheAgentEventStore } from "../../lib/agent/codevalancheAgentRunOwnerInMemoryStore.ts"
import { replayCodevalancheAgentRun } from "../../lib/agent/codevalancheAgentRunReplay.ts"
import {
  buildCodevalancheAgentRunControlProjection,
  readCodevalancheAgentRunControlRevision,
} from "../../lib/agent/codevalancheAgentRunControlProjection.ts"
import {
  buildCodevalancheAgentApiRequest,
  executeCodevalancheAgentApiRequest,
  type CodevalancheAgentApiRuntimeDeps,
} from "../../lib/agent/codevalancheAgentApiRuntime.ts"
import {
  CODEVALANCHE_ENGINEERING_BASELINE_SCHEMA,
  roundFitnessMs,
  summarizeFitnessJsonBytes,
  summarizeFitnessReplaySessions,
  validateEngineeringBaselineReceipt,
  type FitnessJsonBytesRun,
  type FitnessReplayMode,
  type FitnessReplaySession,
  type FitnessStatus,
} from "./codevalancheEngineeringBaselineReceipt.mts"
import {
  FITNESS_DEFAULT_BOOTSTRAP_ITERATIONS,
  FITNESS_DEFAULT_MIN_SESSIONS,
} from "./codevalancheFitnessStatistics.mts"
import {
  FITNESS_REPLAY_EPOCH_MS,
  buildFitnessReplaySchedule,
  fitnessFixtureSha256,
  fitnessScheduleSha256,
  generateFitnessReplayRun,
  materializeFitnessJournal,
  sha256Hex,
  type FitnessReplayRun,
} from "./codevalancheJournalReplayFixture.mts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const HARNESS_FILES = [
  "scripts/fitness/measure-codevalanche-engineering-baseline.mts",
  "scripts/fitness/codevalancheEngineeringBaselineReceipt.mts",
  "scripts/fitness/codevalancheFitnessStatistics.mts",
  "scripts/fitness/codevalancheJournalReplayFixture.mts",
  "scripts/measure-codevalanche-desktop-performance.mjs",
  "tests/_helpers/codevalancheTestSandboxIsolate.mts",
]
const LOCK_FILES = ["package-lock.json", "desktop/native/rust/Cargo.lock", "desktop/src-tauri/Cargo.lock"]
const TIMESTAMP = new Date(FITNESS_REPLAY_EPOCH_MS).toISOString()

export type EngineeringBaselineOptions = {
  seed: number
  eventCounts: number[]
  runCounts: number[]
  memorySessions: number
  durableSessions: number
  /** A durable journal (events x runs) above this is not written: `not_measured`, reason `load_budget`. */
  durableMaxJournalEvents: number
  /**
   * Wall-clock budget of the whole run (0 = none). Before a durable journal is
   * grown, its write time is estimated from the append cost measured so far;
   * a stage that would overrun the budget is not written: `not_measured`,
   * reason `load_budget`, with the estimate as evidence.
   */
  totalBudgetMs: number
  cellBudgetMs: number
  bootstrapIterations: number
  minSessions: number
  /** The Windows CIM probe of the existing performance harness (spawns powershell.exe). */
  machineProbe: boolean
  log?: (line: string) => void
}

export const DEFAULT_ENGINEERING_BASELINE_OPTIONS: EngineeringBaselineOptions = {
  seed: 20261009,
  eventCounts: [100, 1000, 10000],
  runCounts: [1, 5, 10, 20],
  memorySessions: 10,
  durableSessions: 5,
  durableMaxJournalEvents: 20000,
  totalBudgetMs: 0,
  cellBudgetMs: 240_000,
  bootstrapIterations: FITNESS_DEFAULT_BOOTSTRAP_ITERATIONS,
  minSessions: FITNESS_DEFAULT_MIN_SESSIONS,
  machineProbe: true,
}

const gc = (globalThis as { gc?: () => void }).gc
const heapUsed = () => process.memoryUsage().heapUsed
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8")
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

function git(args: string[]): string {
  // Trailing whitespace only: a porcelain line starts with a significant space (" M path").
  return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 << 20 }).replace(/\s+$/u, "")
}

/** `git status --porcelain=v1 -z`: each entry is "XY path"; a rename or copy carries its source as the next entry. */
export function parseCodevalanchePorcelainPaths(output: string): string[] {
  const entries = output.split("\0").filter(Boolean)
  const paths: string[] = []
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!
    paths.push(entry.slice(3))
    if (/[RC]/u.test(entry.slice(0, 2))) index += 1
  }
  return [...new Set(paths)].sort()
}

function fileSha256(relative: string): string | null {
  const absolute = path.join(REPO_ROOT, relative)
  return existsSync(absolute) ? sha256Hex(readFileSync(absolute)) : null
}

/** Read-only: HEAD, branch, and a content hash of every changed path in the worktree. */
function readCommit() {
  const head = git(["rev-parse", "HEAD"])
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"])
  const changedPaths = parseCodevalanchePorcelainPaths(git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]))
  const changedContentSha256 = sha256Hex(changedPaths.map((file) => `${file}\0${fileSha256(file) ?? "<absent>"}`).join("\n"))
  return { head, branch, worktreeDirty: changedPaths.length > 0, changedPaths, changedContentSha256 }
}

function readHashes() {
  const harness = Object.fromEntries(HARNESS_FILES.map((file) => [file, fileSha256(file)]))
  const locks = Object.fromEntries(LOCK_FILES.map((file) => {
    const sha = fileSha256(file)
    return [file, sha ?? { status: "not_measured", reason: "lockfile_absent" }]
  }))
  const measured = git(["ls-files", "lib/agent"]).split(/\r?\n/u).filter(Boolean).sort()
  const measuredSource = {
    scope: "git ls-files lib/agent, contents as on disk",
    files: measured.length,
    sha256: sha256Hex(measured.map((file) => `${file}\0${fileSha256(file) ?? "<absent>"}`).join("\n")),
  }
  return {
    harness,
    measuredSource,
    locks,
    runtime: { execPathSha256: sha256Hex(readFileSync(process.execPath)), execName: path.basename(process.execPath) },
  }
}

async function readMachine(probe: boolean) {
  const cpus = os.cpus()
  let cim: Record<string, unknown> = { status: "not_measured", reason: probe ? "not_windows" : "disabled_by_caller" }
  if (probe && process.platform === "win32") {
    const { readMachineContext } = await import("../measure-codevalanche-desktop-performance.mjs") as {
      readMachineContext: () => { ok: boolean; value?: Record<string, unknown>; error?: string }
    }
    const result = readMachineContext()
    cim = result.ok && result.value ? { status: "measured", ...result.value } : { status: "not_measured", reason: "cim_probe_failed", detail: String(result.error ?? "") }
  }
  return {
    cpuModel: cpus[0]?.model?.trim() || "unknown",
    logicalProcessors: cpus.length,
    cpuSpeedMHz: cpus[0]?.speed || null,
    totalMemoryBytes: os.totalmem(),
    freeMemoryBytesAtStart: os.freemem(),
    loadAverage: process.platform === "win32" ? null : os.loadavg(),
    cim,
  }
}

function readVersions() {
  const require = createRequire(import.meta.url)
  const typescript = (require("typescript/package.json") as { version: string }).version
  const packageJson = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { packageManager?: string }
  return {
    node: process.version,
    v8: process.versions.v8,
    uv: process.versions.uv,
    typescript,
    packageManagerDeclared: packageJson.packageManager ?? null,
  }
}

type Cell = Record<string, unknown> & { id: string; status: FitnessStatus; reason: string; evidence: string }

function oracleCheck(state: ReturnType<typeof replayCodevalancheAgentRun>, events: readonly CodevalancheAgentEvent[], run: FitnessReplayRun): boolean {
  return same(buildCodevalancheAgentRunControlProjection(state, readCodevalancheAgentRunControlRevision(events)), run.control)
}

/** One replay session: open (durable), then read, validate and fold each run in order. */
function measureSession(input: {
  session: number
  mode: FitnessReplayMode
  open: () => { store: { list(runId?: string): CodevalancheAgentEvent[] }; initialization: string; openMs?: number }
  runs: readonly FitnessReplayRun[]
}): { session: FitnessReplaySession; mismatches: number } {
  gc?.()
  const opened = input.open()
  const afterLoadBytes = heapUsed()
  let peakBytes = afterLoadBytes
  let mismatches = 0
  const samples = input.runs.map((run, index) => {
    const t0 = performance.now()
    const events = readCodevalancheAgentEventsForProjection(opened.store, run.runId)
    const t1 = performance.now()
    const validation = validateCodevalancheAgentEventLog(events)
    const t2 = performance.now()
    const state = replayCodevalancheAgentRun(events)
    const t3 = performance.now()
    if (!validation.ok) throw new Error(`fitness_replay_log_invalid:${run.runId}:${validation.errors.join(",")}`)
    if (!oracleCheck(state, events, run)) mismatches += 1
    peakBytes = Math.max(peakBytes, heapUsed())
    return { run: index + 1, readMs: roundFitnessMs(t1 - t0), validateMs: roundFitnessMs(t2 - t1), replayMs: roundFitnessMs(t3 - t2) }
  })
  const afterReplayBytes = heapUsed()
  return {
    session: {
      session: input.session,
      initialization: opened.initialization,
      ...(opened.openMs !== undefined ? { openMs: opened.openMs } : {}),
      heap: { afterLoadBytes, afterReplayBytes, peakBytes: Math.max(peakBytes, afterReplayBytes) },
      runs: samples,
    },
    mismatches,
  }
}

function replayCell(input: {
  mode: FitnessReplayMode
  events: number
  runs: readonly FitnessReplayRun[]
  sessions: number
  options: EngineeringBaselineOptions
  fixtureSha256: string
  scheduleSha256: string
  open: () => { store: { list(runId?: string): CodevalancheAgentEvent[] }; initialization: string; openMs?: number }
  extra?: Record<string, unknown>
}): Cell {
  const id = `replay/${input.mode}/e${input.events}/r${input.runs.length}`
  const base = {
    id, kind: "replay", mode: input.mode, events: input.events, runs: input.runs.length, capability: true,
    fixtureSha256: input.fixtureSha256, scheduleSha256: input.scheduleSha256,
    plannedSessions: input.sessions, budgetMs: input.options.cellBudgetMs, ...input.extra,
  }
  const sessions: FitnessReplaySession[] = []
  const failures: Record<string, unknown>[] = []
  const timeouts: Record<string, unknown>[] = []
  let mismatches = 0
  const started = performance.now()
  try {
    for (let session = 1; session <= input.sessions; session += 1) {
      if (performance.now() - started > input.options.cellBudgetMs) {
        timeouts.push({ afterSessions: sessions.length, budgetMs: input.options.cellBudgetMs })
        break
      }
      const measured = measureSession({ session, mode: input.mode, open: input.open, runs: input.runs })
      sessions.push(measured.session)
      mismatches += measured.mismatches
    }
  } catch (error) {
    failures.push({ cell: id, afterSessions: sessions.length, error: error instanceof Error ? error.message : String(error) })
  }
  const oracle = { consistent: mismatches === 0, checkedRuns: sessions.length * input.runs.length, mismatches }
  let status: FitnessStatus = "pass"
  let reason = "observed"
  let evidence = "sessions[].runs[] raw samples; summary recomputed by the receipt shape gate"
  if (failures.length > 0) {
    status = "fail"; reason = "replay_error"; evidence = String(failures[0]!.error)
  } else if (mismatches > 0) {
    status = "fail"; reason = "replay_oracle_mismatch"; evidence = `${mismatches} replays disagreed with the owner's own control`
  } else if (sessions.length < input.options.minSessions) {
    status = "not_measured"; reason = "timeout_insufficient_sessions"
    evidence = `${sessions.length} of ${input.sessions} sessions within ${input.options.cellBudgetMs} ms; ${input.options.minSessions} needed`
  }
  return {
    ...base, status, reason, evidence, sessions, oracle, failures, timeouts,
    summary: status === "pass"
      ? summarizeFitnessReplaySessions(sessions, { seed: input.options.seed, iterations: input.options.bootstrapIterations, minSessions: input.options.minSessions })
      : null,
  }
}

async function jsonBytesCell(input: { events: number; runs: readonly FitnessReplayRun[]; journal: CodevalancheAgentEvent[]; fixtureSha256: string; scheduleSha256: string }): Promise<Cell> {
  const id = `json-bytes/e${input.events}/r${input.runs.length}`
  const base = { id, kind: "json_bytes", events: input.events, runs: input.runs.length, capability: true, fixtureSha256: input.fixtureSha256, scheduleSha256: input.scheduleSha256 }
  const store = createInMemoryCodevalancheAgentEventStore(input.journal)
  const deps = { store, providers: {}, now: () => TIMESTAMP, newId: (prefix: string) => `${prefix}_fitness` } as unknown as CodevalancheAgentApiRuntimeDeps
  const read = async (runId: string, payload: Record<string, unknown>) => {
    const response = await executeCodevalancheAgentApiRequest(deps, buildCodevalancheAgentApiRequest({ id: "req_fitness", timestamp: TIMESTAMP, runId, payload: payload as never }))
    if (!response.ok) throw new Error(`fitness_list_events_refused:${runId}:${response.error}`)
    return response
  }
  try {
    const perRun: FitnessJsonBytesRun[] = []
    for (const [index, run] of input.runs.entries()) {
      const head = run.events.at(-1)!.seq
      const full = await read(run.runId, { action: "list_events" })
      const atHead = await read(run.runId, { action: "list_events", afterSeq: head })
      const control = await read(run.runId, { action: "list_events", afterSeq: head, projection: "control" })
      if (!same(control.control, run.control) || control.state !== undefined) throw new Error(`fitness_control_answer_mismatch:${run.runId}`)
      perRun.push({ run: index + 1, fullReadBytes: bytes(full), headStateBytes: bytes(atHead), controlBytes: bytes(control) })
    }
    return {
      ...base, status: "pass", reason: "observed",
      evidence: "UTF-8 bytes of JSON.stringify of the API runtime's list_events answers: no cursor (full read), afterSeq=head (state), afterSeq=head&projection=control (F01)",
      perRun, summary: summarizeFitnessJsonBytes(perRun),
    }
  } catch (error) {
    return { ...base, status: "fail", reason: "json_bytes_error", evidence: error instanceof Error ? error.message : String(error), perRun: [], summary: null }
  }
}

function skippedCell(input: { mode: FitnessReplayMode; events: number; runs: number; reason: string; evidence: string; capability?: boolean }): Cell {
  return {
    id: `replay/${input.mode}/e${input.events}/r${input.runs}`, kind: "replay", mode: input.mode, events: input.events, runs: input.runs,
    capability: input.capability ?? true, status: "not_measured", reason: input.reason, evidence: input.evidence,
    sessions: [], failures: [], timeouts: [], summary: null,
  }
}

const UNMEASURED = [
  {
    metric: "wire_bytes", status: "not_measured", capability: false, reason: "not_supported",
    evidence: "the harness calls the API runtime in process: no HTTP server, framing, compression or retries exist on this path; only JSON UTF-8 bytes are measured",
  },
  {
    metric: "native_process_tree_cpu", status: "blocked", capability: true, reason: "launch_not_authorized",
    evidence: "needs the native hosts / packaged app running (scripts/measure-codevalanche-desktop-performance.mjs samples the process tree); the owner refused application launches (spec, global constraint 3) and no new authorization exists",
  },
  {
    metric: "native_process_tree_memory", status: "blocked", capability: true, reason: "launch_not_authorized",
    evidence: "same prerequisite as native_process_tree_cpu: a launched, PID-tracked process tree; Node heap of this harness is a different metric and is not a substitute",
  },
  {
    metric: "packaged_startup", status: "blocked", capability: true, reason: "launch_not_authorized",
    evidence: "needs a rehearsal-identity installer, an install and launches (scripts/measure-codevalanche-desktop-performance.mjs --allow-install); installs and launches are not authorized",
  },
  {
    metric: "ui", status: "blocked", capability: true, reason: "launch_not_authorized",
    evidence: "UI timings need the packaged app on screen; no launch and no computer-use session are authorized",
  },
  {
    metric: "os_page_cache_cold_replay", status: "not_measured", capability: false, reason: "not_supported",
    evidence: "a cold OS page cache needs a reboot or a privileged cache flush; a fresh directory or profile does not prove it",
  },
]

const LIMITS = [
  "Observe mode: no threshold, no gate and no verdict is derived from these numbers. `pass` means measured with valid raw samples and a consistent replay oracle.",
  "One process, sequential: module caches and the OS page cache are warm. Durable sessions reopen the same journal; the first open after a write may walk the chain (`scan`) and later opens may adopt a checkpoint -- `initializationSources` counts which.",
  "Memory read = the product in-memory store's list(runId) (a filter over the whole journal plus a shallow copy). Durable read = the product JSONL store through readCodevalancheAgentEventsForProjection (listImmutable), after opening it with chain verification.",
  "Runs of a session replay in fixed order 1..R; there is no concurrency. A 20-run journal is 20 histories in one log: not 20 provider agents, not DAG throughput and not support for 50 agents.",
  "Heap = V8 heapUsed of this harness process after a forced GC when --expose-gc is given; it is not RSS and not native memory.",
  "JSON bytes = UTF-8 bytes of the API runtime's answer serialized as JSON; HTTP framing, compression and retries (wire bytes) are not measured.",
  "The fixture is synthetic: one terminal tool streaming stdout chunks of 64..1024 seeded characters with an evidence copy each; approvals, questions and diffs are not in it.",
  "The machine was not quiesced; other work may have run concurrently. freeMemoryBytesAtStart and the CIM ambient CPU load record the starting background.",
  "Durable journals above durableMaxJournalEvents, or whose estimated write time would overrun the run's wall-clock budget, are not written (load budget); the measured append cost per event is recorded so a skipped cell's cost is stated, not guessed.",
]

export async function runCodevalancheEngineeringBaseline(partial: Partial<EngineeringBaselineOptions> = {}) {
  const options = { ...DEFAULT_ENGINEERING_BASELINE_OPTIONS, ...partial }
  const log = options.log ?? (() => {})
  const runStarted = performance.now()
  const runCounts = [...options.runCounts].sort((left, right) => left - right)
  const maxRuns = runCounts.at(-1)!
  const cells: Cell[] = []
  // One directory per invocation: the journals AND their anchors (written beside a
  // journal's root) live under it, so teardown removes both and a second
  // invocation in the same process never meets the first one's anchor.
  const durableBase = mkdtempSync(path.join(CODEVALANCHE_TEST_ISOLATED_ROOT, "fitness-"))
  const durableRoots: string[] = []
  const appendCosts: { events: number; appendedEvents: number; ms: number }[] = []
  const fixtureBuilds: Record<string, unknown>[] = []
  for (const events of options.eventCounts) {
    const built = performance.now()
    const runs: FitnessReplayRun[] = []
    for (let runIndex = 0; runIndex < maxRuns; runIndex += 1) runs.push(await generateFitnessReplayRun({ events, runIndex, seed: options.seed }))
    const stages = buildFitnessReplaySchedule({ events, runCounts, seed: options.seed })
    fixtureBuilds.push({ events, runs: maxRuns, generationMs: roundFitnessMs(performance.now() - built) })
    log(`fixture e${events}: ${maxRuns} runs`)

    for (const [stageIndex, runCount] of runCounts.entries()) {
      const cellRuns = runs.slice(0, runCount)
      const journal = materializeFitnessJournal(runs, stages, stageIndex + 1)
      const fixtureSha256 = fitnessFixtureSha256(runs, runCount)
      const scheduleSha256 = fitnessScheduleSha256(stages, stageIndex + 1)
      cells.push(replayCell({
        mode: "memory", events, runs: cellRuns, sessions: options.memorySessions, options, fixtureSha256, scheduleSha256,
        open: () => ({ store: createInMemoryCodevalancheAgentEventStore(journal), initialization: "in_memory" }),
      }))
      cells.push(await jsonBytesCell({ events, runs: cellRuns, journal, fixtureSha256, scheduleSha256 }))
      log(`memory e${events} r${runCount}: ${cells.at(-2)!.status}`)
    }

    // Durable: one journal per event count, grown stage by stage through the product append.
    let root: string | null = null
    let writer: ReturnType<typeof createJsonlCodevalancheAgentEventStore> | null = null
    let written = 0
    for (const [stageIndex, runCount] of runCounts.entries()) {
      const perEvent = appendCosts.length > 0
        ? appendCosts.reduce((sum, cost) => sum + cost.ms, 0) / appendCosts.reduce((sum, cost) => sum + cost.appendedEvents, 0)
        : null
      const cost = perEvent ? `; measured durable append ≈ ${perEvent.toFixed(2)} ms/event on this machine, ≈ ${Math.round((events * runCount * perEvent) / 1000)} s to write` : ""
      if (events * runCount > options.durableMaxJournalEvents) {
        cells.push(skippedCell({
          mode: "durable", events, runs: runCount, reason: "load_budget",
          evidence: `journal of ${events * runCount} events > durableMaxJournalEvents ${options.durableMaxJournalEvents}${cost}`,
        }))
        continue
      }
      const elapsed = performance.now() - runStarted
      const estimate = perEvent === null ? null : (events * runCount - written) * perEvent
      if (options.totalBudgetMs > 0 && estimate !== null && elapsed + estimate > options.totalBudgetMs) {
        cells.push(skippedCell({
          mode: "durable", events, runs: runCount, reason: "load_budget",
          evidence: `growing the journal to ${events * runCount} events needs ≈ ${Math.round(estimate / 1000)} s; ${Math.round(elapsed / 1000)} s of the ${Math.round(options.totalBudgetMs / 1000)} s run budget already used${cost}`,
        }))
        continue
      }
      try {
        if (!root) {
          root = path.join(durableBase, `journal-e${events}`)
          durableRoots.push(root)
          writer = createJsonlCodevalancheAgentEventStore({ rootDir: root, createdAt: TIMESTAMP, leaseOwnerId: "fitness-baseline-writer" })
        }
        const journal = materializeFitnessJournal(runs, stages, stageIndex + 1)
        const appendStarted = performance.now()
        for (const event of journal.slice(written)) writer!.append(event)
        appendCosts.push({ events, appendedEvents: journal.length - written, ms: performance.now() - appendStarted })
        written = journal.length
        const durableRoot = root
        cells.push(replayCell({
          mode: "durable", events, runs: runs.slice(0, runCount), sessions: options.durableSessions, options,
          fixtureSha256: fitnessFixtureSha256(runs, runCount), scheduleSha256: fitnessScheduleSha256(stages, stageIndex + 1),
          extra: { journalEvents: journal.length },
          open: () => {
            const opened = performance.now()
            const runtime = createJsonlCodevalancheAgentEventStoreRuntime({ rootDir: durableRoot, createdAt: TIMESTAMP })
            return { store: runtime.store, initialization: runtime.initialization.source, openMs: roundFitnessMs(performance.now() - opened) }
          },
        }))
        log(`durable e${events} r${runCount}: ${cells.at(-1)!.status}`)
      } catch (error) {
        cells.push({
          ...skippedCell({ mode: "durable", events, runs: runCount, reason: "fixture_write_error", evidence: error instanceof Error ? error.message : String(error) }),
          status: "fail",
        })
      }
    }
  }

  try { rmSync(durableBase, { recursive: true, force: true }) } catch { /* recorded below */ }
  const durableRootsRemoved = !existsSync(durableBase) && durableRoots.every((root) => !existsSync(root))
  const failures = cells.flatMap((cell) => [
    ...((cell.failures as Record<string, unknown>[] | undefined) ?? []),
    ...((cell.timeouts as Record<string, unknown>[] | undefined) ?? []).map((timeout) => ({ cell: cell.id, timeout })),
    ...(cell.status === "fail" ? [{ cell: cell.id, reason: cell.reason, evidence: cell.evidence }] : []),
  ])
  const receipt: Record<string, unknown> = {
    schema: CODEVALANCHE_ENGINEERING_BASELINE_SCHEMA,
    mode: "observe",
    enforcement: { gate: false, thresholds: null, reason: "observe only: repetitions, precision, comparisons, correction and material floor are recorded and approved after this baseline (spec P4)" },
    generatedAt: new Date().toISOString(),
    commit: readCommit(),
    hashes: readHashes(),
    machine: await readMachine(options.machineProbe),
    os: { platform: process.platform, release: os.release(), version: os.version(), arch: process.arch, type: os.type() },
    versions: readVersions(),
    protocol: {
      seed: options.seed,
      eventCounts: options.eventCounts,
      runCounts,
      modes: ["memory", "durable"],
      sessions: { memory: options.memorySessions, durable: options.durableSessions },
      durableMaxJournalEvents: options.durableMaxJournalEvents,
      totalBudgetMs: options.totalBudgetMs || null,
      runWallClockMs: roundFitnessMs(performance.now() - runStarted),
      cellBudgetMs: options.cellBudgetMs,
      quantile: "nearest-rank",
      resamplingUnit: "session",
      bootstrap: { iterations: options.bootstrapIterations, minSessions: options.minSessions, confidence: 0.95, interval: "percentile", seed: options.seed },
      sampleUnit: "one run's read + validate + replay inside a session; a session reopens the journal",
      gc: gc ? "forced_before_each_session" : "not_exposed",
      schedule: "seeded interleaving per stage; the journal of R runs extends the journal of the previous run count",
      fixture: "run owner + fake terminal provider; stdout chunks 64..1024 seeded chars, each with an evidence copy; 6 fixed lifecycle events",
      fixtureBuilds,
      durableAppendCosts: appendCosts.map((cost) => ({ ...cost, ms: roundFitnessMs(cost.ms) })),
    },
    capabilities: { replayMemory: true, replayDurable: true, jsonBytes: true, nodeHeap: true, wireBytes: false, nativeProcessTree: false, packagedStartup: false, ui: false },
    cells,
    unmeasured: UNMEASURED,
    containment: {
      locators: "CODEVALANCHE_DESKTOP_USER_DATA_DIR, CODEVALANCHE_DESKTOP_USAGE_STORE_PATH, CODEVALANCHE_WORKSPACE_ROOT set to the per-process test sandbox before any product import",
      durableJournals: "inside the per-process sandbox under os.tmpdir()",
      network: "none", providers: "fake, in process", applicationLaunched: false, nativeBinariesLaunched: false, liveProfilesTouched: false,
    },
    teardown: { durableRootsRemoved, durableRoots: durableRoots.length, sandboxRemovedOnExit: true },
    failures,
    limits: LIMITS,
  }
  const problems = validateEngineeringBaselineReceipt(receipt)
  receipt.shapeValid = problems.length === 0
  if (problems.length > 0) receipt.shapeErrors = problems
  return receipt
}

function parseArgs(argv: string[]): { out: string | null; options: Partial<EngineeringBaselineOptions> } {
  const values = new Map<string, string>()
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]!
    const value = argv[index + 1]
    if (!key.startsWith("--") || value === undefined) throw new Error(`[engineering-baseline] invalid_argument:${key}`)
    values.set(key.slice(2), value)
  }
  const list = (name: string) => values.has(name) ? values.get(name)!.split(",").map(Number) : undefined
  const number = (name: string) => values.has(name) ? Number(values.get(name)) : undefined
  const options: Partial<EngineeringBaselineOptions> = {}
  const assign = <K extends keyof EngineeringBaselineOptions>(key: K, value: EngineeringBaselineOptions[K] | undefined) => {
    if (value !== undefined) options[key] = value
  }
  assign("seed", number("seed"))
  assign("eventCounts", list("events"))
  assign("runCounts", list("runs"))
  assign("memorySessions", number("memory-sessions"))
  assign("durableSessions", number("durable-sessions"))
  assign("durableMaxJournalEvents", number("durable-max-journal-events"))
  assign("totalBudgetMs", number("total-budget-ms"))
  assign("cellBudgetMs", number("cell-budget-ms"))
  assign("bootstrapIterations", number("bootstrap-iterations"))
  return { out: values.get("out") ?? null, options }
}

async function main(): Promise<void> {
  const { out, options } = parseArgs(process.argv.slice(2))
  if (!out) throw new Error("[engineering-baseline] --out <receipt.json> is required")
  const receipt = await runCodevalancheEngineeringBaseline({ ...options, log: (line) => console.log(`[engineering-baseline] ${line}`) })
  const target = path.resolve(REPO_ROOT, out)
  mkdirSync(path.dirname(target), { recursive: true })
  // The receipt reaches disk even when its shape gate refused it: it says so in its own fields.
  writeFileSync(target, `${JSON.stringify(receipt, null, 1)}\n`, "utf8")
  console.log(`[engineering-baseline] receipt ${path.relative(REPO_ROOT, target)} shapeValid=${receipt.shapeValid}`)
  if (receipt.shapeValid !== true) {
    console.error(JSON.stringify(receipt.shapeErrors))
    process.exitCode = 1
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exitCode = 1
  })
}
