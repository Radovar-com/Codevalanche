import test from "node:test"
import assert from "node:assert/strict"
import { readCodevalancheAgentStudioSendStream } from "../../lib/agent/codevalancheAgentProtocolStreamClient.ts"

const input = { admissionKey: "a", workspaceId: "w", workspaceRoot: "X:/synthetic", conversationId: "c", incidentId: "i" }
const receipt = { ...input, runId: "r", received: true }
const start = { ok: true, requestId: "req", runId: "r", incidentId: "i", receipt, state: { runId: "r" } }
const noop = () => {}
async function send(value) {
  const calls = []
  const raw = "event: send_receipt\ndata: " + JSON.stringify(value) + "\n\n"
  const result = await readCodevalancheAgentStudioSendStream(new Response(raw), {
    ...input, onReceipt: (data, facts) => { calls.push([data.runId, facts]) }, onDecisions: noop, onEvent: noop,
  })
  return { calls, result }
}

test("A legacy send frame can lack optional evidence while a negotiated frame reports exact sequences", async () => {
  const { incidentId, workspaceRoot, ...legacy } = receipt
  assert.equal((await send({ ...start, receipt: legacy })).calls.length, 1)
  const sent = await send({ ...start, decisionVersion: 1, stateSeq: 3,
    receipt: { ...receipt, workspaceRoot: "x:\\Synthetic\\", terminalSeq: 4, claimSeq: null, toolCallId: "tool" } })
  assert.deepEqual(sent.calls, [["r", { state: 3, terminal: 4, decisionVersion: 1 }]])
  // A project opened through a link is still the project the send named.
  assert.equal((await send({ ...start, receipt: { ...receipt, workspaceRoot: "D:/registered" } })).calls.length, 1)
})

test("A contradictory first frame cannot transfer a foreign run or mark it received", async () => {
  for (const change of [{ error: "bad" }, { runId: "other" }, { state: { runId: "other" } },
    { requestId: "" }, { incidentId: "other" }, { receipt: null }]) {
    const attempt = await send({ ...start, ...change })
    assert.deepEqual(attempt.calls, [], JSON.stringify(change))
    assert.equal(attempt.result.error, "stream_run_transport_lost")
  }
  for (const change of [{ received: false }, { runId: "other" }, { workspaceId: "other" }, { conversationId: "other" },
    { incidentId: "other" }, { admissionKey: "other" }, { workspaceRoot: "" }, { toolCallId: 7 },
    { error: "bad" }, { ok: false }, { status: "pending" }]) {
    const attempt = await send({ ...start, receipt: { ...receipt, ...change } })
    assert.deepEqual(attempt.calls, [], JSON.stringify(change))
    assert.equal(attempt.result.error, "stream_run_transport_lost")
  }
})

test("A native refusal without a request id remains a refusal and a partial delivery keeps its proof", async () => {
  const read = (body, status) => readCodevalancheAgentStudioSendStream(Response.json(body, { status }),
    { ...input, onReceipt: () => assert.fail(), onEvent: noop })
  for (const status of [200, 400, 403, 409, 500]) {
    const failure = { ok: false, error: "send_unavailable" }
    assert.deepEqual(await read(failure, status), { ...failure, requestId: "unknown" })
  }
  const partial = { ok: false, requestId: "req", error: "delivery", runId: "r", incidentId: "i", receipt }
  assert.deepEqual(await read(partial, 500), partial)
  // Sent through a link, the refusal carries the registered folder and must still say why.
  const linked = { ...partial, error: "codevalanche_agent_run_workspace_root_mismatch",
    receipt: { ...receipt, workspaceRoot: "D:/registered" } }
  assert.deepEqual(await read(linked, 409), linked)
  for (const change of [{ ok: true }, { error: 1 }, { runId: "other" }, { receipt: { ...receipt, workspaceId: "other" } }]) {
    assert.equal((await read({ ...partial, ...change }, 500)).error, "stream_run_transport_lost")
  }
  for (const malformed of [null, {}, { ok: false }, { ok: false, error: 2 }]) {
    assert.equal((await read(malformed, 400)).error, "stream_run_transport_lost")
  }
})

test("The admission reader tracks Rust dispatch, identity, all six counters and decision negotiation", async () => {
  const { readFileSync } = await import("node:fs")
  const { protocolReads, renderStartReceipt, renderSendFinal } = await import("../../scripts/contracts/render-protocol-reads.mjs")
  const root = new URL("../../", import.meta.url)
  const read = file => readFileSync(new URL(file, root), "utf8").replaceAll("\r", "")
  const start = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations["runs.start"]
  const lookup = protocolReads(read)["admissions.receipt"]
  const render = (op, reader = read) => renderStartReceipt(op, lookup, reader)
  const output = render(start)
  assert.ok(read("lib/agent/codevalancheProtocolReads.ts").endsWith(output + renderSendFinal(start, read)))
  const counters = Object.keys(start.response.properties.receipt.properties).filter(key => key.endsWith("Seq"))
  assert.equal(counters.length, 6)
  for (const [file, field] of [
    ["send_stream", 'admitted["receipt"]["received"] == true'],
    ["send_stream", 'admitted["receipt"]["runId"] == *id'],
    ["send_stream", 'admitted["decisionVersion"] = json!(1)'],
    ["send_stream", 'frame("send_receipt", first)'],
    ["send_stream", 'frame("send_receipt", &encoded)'],
    ["send_stream", 'if admitted["ok"] == false'],
    ["start", 'response["receipt"] = receipt'],
    ["start", 'response["stateSeq"] = json!(sequence)'],
    ["send_admission", '"workspaceRoot":root'],
    ["send_admission", 'receipt["incidentId"] = incident.clone()'],
    ...["toolCallId", ...counters].map(key => ["send_admission", 'receipt["' + key + '"] = json!']),
  ]) {
    const changed = path => path.endsWith("/" + file + ".rs") ? read(path).replaceAll(field, "different") : read(path)
    assert.throws(() => render(start, changed), /Unsupported native send admission/u, file + " " + field)
  }
  for (const field of Object.keys(start.response.properties.receipt.properties)) {
    const changed = structuredClone(start)
    delete changed.response.properties.receipt.properties[field]
    assert.throws(() => render(changed), /Unsupported native send admission/u)
  }
})

const done = { requestId: "done", ok: true, runId: "r", headSeq: 1, state: { runId: "r", status: "finished" } }
function finalFrame(answer) {
  const values = [["send_receipt", start], ["agent_event", { runId: "r", seq: 1, kind: "run.started" }], ["final_response", answer]]
  const raw = values.map(([event, data]) => "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n").join("")
  return readCodevalancheAgentStudioSendStream(new Response(raw), { ...input, onReceipt: noop, onEvent: noop })
}

test("A Send final frame needs matching run, state, cursor and native transcript evidence", async () => {
  for (const change of [{ runId: "other" }, { headSeq: 2 }, { state: { runId: "other" } }, { state: null },
    { state: { runId: "r", status: 1 } }, { error: "bad" }, { requestId: "" },
    { assistantBodySha256: "wrong" }, { finalText: { text: "not native" } }]) {
    const reply = await finalFrame({ ...done, ...change })
    assert.equal(reply.error, "stream_run_incomplete_projection", JSON.stringify(change))
    assert.equal(reply.runId, "r")
  }
  const newer = { ...done, state: { ...done.state, status: "future_status" } }
  assert.deepEqual(await finalFrame(newer), newer, "a status from a newer engine keeps the finished answer")
  const quota = { requestId: "quota", ok: false, error: "quota", runId: "r", headSeq: 1, quotaCheckpoint: {} }
  assert.deepEqual(await finalFrame(quota), quota)
})

test("The final reader keeps older frames, filters auxiliary evidence and follows terminal status", async () => {
  assert.deepEqual(await finalFrame(done), done)
  const complete = { ...done, assistantBodySha256: "5".repeat(64), nativeTerminalOutcome: "succeeded", finalText: "text",
    usageRateLimit: { providerId: "example", fiveHourResetsAt: null, fiveHourStatus: "ok" } }
  assert.deepEqual(await finalFrame(complete), complete)
  for (const [status, outcome] of [["finished", "succeeded"], ["cancelled", "stopped"], ["failed", "failed"]]) {
    const frame = { ...done, state: { ...done.state, status }, nativeTerminalOutcome: outcome }
    assert.deepEqual(await finalFrame(frame), frame)
    const mixed = await finalFrame({ ...frame, nativeTerminalOutcome: "other", usageRateLimit: { providerId: 1 } })
    assert.equal(mixed.ok, true)
    assert.equal(mixed.nativeTerminalOutcome, undefined)
    assert.equal(mixed.usageRateLimit, undefined)
  }
  assert.equal((await finalFrame({ ...done, nativeTerminalOutcome: "failed" })).nativeTerminalOutcome, undefined)
})

test("The final reader cannot lose the native cursor, transcript, outcome or required provider", async () => {
  const { readFileSync } = await import("node:fs")
  const { renderSendFinal } = await import("../../scripts/contracts/render-protocol-reads.mjs")
  const root = new URL("../../", import.meta.url)
  const read = file => readFileSync(new URL(file, root), "utf8").replaceAll("\r", "")
  const op = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations["runs.start"]
  for (const [file, text] of [
    ["send_stream", 'value["headSeq"] = json!(head)'],
    ["send_stream", "add_native_terminal_outcome(&mut value, status)"],
    ["service", 'envelope["nativeTerminalOutcome"]'],
    ["agents", 'result["assistantBodySha256"]'],
    ["kernel_run_status", 'Self::Finished => Some("succeeded")'],
    ["kernel_run_status", 'Self::Cancelled => Some("stopped")'],
    ["kernel_run_status", 'Self::Failed => Some("failed")'],
  ]) {
    const changed = path => path.endsWith("/" + file + ".rs") ? read(path).replaceAll(text, "different") : read(path)
    assert.throws(() => renderSendFinal(op, changed), /Unsupported native Send final/u)
  }
  for (const change of [fields => fields.headSeq.minimum++, fields => fields.assistantBodySha256.pattern = ".*",
    fields => fields.nativeTerminalOutcome.enum.pop(), fields => fields.usageRateLimit.required.pop(),
    fields => fields.usageRateLimit.properties.fiveHourResetsAt.type[0] = "string"]) {
    const changed = structuredClone(op)
    change(changed.sse.final_response.properties)
    assert.throws(() => renderSendFinal(changed, read), /Unsupported native Send final/u)
  }
})

test("The non-streaming start cannot dispatch a second request from an incomplete admission", async () => {
  const { executeCodevalancheAgentProtocolPrompt, startCodevalancheAgentProtocolRun } =
    await import("../../lib/agent/codevalancheAgentProtocolClient.ts")
  const command = { workspaceRoot: "/fixture", workspaceId: "w", prompt: "test", selectedModelId: "codex:gpt-5.6" }
  const success = { requestId: "req", ok: true, runId: "r", state: { runId: "r", status: "running" } }
  for (const [status, patch] of [[200, { runId: undefined }], [200, { state: undefined }], [200, { requestId: "" }],
    [200, { state: {} }], [200, { state: { runId: "other" } }], [200, { incidentId: 7 }],
    [200, { error: "conflict" }], [200, { holdingRunId: "s" }], [202, {}], [409, {}]]) {
    let calls = 0
    const replies = await executeCodevalancheAgentProtocolPrompt(command, async () => {
      calls++
      return Response.json({ ...success, ...patch }, { status })
    })
    assert.deepEqual([calls, replies.length, replies[0]?.ok], [1, 1, false], JSON.stringify([status, patch]))
  }
  assert.deepEqual(await startCodevalancheAgentProtocolRun(command,
    async () => ({ ok: true, json: async () => success })), success)
  const denied = { ok: false, error: "busy", holdingRunId: "r" }
  assert.deepEqual(await startCodevalancheAgentProtocolRun(command,
    async () => Response.json(denied, { status: 409 })), { ...denied, requestId: "unknown" })
  const foreign = await startCodevalancheAgentProtocolRun({ ...command, incidentId: "i" },
    async () => Response.json({ ...success, incidentId: "j" }))
  assert.equal(foreign.ok, false)
})

test("A plain admission needs the same native status and state on replay as at creation", async () => {
  const { readFileSync } = await import("node:fs")
  const { protocolReads, renderStartReceipt } = await import("../../scripts/contracts/render-protocol-reads.mjs")
  const root = new URL("../../", import.meta.url)
  const read = file => readFileSync(new URL(file, root), "utf8").replaceAll("\r", "")
  const start = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations["runs.start"]
  const lookup = protocolReads(read)["admissions.receipt"]
  for (const [name, before, after] of [
    ["start", "reply::accepted(&ctx.request_id, &run, &response, &state)", "reply::accepted(other, &run, &response, &state)"],
    ["start/reply", "Reply::send_state(200, body, Some(state))", "Reply::send_state(202, body, Some(state))"],
    ["start/reply", "Reply::send_state(200, body, Some(state))", "Reply::send_state(200, body, None)"],
    ["start/reply", '"no-store, max-age=0"', '"public"'],
    ["start_queue", "encoded(200, body, Some(&state)", "encoded(202, body, Some(&state)"],
    ["start_queue", "encoded(200, body, Some(&state)", "encoded(200, body, None"],
  ]) {
    const path = "desktop/native/rust/codevalanche-agent-runtime/src/http/runs/" + name + ".rs"
    const changed = read(path).replaceAll(before, after)
    assert.notEqual(changed, read(path), before)
    assert.throws(() => renderStartReceipt(start, lookup, file => file === path ? changed : read(file)),
      /Unsupported native send admission/u, name + " " + after)
  }
})
