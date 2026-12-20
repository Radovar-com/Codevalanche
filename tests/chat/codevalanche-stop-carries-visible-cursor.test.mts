import assert from "node:assert/strict"
import test from "node:test"
import {
  requestCodevalancheAgentRunCancel,
  type CodevalancheAgentProtocolFetch,
} from "../../lib/agent/codevalancheAgentProtocolClient.ts"

const runId = "run_ă +/seen"
const requestId = "req_0123456789ab"
const pressedAt = "2026-12-03T05:10:20.123Z"
const receipt = { viewEpoch: "engine-generation-a", viewSeq: 42 }

test("Stop binds the seen cursor to the encoded run and keeps it on a timeout retry", async () => {
  const calls: { path: string; method: string | undefined; body: string | undefined }[] = []
  const fakeFetch: CodevalancheAgentProtocolFetch = async (path, init) => {
    calls.push({ path, method: init?.method, body: init?.body })
    if (calls.length === 1) throw new DOMException("fixture", "TimeoutError")
    return { ok: true, json: async () => ({ ok: true, requestId, stoppedRunId: runId }) }
  }
  const result = await requestCodevalancheAgentRunCancel({ runId, requestId, pressedAtMs: Date.parse(pressedAt), ...receipt }, fakeFetch)

  assert.equal(result.stoppedRunId, runId)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], calls[1])
  const sent = calls[0]!
  assert.equal(sent.path, "/api/codevalanche-desktop/agent/runs/run_%C4%83%20%2B%2Fseen/cancel")
  assert.equal(sent.method, "POST")
  assert.deepEqual(JSON.parse(sent.body!), { id: requestId, pressedAt, reason: "user", autoCancelIfSafe: true, ...receipt })
})

test("an older Stop caller still sends the same body without a cursor", async () => {
  const fakeFetch: CodevalancheAgentProtocolFetch = async (_path, init) => {
    assert.deepEqual(JSON.parse(init?.body ?? "null"), { id: requestId, reason: "legacy", autoCancelIfSafe: false })
    return { ok: true, json: async () => ({ ok: true, requestId }) }
  }
  assert.equal((await requestCodevalancheAgentRunCancel({ runId, requestId, reason: "legacy", autoCancelIfSafe: false }, fakeFetch)).ok, true)
})
