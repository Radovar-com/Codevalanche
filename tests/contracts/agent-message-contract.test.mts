import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import { dispatchBrowserOperation, resolveBrowserOperation } from "../../desktop/bridge/browser/dispatch.mjs"
import {
  getCodevalancheAgentRunEvents,
  getCodevalancheAgentRunEventsSince,
  getCodevalancheAgentRunEventsPage,
  getCodevalancheAgentRunHistory,
  requestCodevalancheAgentExternalRun,
  requestCodevalancheAgentRunCancel,
  requestCodevalancheAgentRunRecovery,
  runCodevalancheAgentNextActions,
  runCodevalancheAgentNextActionsStreamed,
  startCodevalancheAgentProtocolRun,
  type CodevalancheAgentProtocolFetch,
} from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { observeCodevalancheAgentRunStream } from "../../lib/agent/codevalancheAgentProtocolStreamClient.ts"

const fixture = JSON.parse(readFileSync(new URL("../fixtures/contracts/agent-message.json", import.meta.url), "utf8"))
const generator = new URL("../../scripts/contracts/generate-message-contract.mjs", import.meta.url)

test("the message transport is self-contained and Studio binds the response on the agent side", () => {
  const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replace(/\r\n/g, "\n")
  const transport = "lib/generated/contracts/agent-message/index.ts"
  const responses = "lib/agent/codevalancheAgentMessage.generated.ts"
  const manifest = JSON.parse(read("lib/generated/contracts/agent-message/manifest.json"))
  assert.doesNotMatch(read(transport), /\bimport\b|CodevalancheAgentApiResponse/)
  assert.match(read(responses), /import type \{ CodevalancheAgentApiResponse \} from "\.\/codevalancheAgentApiResponse\.ts"/)
  assert.match(read(responses), /from "\.\.\/generated\/contracts\/agent-message\/index\.ts"/)
  for (const file of [transport, responses]) {
    assert.equal(manifest.artifacts[file], createHash("sha256").update(read(file)).digest("hex"), file)
  }
})

test("Agent message contract agrees with Rust, browser catalog and Studio's HTTP messages", async () => {
  assert.ok(existsSync(generator), "the canonical message contract needs a consumer parity check")
  const parity = spawnSync(process.execPath, ["scripts/contracts/generate-message-contract.mjs", "--check"], {
    encoding: "utf8",
    cwd: new URL("../../", import.meta.url),
  })
  assert.equal(parity.status, 0, parity.stderr || parity.stdout || String(parity.error))

  const calls: Array<{ path: string; method?: string; body?: Record<string, unknown> }> = []
  const record: CodevalancheAgentProtocolFetch = async (path, init) => {
    calls.push({ path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body) : undefined })
    return { ok: true, json: async () => ({ ok: true, requestId: "fixture", runId: "run_fixture" }) }
  }
  const stream: typeof fetch = async (path, init) => {
    await record(String(path), { method: init?.method ?? "GET", body: String(init?.body ?? "") })
    const data = init?.method === "POST"
      ? 'event: final_response\ndata: {"ok":true,"requestId":"fixture","runId":"run_fixture"}\n\n'
      : 'event: observe_end\ndata: {"runId":"run_fixture","reason":"settled","lastObservedSeq":7}\n\n'
    return new Response(data, { headers: { "content-type": "text/event-stream" } })
  }
  for (const { input } of fixture.start) await startCodevalancheAgentProtocolRun(input, record)
  await requestCodevalancheAgentExternalRun({ ...fixture.start[0].input, runId: "run_fixture" }, record)
  await runCodevalancheAgentNextActions("run_fixture", record)
  const executed = await runCodevalancheAgentNextActionsStreamed("run_fixture", { fetchImpl: stream, onEvent: () => {} })
  assert.equal(executed.ok, true)
  await requestCodevalancheAgentRunCancel({ runId: "run_fixture" }, record)
  await requestCodevalancheAgentRunRecovery({ runId: "run_fixture", decision: "continue" }, record)
  const observed = await observeCodevalancheAgentRunStream("run_fixture", { afterSeq: 7, fetchImpl: stream, onEvent: () => {} })
  assert.deepEqual(observed, { kind: "settled" })

  for (const [index, expected] of fixture.calls.entries()) {
    const actual = calls[index]
    assert.ok(actual, expected.operation)
    assert.equal(actual.method, expected.method, `${expected.operation}.method`)
    assert.equal(actual.path, expected.path, `${expected.operation}.path`)
    for (const [key, value] of Object.entries(expected.fields ?? {})) {
      const actualValue = key.split(".").reduce<unknown>((body, segment) => (body as Record<string, unknown> | undefined)?.[segment], actual.body)
      assert.deepEqual(actualValue, value, `${expected.operation}.request.${key}`)
    }
  }
  assert.equal(calls.length, fixture.calls.length)

  for (const [operationId, payload] of [
    ["runs.cancel", { reason: "user" }],
    ["runs.recover", { decision: "continue" }],
  ] as const) {
    const expected = fixture.calls.find((call: { operation: string }) => call.operation === operationId)
    const browser = resolveBrowserOperation({ operationId, params: { runId: "run_fixture" }, payload })
    assert.equal(browser.ok, true, operationId)
    assert.ok("method" in browser)
    assert.equal(browser.method, expected.method, operationId)
    assert.equal(browser.path, expected.path, operationId)
    assert.deepEqual(browser.body, payload, operationId)
  }
  for (const operationId of ["runs.execute.stream", "runs.observe", "admissions.receipt"]) {
    const browser = resolveBrowserOperation({ operationId })
    assert.equal(browser.ok, false, operationId)
    assert.ok("reason" in browser)
    assert.equal(browser.reason, "browser_operation_unknown", operationId)
  }
})

test("Browser Start forwards optional incident metadata under the existing authorization", async () => {
  const options = { rootAllowed: () => true }
  const payload = {
    acceptedPrompt: "synthetic message",
    workspace: { id: "workspace_fixture", rootRef: "local:/fixture" },
    engine: { selectedModelId: "codex:gpt-fixture" },
  }
  const start = { operationId: "runs.start", payload }
  const legacy = resolveBrowserOperation(start, options)
  assert.equal(legacy.ok, true, JSON.stringify(legacy))

  const incidentId = "draft_28-xyz"
  const request = { ...start, payload: { ...payload, incidentId } }
  const withIncident = resolveBrowserOperation(request, options)
  assert.equal(withIncident.ok, true, JSON.stringify(withIncident))
  assert.ok("body" in legacy && "body" in withIncident)
  assert.deepEqual(withIncident.body, { ...legacy.body, incidentId })

  for (const invalid of [null, 42, "", "has/slash", "x".repeat(129)]) {
    const rejected = resolveBrowserOperation({ ...start, payload: { ...payload, incidentId: invalid } }, options)
    assert.equal(rejected.ok, false, JSON.stringify(invalid))
  }
  const dispatchOptions = {
    ...options,
    registeredRootAllowed: options.rootAllowed,
    target: "http://fixture.invalid",
    headers: (headers: HeadersInit) => headers,
    bridgeId: "fixture",
    executeWithDetach: () => { throw new Error("unexpected detached execution") },
  }
  const forwarded = await dispatchBrowserOperation(request, {
    ...dispatchOptions,
    authorized: () => true,
    fetchImpl: async (url: string, init: RequestInit) => {
      assert.equal(url, "http://fixture.invalid/api/codevalanche-desktop/agent/runs")
      assert.equal(init.method, "POST")
      assert.ok(typeof init.body === "string")
      assert.equal(JSON.parse(init.body).incidentId, incidentId)
      return Response.json({ ok: true, runId: "run_fixture", incidentId })
    },
  })
  assert.equal(forwarded.status, 200)
  assert.equal(JSON.parse(forwarded.text).incidentId, incidentId)

  const unauthorized = await dispatchBrowserOperation(request, {
    ...dispatchOptions,
    authorized: () => false,
    fetchImpl: () => { throw new Error("unauthorized Start reached the engine") },
  })
  assert.equal(unauthorized.status, 401)
})

test("Studio explicitly uses the generated method on every message read", async () => {
  const calls: Array<{ path: string; method?: string }> = []
  const fetchImpl: CodevalancheAgentProtocolFetch = async (path, init) => {
    calls.push({ path, method: init?.method })
    return { ok: true, json: async () => ({ ok: true }) }
  }
  await getCodevalancheAgentRunEvents("run_fixture", fetchImpl)
  await getCodevalancheAgentRunEventsSince("run_fixture", 0, fetchImpl)
  await getCodevalancheAgentRunEventsPage("run_fixture", 0, fetchImpl, { pageSize: 16 })
  await getCodevalancheAgentRunHistory({ fetchImpl })
  await observeCodevalancheAgentRunStream("run_fixture", {
    afterSeq: 0, onEvent: () => {},
    fetchImpl: async (path, init) => {
      await fetchImpl(path, init)
      return new Response(null, { status: 409 })
    },
  })
  const events = agentMessageRoutes["runs.events"]
  assert.deepEqual(calls, [
    { path: events.path("run_fixture"), method: events.method },
    { path: events.path("run_fixture") + "?afterSeq=0", method: events.method },
    { path: events.path("run_fixture") + "?afterSeq=0&pageVersion=1&pageSize=16", method: events.method },
    agentMessageRoutes["runs.list"],
    { path: agentMessageRoutes["runs.observe"].path("run_fixture") + "?afterSeq=0", method: agentMessageRoutes["runs.observe"].method },
  ])
})
