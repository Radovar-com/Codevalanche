import assert from "node:assert/strict"
import test from "node:test"
import { startCodevalancheAgentStudioExternalRun } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import { agentMessageRoutes, agentMessageSse } from "../../lib/generated/contracts/agent-message/index.ts"

const scope = { admissionKey: "a", workspaceId: "w", workspaceRoot: "E:/fixture", conversationId: "c" }
const input = { ...scope, prompt: "test", selectedModelId: "codex:gpt-5.6" }
const receipt = { ...scope, received: true, runId: "r", status: "accepted", ok: true, claimSeq: 2, terminalSeq: null }
const frame = { requestId: "req", ok: true, runId: "r", receipt, state: { runId: "r" } }
const start = agentMessageRoutes["runs.start"]
const lookup = agentMessageRoutes["admissions.receipt"]
const send = (payload, status = 200) => new Response("event: " + agentMessageSse["runs.start"].send_receipt +
  "\ndata: " + JSON.stringify(payload) + "\n\n", { status, headers: { "content-type": "text/event-stream" } })

async function submit(first, second) {
  const calls = [], adopted = []
  const result = await startCodevalancheAgentStudioExternalRun({
    ...input, onRunStarted: id => adopted.push(id),
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, body: JSON.parse(init.body), signal: init.signal })
      return calls.length === 1 ? first() : second()
    },
  })
  assert.equal(calls[0].url, start.path)
  assert.equal(calls[0].method, start.method)
  assert.equal(calls[0].body.admissionKey, scope.admissionKey)
  assert.equal(calls[0].body.send.toolInput.prompt, input.prompt)
  assert.ok(calls[0].signal instanceof AbortSignal)
  if (calls.length > 1) {
    assert.equal(calls[1].url, lookup.path)
    assert.equal(calls[1].method, lookup.method)
    assert.deepEqual(calls[1].body, scope)
    assert.ok(calls[1].signal instanceof AbortSignal)
  }
  assert.equal(result.ok, false, "no terminal frame")
  return { adopted, count: calls.length, retry: result.retryAdmittedSend, ledger: result.sendLedger?.runId }
}

for (const [label, value] of [
  ["current", frame], ["legacy", { ...frame, receipt: { ...scope, runId: "r", received: true } }],
]) test("Studio adopts the " + label + " receipt once before losing the stream", async () => {
  assert.deepEqual(await submit(() => send(value)), { adopted: ["r"], count: 1, ledger: "r", retry: undefined })
})

for (const [label, first] of [
  ["partial", () => send(frame, 206)], ["accepted only", () => send(frame, 202)],
  ["foreign", () => send({ ...frame, receipt: { ...receipt, workspaceId: "other" } })],
  ["malformed", () => new Response("{")], ["timeout", () => { throw new DOMException("deadline", "TimeoutError") }],
]) test("Studio only adopts the independently recovered run after " + label + " delivery", async () => {
  assert.deepEqual(await submit(first, () => Response.json({ ...receipt, runId: "recovered" })),
    { adopted: ["recovered"], count: 2, ledger: "recovered", retry: undefined })
})

for (const [label, second] of [
  ["partial", () => Response.json(receipt, { status: 206 })],
  ["accepted only", () => Response.json(receipt, { status: 202 })],
  ["refused", () => Response.json(receipt, { status: 503 })],
  ["pending", () => Response.json({ ...receipt, status: "pending" })],
  ["foreign", () => Response.json({ ...receipt, conversationId: "other" })],
  ["malformed", () => new Response("{")],
  ["timeout", () => { throw new DOMException("deadline", "TimeoutError") }],
]) test("Studio cannot transfer a run from a " + label + " lookup", async () => {
  assert.deepEqual(await submit(() => { throw new TypeError("disconnected") }, second),
    { adopted: [], count: 2, ledger: undefined, retry: undefined })
})

test("An unclaimed admission stays eligible for a retry without binding a worker", async () => {
  const result = await submit(() => { throw new TypeError("disconnected") }, () => Response.json({ ...receipt, claimSeq: null }))
  assert.deepEqual(result, { adopted: [], count: 2, ledger: undefined, retry: { runId: "r" } })
})

// Keep the real admission callback, the second binding on return, and the
// current assistant entry. Only transport and state ports are synthetic.
test("chat binds the submitted and visible rows once on direct or recovered admission", async () => {
  const { readFileSync } = await import("node:fs")
  const { stripTypeScriptTypes } = await import("node:module")
  const source = file => readFileSync(new URL("../../app/studio/_components/containers/" + file + ".ts", import.meta.url), "utf8").replaceAll("\r", "")
  const lifecycle = source("agentChatDesktopProtocolRunLifecycle")
  function part(text, begin, end) {
    const at = text.indexOf(begin), stop = text.indexOf(end, at + begin.length)
    assert.ok(at >= 0 && at === text.lastIndexOf(begin) && stop > at, begin)
    return text.slice(at, stop)
  }
  const callback = part(lifecycle, "const recordStartedServerRun = async", "\n  input.dispatchChatActionForConversation(")
  const port = part(lifecycle, "onRunStarted: recordStartedServerRun,", "onProjection:")
  const after = part(lifecycle, "if (result.runId) {", "let projection = result.projection")
  const bind = part(source("agentChatRunLifecycleEntries"), "function bindAgentChatLifecycleAssistantRun(", "export function buildAgentChatLifecycleEntryIds")
  const logic = stripTypeScriptTypes(bind + "\nfunction connect() {\nlet startedServerRunId = null\n" +
    "const lifecycleFence = {}, controller = new AbortController()\n" + callback +
    "\nreturn { " + port + " async finish(result) { " + after + " } }\n}")
  const wire = Function("input", "runContext", "draft", "initialEntries", "abortAgentChatLifecycleIfModelAuthorityStale",
    logic + "\nreturn connect()")
  const lost = () => { throw new DOMException("deadline", "TimeoutError") }
  const found = () => Response.json({ ...receipt, runId: "found" })
  const foreign = () => Response.json({ ...receipt, conversationId: "elsewhere" })
  for (const [first, second, expected, retired = false] of [
    [() => send(frame), null, "r"], [lost, found, "found"],
    [() => send(frame, 206), foreign, null], [() => send(frame, 202), lost, null],
    [() => send({ ...frame, receipt: { ...receipt, admissionKey: "wrong" } }), foreign, null],
    [lost, () => Response.json(receipt, { status: 206 }), null],
    [lost, () => Response.json(receipt, { status: 202 }), null],
    [lost, () => new Response("{"), null], [lost, lost, null], [lost, found, null, true],
  ]) {
    const requests = [], writes = []
    const key = "w:c"
    const rows = [{ id: "ask", role: "user", body: input.prompt }, { id: "reply", role: "assistant", body: "" }]
    const current = [{ ...rows[1], body: "already shown" }, { id: "previous", role: "assistant", body: "keep" }]
    const view = wire({
      workspaceRoot: scope.workspaceRoot,
      clearSubmittedComposerDraft: (draft, context, reason) => writes.push([reason, draft.id, context.conversationKey]),
      getConversationChatState: () => ({ localEntries: current }),
      dispatchChatActionForConversation: (target, action) => writes.push([target, action.type, action.entries]),
      activeStudioRunRegistry: { setServerRunId: (target, id) => writes.push(["registry", target, id]) },
      onServerRunStarted: ({ runId }) => writes.push(["started", runId]),
      writeDesktopAgentRunId: (...args) => writes.push(["saved", ...args]),
      ensureConversationRoute: () => writes.push(["route"]),
    }, { ...scope, conversationKey: key }, { id: scope.admissionKey }, rows, () => retired)
    const result = await startCodevalancheAgentStudioExternalRun({
      ...input, onRunStarted: view.onRunStarted,
      fetchImpl: async (url, init) => {
        requests.push([url, init.method])
        return requests.length === 1 ? first() : second()
      },
    })
    await view.finish(result)
    assert.deepEqual(requests, [[start.path, start.method], ...(second ? [[lookup.path, lookup.method]] : [])])
    assert.deepEqual(writes, expected ? [
      ["admitted", scope.admissionKey, key],
      [key, "chat/addLocalEntries", [{ ...rows[0], runId: expected }]],
      [key, "chat/addLocalEntries", [{ ...current[0], runId: expected }]],
      ["registry", key, expected], ["started", expected],
      ["saved", scope.workspaceId, scope.conversationId, scope.workspaceRoot, expected], ["route"],
    ] : [])
  }
})
