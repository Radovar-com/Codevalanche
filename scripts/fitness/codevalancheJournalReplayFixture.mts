/**
 * P4 (9 Oct 2026): THE JOURNAL REPLAY FIXTURE OF THE ENGINEERING BASELINE.
 *
 * A run here is a real run of the run owner (`createCodevalancheAgentRunOwner`)
 * with a fake terminal provider: no network, no provider, no process. Its
 * history is exactly `events` events (100 / 1,000 / 10,000 in the baseline):
 * run.started, tool.requested, tool.started, one tool.stdout + evidence.added
 * pair per output chunk, tool.exited, tool.resolved and run.finished. Clock,
 * ids and chunk contents come from the seed alone, so the same seed builds the
 * same bytes on every machine -- the fixture hash proves it.
 *
 * `runs` independent runs (1 / 5 / 10 / 20) share one journal. The SCHEDULE is
 * the order their events enter the journal: a seeded interleaving, built in
 * stages so the journal of 5 runs is the journal of 1 run plus 4 more runs
 * interleaved after it (a durable journal can then grow from one cell to the
 * next instead of being rewritten). A fixture of 20 runs is not 20 provider
 * agents, not a DAG and not a claim about 50 agents: it is 20 histories in one
 * log.
 */
import { createHash } from "node:crypto"

import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { validateCodevalancheAgentEventLog } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  createCodevalancheAgentRunOwner,
  createFakeCodevalancheAgentTerminalExecProvider,
} from "../../lib/agent/codevalancheAgentRunOwner.ts"
import { replayCodevalancheAgentRun } from "../../lib/agent/codevalancheAgentRunReplay.ts"
import {
  buildCodevalancheAgentRunControlProjection,
  readCodevalancheAgentRunControlRevision,
  type CodevalancheAgentRunControlProjection,
} from "../../lib/agent/codevalancheAgentRunControlProjection.ts"
import { createFitnessSeededRandom } from "./codevalancheFitnessStatistics.mts"

/** run.started, tool.requested, tool.started, tool.exited, tool.resolved, run.finished. */
export const FITNESS_REPLAY_FIXED_EVENTS = 6
export const FITNESS_REPLAY_EPOCH_MS = Date.UTC(2026, 9, 9, 9, 0, 0)
const CHUNK_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789 _-"
const MIN_CHUNK_CHARS = 64
const MAX_CHUNK_CHARS = 1024

export type FitnessReplayRun = {
  runIndex: number
  runId: string
  events: CodevalancheAgentEvent[]
  /** sha256 of the run's events as JSON, in seq order. */
  sha256: string
  /** The oracle: the control the run's own owner reached. */
  control: CodevalancheAgentRunControlProjection
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex")
}

/** A seed for one (seed, events, run) cell of the fixture. */
function cellSeed(seed: number, events: number, runIndex: number): number {
  return Number.parseInt(sha256Hex(`${seed}:${events}:${runIndex}`).slice(0, 8), 16)
}

/**
 * One run whose history is exactly `events` events. The owner writes into a
 * plain array (append = push), so generating 10,000 events stays linear; the
 * whole log is validated once at the end with the product validator, the
 * same accept/refuse set the stores apply append by append.
 */
export async function generateFitnessReplayRun(input: { events: number; runIndex: number; seed: number }): Promise<FitnessReplayRun> {
  const outputEvents = input.events - FITNESS_REPLAY_FIXED_EVENTS
  if (!Number.isSafeInteger(input.events) || outputEvents < 0) throw new RangeError(`fitness_replay_events:${input.events}`)
  const pairs = Math.floor(outputEvents / 2)
  const lone = outputEvents % 2
  const random = createFitnessSeededRandom(cellSeed(input.seed, input.events, input.runIndex))
  const chunk = (index: number) => {
    const length = MIN_CHUNK_CHARS + Math.floor(random() * (MAX_CHUNK_CHARS - MIN_CHUNK_CHARS + 1))
    let text = `${index}:`
    while (text.length < length) text += CHUNK_ALPHABET[Math.floor(random() * CHUNK_ALPHABET.length)]
    return text
  }
  const events: CodevalancheAgentEvent[] = []
  const store = {
    append(event: CodevalancheAgentEvent) { events.push(event) },
    list(runId?: string) { return events.filter((event) => !runId || event.runId === runId).map((event) => structuredClone(event)) },
    listImmutable(runId?: string) { return events.filter((event) => !runId || event.runId === runId) },
  }
  const tag = `e${input.events}r${input.runIndex}`
  let ids = 0
  let tick = 0
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: {
      fitness: {
        ...createFakeCodevalancheAgentTerminalExecProvider({ id: "fitness", transport: "in_process" }),
        async executeStreaming(_request: unknown, emit: {
          stdout: (chunk: string) => void
          evidence: (input: { kind: string; content: string }) => void
          exited: (code: number) => void
        }) {
          for (let index = 0; index < pairs; index += 1) {
            const content = chunk(index)
            emit.stdout(content)
            emit.evidence({ kind: "stream_json", content })
          }
          for (let index = 0; index < lone; index += 1) emit.stdout(chunk(pairs + index))
          emit.exited(0)
          return { ok: true, output: {} }
        },
      },
    },
    now: () => new Date(FITNESS_REPLAY_EPOCH_MS + input.runIndex * 1_000 + (tick += 1) * 10).toISOString(),
    newId: (prefix: string) => `${prefix}_${tag}_${(ids += 1)}`,
  } as never)
  owner.startRun({
    actor: { id: "fitness", kind: "local_user" },
    workspace: { id: "fitness", rootRef: "local:fitness" },
    permissionSnapshot: [{ scope: "terminal.exec", grant: "auto", boundary: "run" }],
  } as never)
  owner.requestTool({ toolCallId: `tool_${tag}`, capabilityId: "terminal.exec", providerId: "fitness", toolInput: { command: "npm test" } } as never)
  await owner.runNextActions()
  const finished: CodevalancheAgentRunState = owner.finishRun()
  if (events.length !== input.events) throw new Error(`fitness_replay_event_count:${events.length}!=${input.events}`)
  const validation = validateCodevalancheAgentEventLog(events)
  if (!validation.ok) throw new Error(`fitness_replay_invalid_log:${validation.errors.join(",")}`)
  if (finished.status !== "finished") throw new Error(`fitness_replay_not_finished:${finished.status}`)
  const replayed = replayCodevalancheAgentRun(events)
  return {
    runIndex: input.runIndex,
    runId: events[0]!.runId,
    events,
    sha256: sha256Hex(JSON.stringify(events)),
    control: buildCodevalancheAgentRunControlProjection(replayed, readCodevalancheAgentRunControlRevision(events)),
  }
}

/**
 * The seeded schedule: for each stage (runs `from`..`to`, 0-based, end
 * exclusive), the order in which the stage's runs append, as run indices.
 * Every run appends its events in seq order; which run appends next is drawn
 * uniformly among the runs that still have events.
 */
export function buildFitnessReplaySchedule(input: { events: number; runCounts: readonly number[]; seed: number }): Uint16Array[] {
  const stages: Uint16Array[] = []
  let from = 0
  for (const to of input.runCounts) {
    if (!Number.isSafeInteger(to) || to <= from) throw new RangeError(`fitness_replay_run_counts:${input.runCounts.join(",")}`)
    const random = createFitnessSeededRandom(cellSeed(input.seed, input.events, -to))
    const remaining = new Map<number, number>()
    for (let run = from; run < to; run += 1) remaining.set(run, input.events)
    const order = new Uint16Array((to - from) * input.events)
    for (let index = 0; index < order.length; index += 1) {
      const open = [...remaining.keys()]
      const run = open[Math.floor(random() * open.length)]!
      order[index] = run
      const left = remaining.get(run)! - 1
      if (left === 0) remaining.delete(run)
      else remaining.set(run, left)
    }
    stages.push(order)
    from = to
  }
  return stages
}

/** The journal of the first `stageCount` stages: each run's events, in schedule order. */
export function materializeFitnessJournal(runs: readonly FitnessReplayRun[], stages: readonly Uint16Array[], stageCount: number): CodevalancheAgentEvent[] {
  const cursor = new Map<number, number>()
  const journal: CodevalancheAgentEvent[] = []
  for (const stage of stages.slice(0, stageCount)) {
    for (const run of stage) {
      const next = cursor.get(run) ?? 0
      journal.push(runs[run]!.events[next]!)
      cursor.set(run, next + 1)
    }
  }
  return journal
}

/** sha256 over the run indices of the first `stageCount` stages, as decimal text (byte order free). */
export function fitnessScheduleSha256(stages: readonly Uint16Array[], stageCount: number): string {
  const hash = createHash("sha256")
  for (const stage of stages.slice(0, stageCount)) hash.update(`${stage.join(",")};`)
  return hash.digest("hex")
}

/** sha256 over the hashes of runs 1..count, in run order. */
export function fitnessFixtureSha256(runs: readonly FitnessReplayRun[], count: number): string {
  return sha256Hex(runs.slice(0, count).map((run) => run.sha256).join("\n"))
}
