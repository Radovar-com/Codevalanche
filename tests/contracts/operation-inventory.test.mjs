import assert from "node:assert/strict"
import test from "node:test"
import { verifyActionConsumer, verifyActionProjection } from "../../scripts/contracts/operation-inventory-actions.mjs"
import { inventory, snapshot } from "../../scripts/contracts/operation-inventory.mjs"
import { agent, key, normalized, runs, runtime, shell, workspace } from "../../scripts/contracts/operation-inventory-http.mjs"

const files = snapshot(process.cwd())
const catalog = "contracts/workspace_routes.json"
const bindings = runtime + "http/bindings.rs"
const messages = "lib/generated/contracts/agent-message/index.ts"
const screen = "lib/generated/contracts/agent-screen/index.ts"
function changed(file, before, after) {
  const sources = new Map(files), input = sources.get(file)
  assert.ok(input?.includes(before), "Missing mutation target " + file)
  sources.set(file, input.replace(before, after))
  return sources
}

test("the operation inventory is deterministic and counts each method exactly once", () => {
  const data = inventory(files)
  assert.deepEqual(inventory(new Map([...files].reverse())), data)
  const { summary, pilot, operations, outside } = data
  const ids = operations.map(op => op.id)
  assert.equal(new Set(ids).size, operations.length)
  assert.equal(ids.length, summary.httpCandidates + summary.studioCommands + summary.subscriptions + summary.windowEvents)
  assert.equal(summary.pilotDistinct, new Set(Object.values(pilot).flat()).size)
  assert.deepEqual(pilot.actions.slice().sort(), ["approve", "cancel", "question"].map(tail => key("POST", runs + tail)))
  assert.deepEqual(pilot.remote.slice().sort(), ["answer_approval", "answer_question", "follow_run", "stop"].map(name => "tauri:remote_pcs_" + name))
  assert.ok(outside.every(row => !ids.includes(row.id)))
  assert.ok(outside.some(row => row.id === "tauri:playlist_action" && row.private))
  assert.ok(operations.filter(row => row.pilot).every(row => row.witnesses?.length > 0))
  assert.ok(operations.every(row => row.coverage !== "complete"))
  assert.ok(operations.some(row => row.fixtures?.some(f => f.status >= 400)))
  assert.equal(normalized(agent + "runs/[runId]/question"), normalized(agent + "runs/{runId}/question"))
  assert.notEqual(key("POST", agent + "runs"), key("GET", agent + "runs"))
})

test("composed project URLs and mixed JSON/send streams retain separate evidence", () => {
  const { operations: rows } = inventory(files)
  const start = rows.filter(row => row.id === key("POST", agent + "runs"))
  assert.equal(start.length, 1)
  assert.ok(start[0].variants.includes("json") && start[0].message.sse.includes("send_receipt"))
  assert.equal(start[0].stream, "send-sse")
  assert.equal(rows.find(row => row.id === key("GET", workspace + "projects/attention/stream"))?.stream, "revision-sse")
  for (const path of ["projects/approvals", "projects/attention", "projects/attention/stream", "projects/owner-cards"]) {
    assert.ok(rows.some(row => row.id === key("GET", workspace + path)))
    assert.ok(!rows.some(row => row.id === key("POST", workspace + path)))
  }
  assert.ok(rows.some(row => row.id === key("POST", workspace + "projects/owner-cards/:param/retry")))
  assert.ok(rows.some(row => row.id === key("GET", agent + "runs/:param")))
})

test("Studio UI state writes follow the Rust handler and agree with the read route", () => {
  const file = shell + "native_route_rust_domains.rs"
  const path = "/api/codevalanche/studio-ui-state"
  const rows = inventory(files).operations.filter(row => row.path === path)
  assert.deepEqual(rows.map(row => row.method).sort(), ["GET", "PATCH"])
  assert.ok(rows.find(row => row.method === "PATCH")?.native.some(owner => owner.file === file))
  assert.throws(() => inventory(changed(file, path, path + "-changed")), /Studio UI state read and write paths differ/)
  assert.throws(() => inventory(changed(file, "path == STUDIO_UI_STATE", "path == TERMINAL_SHELLS")), /Studio UI state write binding/)
})

test("losing a route only from the renderer catalog fails", () => {
  const sources = new Map(files)
  const value = JSON.parse(files.get(catalog))
  value.routes = value.routes.filter(row => row.path !== runs + "cancel")
  sources.set(catalog, JSON.stringify(value))
  assert.throws(() => inventory(sources), /catalog vs Studio/)
})

test("the native desktop prefix must match the namespace observed by Studio", () => {
  const routes = "desktop/native/rust/codevalanche-ai-connections/src/routes.rs"
  const expected = 'concat!("/api/codevalanche-desktop/"'
  assert.throws(() => inventory(changed(routes, expected, 'concat!("/api/other-desktop/"')), /Changed desktop prefix/)
})

test("changing a native action or adding a duplicate binding fails", () => {
  const action = agent + "runs/[runId]/approve"
  assert.throws(() => inventory(changed(bindings, action, action + "-changed")), /without parsed Rust methods|native binding/)
  assert.throws(() => inventory(changed(bindings, action, agent + "runs/[runId]/question")), /Duplicate native method/)
})

test("a missing method on an existing agent route cannot hide behind its other method", () => {
  const methods = 'methods: &[("GET", "agent.run"), ("POST", "agent.run")]'
  assert.throws(() => inventory(changed(bindings, methods, 'methods: &[("GET", "agent.run")]')), /native binding/)
})

test("a generated method or response linked to the wrong operation fails", () => {
  assert.throws(() => inventory(changed(messages, '"runs.cancel": { method: "POST"', '"runs.cancel": { method: "GET"')), /Wrong generated method/)
  assert.throws(() => inventory(changed(screen, 'AgentMessageResponses["runs.approve"]', 'AgentMessageResponses["runs.question"]')), /Wrong response type/)
})

test("SSE event renames, missing variants, and a missing project read fail independently", () => {
  assert.throws(() => inventory(changed(messages, '"send_receipt":"send_receipt"', '"send_receipt":"wrong"')), /Changed stream event/)
  assert.throws(() => inventory(changed(shell + "native_route_extensions/agents.rs", "runs.observe_send_stream(", "runs.not_a_send(")), /missing witness/)
  const ingress = shell + "native_route_extensions/missions.rs"
  const composition = shell + "native_composition/missions.rs"
  assert.throws(() => inventory(changed(ingress, "views::attention_from_rows(", "views::attention(")), /missing witness/)
  assert.throws(() => inventory(changed(ingress, "p.attention_rows(", "p.request_cards(")), /missing witness/)
  assert.throws(() => inventory(changed(composition, "views::attention_rows(", "views::request_cards(")), /missing witness/)
  assert.throws(() => inventory(changed(composition, "runs::known_approval_scope", "runs::unknown_scope")), /missing witness/)
  assert.throws(() => inventory(changed(shell + "native_route_extensions/missions.rs", '(Kind::Approvals, "GET")', '(Kind::Approvals, "POST")')), /Missing operation/)
})

test("Tauri command, grant and event-channel omissions fail independently", () => {
  assert.throws(() => inventory(changed(shell + "lib.rs", "host_bridge::remote_pcs_stop,", "")), /Tauri registration/)
  assert.throws(() => inventory(changed("desktop/src-tauri/permissions/desktop-host.toml", '"remote_pcs_answer_approval",', "")), /Tauri permissions/)
  assert.throws(() => inventory(changed(shell + "desktop-host-bridge.js", "codevalanche-desktop:pty-event", "codevalanche-desktop:pty-lost")), /Studio subscriptions/)
})

test("an unbound example cannot claim extra coverage", () => {
  const sources = new Map(files)
  sources.set("contracts/workspace_route_shapes/missing.json", '{"PATCH /api/unbound":{"status":200}}')
  assert.throws(() => inventory(sources), /Unbound fixture/)
})

test("missing DOM listeners and missing local engine handlers are detected", () => {
  const { operations } = inventory(files)
  const event = operations.find(row => row.transport === "window-event")
  const [listener] = event.witnesses
  assert.throws(() => inventory(changed(listener.file, "addEventListener(" + listener.marker, "addEventListener(lost")), /Unpaired DOM event/)
  const pull = operations.find(row => row.id === "POST /api/pull")
  assert.equal(pull.authority, "local-engine")
  assert.equal(pull.stream, "model-pull-stream")
  assert.throws(() => inventory(changed(pull.native[0].file, '("POST", "/api/pull")', '("POST", "/api/lost")')), /Missing composed URL/)
})

test("alternate streams retain their method, route and native witness in the inventory", () => {
  const { operations, outside } = inventory(files)
  for (const [id, stream, marker] of [
    ["POST /api/chat", "model-chat-stream", "fn handle_chat("],
    ["POST /api/pull", "model-pull-stream", "fn handle_pull("],
    [key("GET", workspace + "android-device"), "device-stream", "EventStream::start("],
    ["PATCH /api/codevalanche-desktop/providers/acp/connections", "authentication-ndjson", 'Some("application/x-ndjson")'],
  ]) {
    const matches = [...operations, ...outside].filter(row => row.id === id)
    assert.equal(matches.length, 1, id)
    assert.equal(matches[0].stream, stream, id)
    assert.ok(matches[0].witnesses.some(w => w.marker === marker && w.file.endsWith(".rs")), id)
  }
})

test("the embedded client document must be the full native projection", () => {
  const actions = { cancel: { method: "POST", policy: { errors: ["rejected"] } } }
  const output = "export const operationContracts = " + JSON.stringify(actions) + " as const"
  verifyActionProjection(output, actions)
  assert.throws(() => verifyActionProjection(output.replace("rejected", "lost"), actions), /differs/)
  assert.throws(() => verifyActionProjection("export type Read = unknown", actions), /Missing embedded/)
})

test("Stop requires both the full read before return and the independent receipt check", () => {
  const consumer = [
    'import { approveRun, answerQuestion, cancelRun } from "../generated/contracts/agent-actions/index.ts"',
    'export function approveCodevalancheAgentRun(input) { return approveRun(input.runId, {}, send) }',
    'export function rejectCodevalancheAgentRunApproval(input) { return approveRun(input.runId, {}, send) }',
    'export function answerCodevalancheAgentUserQuestion(input) { return answerQuestion(input.runId, {}, send) }',
    'export function answerCodevalancheAgentElicitation(input) { return answerQuestion(input.runId, {}, send) }',
    'export function prepareCodevalancheAgentRunCancel(input) { const p = cancelRun.prepare(input.runId, {}); return { path:p.path, method:p.method, body:p.body } }',
    'export async function requestCodevalancheAgentRunCancel(request) { const result = await cancelRun.read(request.runId, response); return result }',
    'export function isAgentRunCancelReceiptConsistent(value, runId) { return cancelRun.accepts(runId, value) }',
  ].join("\n")
  assert.equal(verifyActionConsumer(consumer).length, 7)
  const read = "cancelRun.read(request.runId, response)"
  for (const [before, after] of [
    [read, "cancelRun.accepts(request.runId, response) /* " + read + " */"],
    [read, "cancelRun.read(other.runId, response)"],
    ["await " + read, read],
    ["return result", "return response"],
    ["cancelRun.accepts(runId, value)", "true"],
    ["body:p.body", "body:null"],
    ["return answerQuestion", "return approveRun"],
  ]) assert.throws(() => verifyActionConsumer(consumer.replace(before, after)))
})
