/**
 * Lot G — G3 (TR-13, trace audit): THE RUN STREAM'S LAST REPLAY READS FROM ITS
 * CURSOR, NOT THE WHOLE RUN.
 *
 * When the server's bounded projection lags (or a frame was too large), the
 * run stream catches up from the run's log with `?afterSeq=<cursor>` (Lot G —
 * G1, TR-01). But the replay at `final_response` and at an `error` frame still
 * read the WHOLE run (`/events`), and it is the long, loud runs that lag: all
 * of it read again at the end only to apply the few events after the cursor
 * (everything at or below it is skipped).
 *
 * The one replay that keeps reading the whole run is the one at a stream that
 * ended with no final answer: that answer IS the run's answer then, and its
 * callers read its events (the terminal session client looks for approval
 * events in it).
 */
import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { runCodevalancheAgentNextActionsStreamed } from "../../lib/agent/codevalancheAgentProtocolStreamClient.ts"
import { createEmptyCodevalancheChatKernelState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"

const RUN_ID = "run_tr13c"
const LOG_ID = "codevalanche_agent_event_log_v1"

function outputEvent(seq: number): CodevalancheAgentEvent {
  return {
    v: 1, runId: RUN_ID, seq, ts: "2026-09-26T02:00:00.000Z", kind: "tool.stdout", payloadV: 1,
    payload: { toolCallId: `external_${RUN_ID}`, chunk: `line ${seq} of the agent's output: ${"x".repeat(120)}\n` },
  } as CodevalancheAgentEvent
}

function sse(event: string, data: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

type Read = { url: string; events: number; phase: string }

/** One run stream the test writes to, and the run's log as far as it was published. */
function fakeRun(total: number) {
  const log = Array.from({ length: total }, (_, index) => outputEvent(index + 1))
  const encoder = new TextEncoder()
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c } })
  const reads: Read[] = []
  let published = 0
  let phase = "running"
  const fetchImpl = (async (input: string) => {
    if (input.endsWith("/run/stream")) return { ok: true, status: 200, body }
    if (input.includes("/events")) {
      const cursor = new URL(input, "http://localhost").searchParams.get("afterSeq")
      const events = log.filter((event) => event.seq <= published && event.seq > Number(cursor ?? "0"))
      reads.push({ url: input, events: events.length, phase })
      return {
        ok: true, status: 200,
        json: async () => ({
          requestId: "events", ok: true, runId: RUN_ID,
          state: { ...createEmptyCodevalancheChatKernelState(), runId: RUN_ID, status: published === total ? "finished" : "running" },
          events,
        }),
      }
    }
    throw new Error(`unexpected request: ${input}`)
  }) as never
  return {
    log, reads, fetchImpl,
    publishTo: (seq: number) => { published = seq },
    send: (frame: string) => controller.enqueue(encoder.encode(frame)),
    end: () => { try { controller.close() } catch { /* already closed */ } },
    enter: (next: string) => { phase = next },
  }
}

async function waitFor(check: () => boolean, ms = 5_000): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return check()
}

/** Streams events 1..`streamed`, then the server lags; the window catches up to `caughtUp`. */
async function runUntilLagged(run: ReturnType<typeof fakeRun>, streamed: number, caughtUp: number, delivered: number[]) {
  const result = runCodevalancheAgentNextActionsStreamed(RUN_ID, {
    fetchImpl: run.fetchImpl,
    onEvent: (event) => { delivered.push(event.seq) },
  })
  run.publishTo(caughtUp)
  for (const event of run.log.slice(0, streamed)) run.send(sse("agent_event", event))
  run.send(sse("lagged", { runId: RUN_ID, logId: LOG_ID, fromSeq: streamed + 1, toSeq: streamed + 1, count: 1, recovery: "durable_replay_required" }))
  assert.equal(await waitFor(() => delivered.at(-1) === caughtUp), true, "the lag is caught up from the log at once (TR-01)")
  assert.deepEqual(run.reads.map((read) => read.url), [`/api/codevalanche-desktop/agent/runs/${RUN_ID}/events?afterSeq=${streamed}`])
  return { running: result }
}

test("after a lag, the replay at the final answer reads only what came after the cursor", async () => {
  const run = fakeRun(3_000)
  const delivered: number[] = []
  const { running } = await runUntilLagged(run, 2_950, 2_980, delivered)
  run.publishTo(3_000)
  run.enter("final")
  run.send(sse("final_response", { requestId: "run", ok: true, runId: RUN_ID, state: { ...createEmptyCodevalancheChatKernelState(), runId: RUN_ID, status: "finished" } }))
  run.end()
  const answer = await running

  assert.equal(answer.ok, true)
  assert.deepEqual(run.reads.filter((read) => read.phase === "final").map((read) => read.url),
    [`/api/codevalanche-desktop/agent/runs/${RUN_ID}/events?afterSeq=2980`], "not the whole run")
  assert.equal(run.reads.find((read) => read.phase === "final")!.events, 20)
  assert.deepEqual(delivered, run.log.map((event) => event.seq), "every event once, in order")
})

test("after a lag, the replay at an error frame reads only what came after the cursor", async () => {
  const run = fakeRun(400)
  const delivered: number[] = []
  const { running } = await runUntilLagged(run, 300, 350, delivered)
  run.publishTo(400)
  run.enter("error")
  run.send(sse("error", { message: "The harness stopped." }))
  run.end()
  const answer = await running

  assert.equal(answer.ok, false)
  assert.deepEqual(run.reads.filter((read) => read.phase === "error").map((read) => read.url),
    [`/api/codevalanche-desktop/agent/runs/${RUN_ID}/events?afterSeq=350`])
  assert.deepEqual(delivered, run.log.map((event) => event.seq))
})

test("a stream that ends with no final answer still reads the whole run: that answer is the run's answer", async () => {
  const run = fakeRun(400)
  const delivered: number[] = []
  const { running } = await runUntilLagged(run, 300, 350, delivered)
  run.publishTo(400)
  run.enter("eof")
  run.end()
  const answer = await running

  assert.deepEqual(run.reads.filter((read) => read.phase === "eof").map((read) => read.url),
    [`/api/codevalanche-desktop/agent/runs/${RUN_ID}/events`])
  assert.equal(answer.ok, true)
  assert.equal(answer.events?.length, 400, "its callers read every event from it")
  assert.deepEqual(delivered, run.log.map((event) => event.seq))
})
