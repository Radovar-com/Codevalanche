import assert from "node:assert/strict"
import test from "node:test"
import schema from "../companionProtocol.schema.json" with { type: "json" }
import * as contracts from "../generated/companionValidators.js"
import { listRoutes, resolveRoute, isUpstreamRequestAllowed, isUpstreamWriteAllowed } from "../policy.mjs"
import { resolveWebRemoteRoute } from "../webRemoteAuthority.mjs"

const desktop = "/api/codevalanche-desktop"
const runs = desktop + "/agent/runs"
const page = "?afterSeq=7&pageVersion=1&pageSize=128"
const detail = "?pageVersion=1&seq=1&offset=0"
const catalog = "?workspaceRoot=%2Ffixture&driverId=codex-cli&harnessId=codex&connectionId=conn_1"
const queue = "?conversationId=c"
const reads = [
  ["companion-host-load", "/companion/host-load", desktop + "/host-load"],
  ["companion-options", "/companion/options", desktop + "/agent/companion"],
  ["companion-models", "/companion/models", desktop + "/models"],
  ["runs", "/mirror/runs", runs],
  ["run-events", "/mirror/runs/r/events?pageVersion=1&afterSeq=7&wait=2&since=7", runs + "/r/events" + page],
  ["run-stream", "/mirror/runs/r/stream" + page, runs + "/r/events" + page],
  ["run-events-detail", "/mirror/runs/r/events/detail" + detail, runs + "/r/events/detail" + detail],
  ["attachment", "/mirror/attachments/ws/a.txt", desktop + "/agent/chat-attachments?workspaceId=ws&attachmentId=a.txt"],
  ["companion-archived-conversations", "/companion/archive/conversations?limit=1", desktop + "/archive/conversations?limit=1"],
  ["companion-harness-commands", "/companion/harness-commands" + catalog, desktop + "/harness-commands" + catalog],
  ["companion-prompt-queue", "/companion/workspaces/ws/prompt-queue" + queue, "/api/codevalanche/workspaces/ws/prompt-queue" + queue],
  ["companion-goals", "/companion/workspaces/ws/conversations/c/goals", "/api/codevalanche/workspaces/ws/conversations/c/goals"],
]
const writes = [
  ["companion-run-start", "/companion/runs", runs],
  ["companion-attachment", "/companion/attachments", desktop + "/agent/chat-attachments"],
  ...["cancel", "question", "recover", "steer"].map(action => [
    action === "question" ? "companion-question" : "companion-run-" + action,
    "/companion/runs/r/" + action, runs + "/r/" + action,
  ]),
]

test("declared bridge resources and run operations resolve to their exact desktop paths", () => {
  const routes = listRoutes()
  for (const [method, cases] of [["GET", reads], ["POST", writes]]) {
    for (const [id, path, upstream] of cases) {
      // Only construct an in-memory Fetch request. No listener or network.
      const request = new Request("https://fixture.invalid" + path, { method })
      const route = resolveRoute(request.method, request.url)
      assert.equal(route.ok, true, path)
      assert.deepEqual(resolveRoute(method.toLowerCase(), path), route)
      assert.equal(route.route.id, id)
      const declared = routes.filter(item => item.id === id)
      assert.equal(declared.length, 1)
      assert.equal(declared[0].method, method)
      assert.equal(declared[0].kind, route.route.kind)
      assert.equal(route.upstreamPath, upstream)
      const guard = method === "GET" ? isUpstreamRequestAllowed : isUpstreamWriteAllowed
      assert.equal(guard(method, upstream), true, id)
      const other = method === "GET" ? "POST" : "GET"
      assert.deepEqual(resolveRoute(other, path), { ok: false, status: 405, reason: "method_not_allowed" })
      assert.deepEqual(resolveRoute(method, path.split("?")[0] + "/extra"), { ok: false, status: 404, reason: "route_not_found" })
    }
  }
})

test("host-load has its own wire response and the browser subset accepts ordinary reads only", () => {
  const wire = schema["x-wire-routes"]["companion-host-load"]
  assert.deepEqual(wire, { request: "CompanionEmptyRequest", response: "CompanionHostLoadResponse" })
  assert.equal(contracts.validateCompanionHostLoadResponse({ ok: true, snapshot: null }), true)
  assert.equal(contracts.validateCompanionHostLoadResponse({ ok: true }), false)
  assert.equal(isUpstreamRequestAllowed("GET", desktop + "/host-load?limit=1"), false)
  assert.equal(isUpstreamWriteAllowed("POST", desktop + "/host-load"), false)
  for (const [id, path, upstream] of reads) {
    if (id === "attachment" || id === "run-stream") {
      assert.throws(() => resolveWebRemoteRoute("GET", path), /web_remote_route_refused/)
    } else {
      const row = resolveWebRemoteRoute("GET", path)
      assert.deepEqual([row.routeId, row.upstreamPath], [id, upstream])
    }
  }
})

test("wire shapes do not replace route-specific parameter checks or the independent upstream guard", () => {
  assert.equal(contracts.validateCompanionEventsQuery({ pageVersion: 1 }), true)
  assert.equal(contracts.validateCompanionWorkspaceId("ws:1"), true)
  const attachment = resolveRoute("GET", "/mirror/attachments/ws:1/file")
  assert.equal(attachment.upstreamPath, desktop + "/agent/chat-attachments?workspaceId=ws%3A1&attachmentId=file")
  assert.equal(isUpstreamRequestAllowed("GET", attachment.upstreamPath), false)
  for (const [path, reason] of [
    ["/mirror/runs/r/events?pageVersion=1", "page_requires_after_seq"],
    ["/mirror/runs/r/stream?pageVersion=1&afterSeq=1&afterSeq=2", "page_query_invalid"],
    ["/mirror/runs/r/events/detail?pageVersion=1&seq=0&offset=0", "detail_seq_invalid"],
    ["/mirror/runs/" + "r".repeat(129) + "/events", "run_id_invalid"],
    ["/mirror/attachments/" + "w".repeat(129) + "/file", "workspace_id_invalid"],
    ["/mirror/attachments/ws/" + "a".repeat(161), "attachment_id_invalid"],
    ["/companion/workspaces/ws/prompt-queue", "queue_query_invalid"],
    ["/companion/archive/conversations?limit=201", "archive_query_invalid"],
    ["/companion/harness-commands", "harness_commands_query_invalid"],
  ]) assert.deepEqual(resolveRoute("GET", path), { ok: false, status: 400, reason })
  assert.deepEqual(resolveRoute("GET", "/mirror/runs/r/events?pageVersion=2"),
    { ok: false, status: 400, reason: "page_version_unsupported", supportedPageVersions: [1] })
})

test("the method check precedes run validation and paged reads keep their exact typed parameters", () => {
  const runId = "r".repeat(128)
  const long = runId + "a"
  for (const [method, path] of [["GET", "/mirror/runs/" + long + "/events"], ["POST", "/companion/runs/" + long + "/cancel"]]) {
    assert.deepEqual(resolveRoute("HEAD", path), { ok: false, status: 405, reason: "method_not_allowed" })
    assert.deepEqual(resolveRoute(method, path), { ok: false, status: 400, reason: "run_id_invalid" })
  }
  assert.deepEqual(resolveRoute("POST", "/companion/runs/" + runId + "/cancel").params, { runId })
  assert.deepEqual(resolveRoute("GET", "/mirror/runs/" + runId + "/events" + page).params, {
    runId, pageRead: { ok: true, paged: true, query: page.slice(1), afterSeq: 7, pageSize: 128 },
  })
})

test("one URL parse per resolution even for paged and route-specific queries", t => {
  const url = t.mock.method(globalThis, "URL")
  for (const [, path] of reads) {
    url.mock.resetCalls()
    assert.equal(resolveRoute("GET", path).ok, true)
    assert.equal(url.mock.callCount(), 1, path)
  }
})

test("goal edits reach the owner with both reviewed fields or are refused", async () => {
  const { buildCompanionGoalActionBody: relay } = await import("../policy-queue-goals.mjs")
  const initial = { action: "set_goal", objective: "Start" }
  assert.deepEqual(relay(initial), { ok: true, body: initial })
  const edit = { ...initial, objective: "Change", goalId: "goal_a", expectedControlRevision: 4 }
  assert.deepEqual(relay(edit), { ok: true, body: edit })
  for (const body of [
    { ...initial, goalId: "goal_a" },
    { ...initial, expectedControlRevision: 4 },
    { ...edit, expectedControlRevision: -1 },
  ]) assert.equal(relay(body).ok, false)
})
