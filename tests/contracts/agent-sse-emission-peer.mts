import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  observeCodevalancheAgentRunningWorkStream as observe,
  runCodevalancheAgentNextActionsStreamed as execute,
} from "../../lib/agent/codevalancheAgentProtocolStreamClient.ts"
import { executionStreamPolicy } from "../../lib/agent/codevalancheRunStreams.ts"

const [frames, cases, done]: [string[], [number, string, number, string][], string] = JSON.parse(readFileSync(0, "utf8"))
const reply = (wire: string) => async () => new Response(wire, { headers: { "content-type": "text/event-stream" } })

async function live(wire: string) {
  const seen: unknown[] = []
  const result = await observe({
    fetchImpl: reply(wire),
    signal: new AbortController().signal,
    onFrame(frame) { seen.push(frame); return "accepted" },
  })
  return { seen, result }
}

async function failure(wire: string) {
  const diagnostics: string[] = []
  const result = await execute("r", {
    fetchImpl: reply(wire), onEvent() { assert.fail() },
    onDiagnostic(item) { diagnostics.push(item.code) },
  })
  return { error: result.error, diagnostics }
}

const [snapshot, delta, error] = frames
assert.ok(snapshot && delta && error)
const original = await live(snapshot + delta)
assert.deepEqual(original, {
  seen: [
    { kind: "snapshot", epoch: "boot", seq: 4, serverNowMs: 500,
      rows: [{ runId: "a", origin: "conversation", status: "running", liveness: "live" }],
      coordinatorSummaryHint: { tenantId: "t", userId: "u", revision: "one" } },
    { kind: "delta", epoch: "boot", seq: 5, serverNowMs: 501,
      changed: [{ runId: "b", origin: "automation", status: "running", liveness: "live" }],
      deleted: ["a"], runOrder: ["b"], coordinatorSummaryHint: null },
  ],
  result: { kind: "closed" },
})
assert.deepEqual(await failure(error), { error: "bad\nmessage", diagnostics: [] })
assert.deepEqual(await execute("r", { fetchImpl: reply(done), onEvent() { assert.fail() } }),
  { requestId: "req", ok: true, runId: "r" })
assert.equal(cases.length, 45)
for (const [row, key, mode, wire] of cases) {
  if (row === 2) {
    assert.deepEqual(await failure(wire), {
      error: executionStreamPolicy.errors[2], diagnostics: ["malformed_sse_event"],
    })
    continue
  }
  const changed = await live(row === 0 ? wire + delta : snapshot + wire)
  const optional = key === "coordinatorSummaryHint" || (row === 1 && (key === "runOrder" || key === "serverNowMs"))
  if (optional && mode !== 2) {
    // Older writers may omit these. The consumer must see the omission,
    // especially for a hint clear, where explicit null and absence differ.
    const expected = structuredClone(original)
    const item = expected.seen[row]
    assert.ok(item && typeof item === "object" && Object.hasOwn(item, key))
    assert.ok(Reflect.deleteProperty(item, key))
    assert.deepEqual(changed, expected, key)
    assert.notDeepEqual(changed, original)
  } else {
    assert.deepEqual(changed, { seen: original.seen.slice(0, row), result: { kind: "lagged" } }, key)
  }
}
