import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { isDeepStrictEqual as equal } from "node:util"
import { startOperation, renderStartPolicy } from "../../scripts/contracts/render-run-start.mjs"
import { protocolReads, renderProtocolReads } from "../../scripts/contracts/render-protocol-reads.mjs"
import { runStreams } from "../../scripts/contracts/render-run-streams.mjs"
import { planMutations, mutateDeclaration } from "../../scripts/contracts/agent-action-mutation-plan.mjs"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const root = "desktop/native/rust/codevalanche-agent-runtime/src/http/"
const lib = "lib/agent/"
const project = get => startOperation(get, protocolReads(get), runStreams(get))
const wire = JSON.parse(read(root + "message_contract.json")).operations["runs.start"]
const operation = project(read)
const generated = read(lib + "codevalancheRunStartPolicy.ts")

test("start projects the exact admission, Send stream and browser shapes", () => {
  const { policy, ...publicWire } = operation
  assert.deepEqual(publicWire, wire)
  assert.deepEqual(JSON.parse(read(root + "input_schemas.json"))[wire.nativeSchema], wire.request)
  const rows = JSON.parse(read("desktop/bridge/browser/operations.json")).operations.filter(row => row.operationId === "runs.start")
  assert.deepEqual(rows, [{ operationId: "runs.start", method: wire.method, path: wire.path, ...wire.browser }])
  assert.deepEqual(policy.deadlines.firstReceipt, { value: 45000, unit: "ms" })
  assert.deepEqual(policy.deadlines.observationRenewal, { value: 600000, unit: "ms" })
  assert.deepEqual(policy.limits.decisionFrame, { value: 65536, unit: "bytes" })
  assert.equal(renderStartPolicy(operation), generated)
})
test("start retains its current JSON, receipt and terminal readers and uses only Send budgets", () => {
  assert.equal(renderProtocolReads(protocolReads(read), operation, read), read(lib + "codevalancheProtocolReads.ts"))
  const client = read(lib + "codevalancheAgentProtocolClient.ts")
  const stream = read(lib + "codevalancheAgentProtocolStreamClient.ts")
  const clock = read(lib + "codevalancheAgentSendReceiptDeadline.ts")
  assert.ok(client.includes("isConfirmedStart(started, status, input.incidentId?.trim())"))
  assert.ok(stream.includes("const proof = readStartReceipt(data, input)"))
  assert.ok(stream.includes("const fields = readSendFinal(data, runId, cursor)"))
  assert.ok(stream.includes("const SEND_DECISION_FRAME_MAX_BYTES = sendPolicy.limits.decisionFrame.value"))
  assert.ok(clock.includes("CODEVALANCHE_AGENT_SEND_RECEIPT_DEADLINE_MS: number = sendPolicy.deadlines.firstReceipt.value"))
  assert.ok(clock.includes("CODEVALANCHE_AGENT_STREAM_IDLE_TIMEOUT_MS = observePolicy.deadlines.idle.value"))
  assert.ok(clock.includes("CODEVALANCHE_AGENT_SEND_RECEIPT_LOOKUP_MS = receiptPolicy.deadlines.clientAttempt.value"))
})
test("every declared start change reaches the public wire or the emitted policy", t => {
  const mutations = planMutations("runs.start", operation)
  assert.ok(mutations.length > 0)
  for (const item of mutations) {
    const changed = mutateDeclaration(operation, item)
    const { policy, ...rest } = changed
    if (item.parts[0] === "policy") assert.notEqual(renderStartPolicy(changed), generated, item.id)
    else assert.equal(equal(rest, wire), false, item.id)
  }
  t.diagnostic(JSON.stringify({ operation: "runs.start", total: mutations.length, refused: [], changed: mutations.map(item => item.id) }))
})
for (const [file, from, to] of [
  ["service", "self.dispatch_list(ctx, request, lease)", "self.dispatch_other(ctx, request, lease)"],
  ["listing", 'method == "POST" && path == RUNS_PATH', 'method == "GET" && path == RUNS_PATH'],
  ["listing", "return match self.start(", "return match self.other("],
  ["start", 'request.method != "POST"', 'request.method != "GET"'],
  ["start", "match self.start(ctx, request, lease)", "match self.other(ctx, request, lease)"],
  ["start", "edge::schema(contract::SCHEMA,", "edge::schema(OTHER, "],
  ["start", 'reply::error(400, "send_command_invalid")', 'reply::error(400, "other")'],
  ["start_queue", '"error":BINDING_MISMATCH', '"error":OTHER'],
  ["start_queue", '"requestId":ctx.request_id,"ok":false,"error":BINDING_MISMATCH', '"error":OTHER'],
  ["start/reply", "error: QUEUE_CLAIM_ACTIVE", "error: OTHER"],
  ["start/reply", "error: PROMPT_NOT_PERSISTED", "error: OTHER"],
  ["send_stream", "let admission = self.admit_send_stream(", "let admission = self.other("],
  ["send_stream", "self.observe_send_stream(ctx,", "self.other(ctx,"],
  ["send_stream", "Duration::from_millis(pump::OBSERVATION_MAX_MS)", "Duration::from_millis(100)"],
  ["start", "reply::busy(&ctx.request_id, None)", "reply::busy(other, None)"],
  ["start", "reply::busy(&ctx.request_id, run.as_deref())", "reply::busy(&ctx.request_id, None)"],
  ["start", "reply::not_persisted(&run)", "reply::not_persisted(&other)"],
  ["start", "reply::not_persisted_after_reap(&run_id)", "reply::not_persisted_after_reap(&other)"],
]) {
  test("start rejects a detached native link in " + file + " (" + from + ")", () => {
    const key = root + "runs/" + file + ".rs"
    const altered = read(key).replace(from, to)
    assert.notEqual(altered, read(key))
    assert.throws(() => project(name => name === key ? altered : read(name)), /Start transport changed|Unsupported start declaration/u)
  })
}

for (const [label, mutate] of [
  ["incident id bound", op => { op.browser.payload.incidentId = "boundedText:127" }],
  ["decision frame", op => {
    op.sse.run_decisions2 = op.sse.run_decisions
    delete op.sse.run_decisions
  }],
  ["decision unit", op => { op.policy.limits.decisionFrame.unit = "ms" }],
]) {
  test("start rejects a detached native projection for " + label, () => {
    const key = "contracts/agent-replies/runs.start.json"
    const altered = JSON.parse(read(key))
    assert.deepEqual(altered, operation)
    mutate(altered)
    assert.notDeepEqual(altered, operation)
    assert.throws(() => project(name => name === key ? JSON.stringify(altered) : read(name)),
      /Unsupported start declaration/u)
  })
}
