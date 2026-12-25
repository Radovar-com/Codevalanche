import assert from "node:assert/strict"
import test from "node:test"
import {
  readCodevalancheAgentStudioSendStream,
  runCodevalancheAgentNextActionsStreamed,
} from "../../lib/agent/codevalancheAgentProtocolStreamClient.ts"

const runId = "run_recovery"
const frame = (event: string, value: unknown) => `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`
const lag = frame("lagged", {
  runId, logId: "log", fromSeq: 1, toSeq: 2, count: 2, recovery: "durable_replay_required",
})
const final = frame("final_response", { requestId: "finish", runId, ok: true })
const events = [1, 2].map(seq => ({
  v: 1, runId, seq, ts: "2026-09-26T02:00:00.000Z", kind: "tool.stdout", payloadV: 1,
  payload: { toolCallId: "tool", chunk: "private-output" },
}))

for (const mode of ["offline", "short", "missing-first", "recover", "lost-tail"] as const) {
  test(`replay after lag checks the announced range and the last read (${mode})`, async () => {
    const body = new Response(lag + final).body
    const delivered: number[] = []
    const diagnostics: string[] = []
    let reads = 0
    const result = await runCodevalancheAgentNextActionsStreamed(runId, {
      fetchImpl: async path => {
        if (!path.includes("/events")) return { ok: true, body }
        reads++
        if (mode === "offline" || (mode === "recover" && reads === 1) || (mode === "lost-tail" && reads === 2)) {
          throw new Error("private-path")
        }
        return { ok: true, json: async () => ({
          ok: true, runId, requestId: "read", events: mode === "missing-first" ? events.slice(1) : mode === "short" ? events.slice(0, 1) : events,
        }) }
      },
      onDiagnostic: value => diagnostics.push(value.code),
      onEvent: event => delivered.push(event.seq),
    })
    assert.equal(reads, 2)
    assert.equal(body?.locked, false)
    assert.deepEqual(delivered, mode === "offline" || mode === "missing-first" ? [] : mode === "short" ? [1] : [1, 2])
    if (mode === "recover") {
      assert.equal(result.ok, true)
      assert.deepEqual(diagnostics, ["sse_projection_lagged"])
    } else {
      assert.equal(result.ok, false)
      assert.equal(result.error, "stream_run_incomplete_projection")
      assert.deepEqual(diagnostics, ["sse_projection_lagged", "sse_projection_recovery_incomplete"])
    }
  })
}

test("a failed body cancellation cannot hold or replace a terminal response", { timeout: 3000 }, async () => {
  for (const stalled of [true, false]) {
    let calls = 0
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(final)) },
      cancel() {
        calls++
        if (stalled) return new Promise<void>(() => {})
        throw new Error("private-cleanup")
      },
    })
    const answer = await runCodevalancheAgentNextActionsStreamed(runId, {
      fetchImpl: async () => ({ ok: true, body }), onEvent: () => assert.fail(),
    })
    assert.equal(answer.requestId, "finish")
    assert.equal(body.locked, false)
    assert.equal(calls, 1)
    // The terminal answer deliberately precedes asynchronous cleanup. Let
    // the reader propagate its rejection before checking the local marker.
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(performance.getEntriesByName("codevalanche.fallback.stream.cancel").length, stalled ? 0 : 1)
  }
  assert.equal(performance.getEntriesByName("codevalanche.fallback.stream.cancel").length, 1)
})

test("an unreadable send never reports admission and preserves the caller's abort reason", async () => {
  const input = { admissionKey: "test", onReceipt: () => assert.fail(), onEvent: () => assert.fail() }
  const response = { ok: false, json() { throw new Error("private-refusal") } }
  const lost = await readCodevalancheAgentStudioSendStream(response, input)
  assert.equal(lost.error, "stream_run_transport_lost")
  const controller = new AbortController()
  const reason = new Error("stop")
  controller.abort(reason)
  await assert.rejects(readCodevalancheAgentStudioSendStream(response, { ...input, signal: controller.signal }), error => error === reason)
  assert.equal(performance.getEntriesByName("codevalanche.fallback.stream.refusal").length, 1)
  assert.doesNotMatch(JSON.stringify(performance.getEntriesByType("mark")), /private-/)
})
