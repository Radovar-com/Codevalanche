/**
 * Lot G — G1 (TR-04 🟠): A GAP IS CLOSED BY WHAT WAS APPLIED, NOT BY A FLAG.
 *
 * `_build/audit-cod-20260926/TRACE/FINDINGS.txt` TR-04. While a gap is open
 * (a frame over 1 MiB, or a server lag) the stream client HOLDS later events,
 * up to 512 (`CODEVALANCHE_AGENT_PROTOCOL_HELD_EVENT_LIMIT`). The 513th set
 * `recoveryImpossible`, and nothing ever cleared it: at the end the durable log
 * supplied EVERY event in order, and the client still answered
 * `stream_run_incomplete_projection` -- a finished run shown as failed, its
 * prompt put back, its answer on the server. A read of the log that stopped at
 * a hole set the same flag, for good, even when the next read had no hole.
 *
 * Since TR-01 the client reads the log at once after a dropped frame, so this
 * needs that read to fail (a busy or restarting service) while a long output
 * keeps streaming -- which is exactly when a run prints hundreds of events.
 *
 * THE RULE NOW. The gap is closed when what was applied covers everything the
 * stream announced: nothing still held, and the cursor at or past the highest
 * sequence seen -- the events not held because the bound was reached included.
 * A log that really lacks an event still leaves the run incomplete.
 */
import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  CODEVALANCHE_AGENT_PROTOCOL_HELD_EVENT_LIMIT,
  CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT,
  runCodevalancheAgentNextActionsStreamed,
} from "../../lib/agent/codevalancheAgentProtocolStreamClient.ts"
import { CODEVALANCHE_AGENT_RUN_STREAM_HEARTBEAT_SSE_EVENT } from "../../lib/agent/codevalancheAgentRunStreamHeartbeat.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const RUN_ID = "run_tr04"
const FINAL = { requestId: "req-final", ok: true, runId: RUN_ID, state: { runId: RUN_ID, status: "finished" } }
const sse = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
const heartbeat = (headSeq: number) => sse(CODEVALANCHE_AGENT_RUN_STREAM_HEARTBEAT_SSE_EVENT, {
  runId: RUN_ID, ts: "2026-09-26T05:00:30.000Z", startedAt: "2026-09-26T05:00:00.000Z", elapsedMs: 30_000, headSeq,
})

/** A run of `total` events; the second is a frame over 1 MiB. */
function run(total: number): CodevalancheAgentEvent[] {
  return Array.from({ length: total }, (_unused, index) => ({
    v: 1, runId: RUN_ID, seq: index + 1, ts: "2026-09-26T05:00:00.000Z", kind: "assistant.message", payloadV: 1,
    payload: { text: index === 1 ? "x".repeat(CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT + 1024) : `line ${index + 1}` },
  }) as unknown as CodevalancheAgentEvent)
}

/**
 * The service: the stream sends `frames`; each read of the run's log is
 * answered by the next entry of `logReads` (null: the read fails, the service
 * is busy), the last entry answering every later read.
 */
function service(frames: readonly string[], logReads: ReadonlyArray<readonly CodevalancheAgentEvent[] | null>) {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      controller.close()
    },
  })
  let reads = 0
  const fetchImpl = async (input: string) => {
    if (input.endsWith("/run/stream")) return { ok: true, status: 200, body }
    if (input.includes("/events")) {
      const answer = logReads[Math.min(reads, logReads.length - 1)]
      reads += 1
      if (!answer) throw new TypeError("network: the service is busy")
      return { ok: true, json: async () => ({ ...FINAL, events: answer }) } as never
    }
    throw new Error(`unexpected request: ${input}`)
  }
  return { fetchImpl, reads: () => reads }
}

async function stream(net: ReturnType<typeof service>) {
  const delivered: number[] = []
  const diagnostics: string[] = []
  const result = await runCodevalancheAgentNextActionsStreamed(RUN_ID, {
    fetchImpl: net.fetchImpl as never,
    onEvent: (item) => delivered.push(item.seq),
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.code),
  })
  return { result, delivered, diagnostics }
}

test("more events than the client holds, behind a dropped frame, then a complete log: a finished run, every event once", async () => {
  const all = run(CODEVALANCHE_AGENT_PROTOCOL_HELD_EVENT_LIMIT + 90)
  const net = service([...all.map((item) => sse("agent_event", item)), sse("final_response", FINAL)], [null, all])
  const { result, delivered, diagnostics } = await stream(net)
  assert.equal(net.reads(), 2, "the read at the dropped frame failed; the end's read answered")
  assert.equal(result.ok, true, `a run whose log supplied every event is not incomplete (got ${result.error})`)
  assert.deepEqual(delivered, all.map((item) => item.seq), "every event once, in order")
  assert.equal(diagnostics.includes("sse_projection_recovery_incomplete"), false)
})

test("a read that stopped at a hole does not poison the next one: a later complete read closes the gap", async () => {
  // Fewer events than the bound: only the hole could have made the run incomplete.
  const all = run(60)
  // The hole is the dropped frame itself: nothing held can fill it, only a later read.
  const withHole = all.filter((item) => item.seq !== 2)
  const frames = [...all.map((item) => sse("agent_event", item)), heartbeat(60), sse("final_response", FINAL)]
  // At the dropped frame the read fails; at the heartbeat the log lacks event 2; at the end it is whole.
  const net = service(frames, [null, withHole, all])
  const { result, delivered } = await stream(net)
  assert.equal(net.reads(), 3)
  assert.equal(result.ok, true, `got ${result.error}`)
  assert.deepEqual(delivered, all.map((item) => item.seq), "every event once, in order")
})

test("a hole in the log that a held event fills lets the rest of the log follow, past the hold bound", async () => {
  const all = run(CODEVALANCHE_AGENT_PROTOCOL_HELD_EVENT_LIMIT + 90)
  // The end's read lacks event 40, which the stream sent and the client holds;
  // the events past the bound were not held and come only from the log.
  const net = service([...all.map((item) => sse("agent_event", item)), sse("final_response", FINAL)], [null, all.filter((item) => item.seq !== 40)])
  const { result, delivered } = await stream(net)
  assert.equal(result.ok, true, `got ${result.error}`)
  assert.deepEqual(delivered, all.map((item) => item.seq), "every event once, in order")
})

test("a log that really lacks events the stream announced still leaves the run incomplete", async () => {
  const all = run(CODEVALANCHE_AGENT_PROTOCOL_HELD_EVENT_LIMIT + 90)
  // The log ends before the last events the stream sent (the ones past the hold bound).
  const net = service([...all.map((item) => sse("agent_event", item)), sse("final_response", FINAL)], [null, all.slice(0, -5)])
  const { result, delivered, diagnostics } = await stream(net)
  assert.equal(result.ok, false)
  assert.equal(result.error, "stream_run_incomplete_projection")
  assert.equal(Math.max(...delivered), all.length - 5, "nothing past what the log could vouch for")
  assert.ok(diagnostics.includes("sse_projection_recovery_incomplete"))
})
