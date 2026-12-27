import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { closeCodevalancheStudioProjectWorkspace as close, createCodevalancheStudioProjectTabClose } from "../../app/studio/_components/codevalancheStudioProjectTabClose.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS } from "../../lib/client-runtime/codevalancheRouteRequest.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const id = "workspaces.close"

test("workspace close refuses contradictory acknowledgements and preserves transport failure", async t => {
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, error: "failed" }))
  await assert.rejects(() => close("project"))
  for (const payload of [null, [], {}, { ok: false }, { ok: "true" }, { ok: true, error: null }]) {
    mock.mock.mockImplementation(async () => Response.json(payload))
    await assert.rejects(() => close("project"))
  }
  mock.mock.mockImplementation(async () => Response.json({ ok: true }, { status: 503 }))
  await assert.rejects(() => close("project"))
  mock.mock.mockImplementation(async () => { throw Error("offline") })
  await assert.rejects(() => close("project"), /offline/u)
  assert.equal(mock.mock.callCount(), 9)
})

test("workspace close validates raw IDs without changing the workspace name", async t => {
  const calls = []
  t.mock.method(globalThis, "fetch", async (path, init) => {
    calls.push({ path, method: init.method, body: JSON.parse(init.body) })
    return Response.json({ ok: true })
  })
  const corpus = JSON.parse(read("tests/contracts/workspace-close-ids.json"))
  for (const [workspaceId, allowed] of [...corpus, [String.fromCharCode(0xd800), false], [null, false]]) {
    if (allowed) {
      await close(workspaceId)
      assert.deepEqual(calls.shift(), { ...agentMessageRoutes[id], body: { workspaceId } })
    } else {
      await assert.rejects(() => close(workspaceId))
    }
    assert.equal(calls.length, 0)
  }
})

test("workspace close projection catches wire and policy mutations", async t => {
  const { workspaceCloseOperation, renderWorkspaceCloseClient } = await import("../../scripts/contracts/read-run-operation.mjs")
  const { planMutations, mutateDeclaration } = await import("../../scripts/contracts/agent-action-mutation-plan.mjs")
  const { workspaceClosePolicy, requestWorkspaceClose } = await import("../../lib/agent/codevalancheWorkspaceClose.ts")
  assert.equal(workspaceClosePolicy.deadlines.clientAttempt.value, CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
  assert.equal(await requestWorkspaceClose("project", async (_, init) => {
    assert.equal(init.timeoutMs, CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
    return Response.json({ ok: true })
  }), true)
  const project = op => {
    const { policy, ...wire } = op
    return { client: renderWorkspaceCloseClient(op), wire }
  }
  const fromNative = () => {
    const source = "contracts/agent-replies/workspaces.close.json"
    const text = read(source)
    const inputs = []
    const declaration = workspaceCloseOperation(file => {
      inputs.push(file)
      return text
    })
    assert.deepEqual(inputs, [source])
    assert.equal(JSON.stringify(declaration), JSON.stringify(JSON.parse(text)))
    return declaration
  }
  const op = fromNative()
  const expected = { client: read("lib/agent/codevalancheWorkspaceClose.ts"),
    wire: JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations[id] }
  assert.deepEqual(project(op), expected)
  const cases = planMutations(id, op)
  const refused = []
  for (const item of cases) {
    let candidate
    try { candidate = project(mutateDeclaration(op, item)) }
    catch (error) {
      assert.match(error.message, /^Unsupported workspace close declaration$/u, item.id)
      refused.push(item.id)
      continue
    }
    assert.notDeepEqual(candidate, expected, item.id)
  }
  assert.deepEqual(project(fromNative()), expected)
  t.diagnostic(JSON.stringify({ operation: id, total: cases.length, refused, changed: cases.filter(c => !refused.includes(c.id)).map(c => c.id) }))
})

function tabClose() {
  let state = { home: null, tabs: ["keep", "first"].map(workspaceId => ({ workspaceId, name: workspaceId, conversationId: null })), closed: [] }
  const failures = [], selected = []
  const owner = createCodevalancheStudioProjectTabClose({
    readState: () => state, updateState: update => { state = update(state) },
    readActiveTab: () => "first", readScope: () => "test", isMounted: () => true,
    select: id => selected.push(id), onFailure: () => failures.push("failed"), retryDelayMs: 0,
  })
  return { close: () => owner.closeTab("first"), state: () => state, failures, selected }
}

test("workspace tab closes once but reports unconfirmed cleanup after both attempts", async t => {
  let reply
  const calls = []
  t.mock.method(globalThis, "fetch", async (path, init) => {
    calls.push({ path, method: init.method, body: JSON.parse(init.body) })
    return reply()
  })
  const expected = { ...agentMessageRoutes[id], body: { workspaceId: "first" } }
  for (const [label, make, count] of [
    ["ack", () => Response.json({ ok: true }), 1],
    ["legacy metadata", () => Response.json({ ok: true, extra: { note: 'x:"y"' } }), 1],
    ["pending", () => Response.json({ ok: true }, { status: 202 }), 2],
    ["different target", () => Response.json({ ok: true, workspaceId: "keep" }), 2],
    ["conflict", () => Response.json({ ok: true, code: "failed" }), 2],
    ["ambiguous", () => new Response('{"ok":false,"\\u006fk":true}'), 2],
    ["refusal", () => Response.json({ ok: false, error: "failed" }, { status: 409 }), 2],
    ["malformed", () => new Response("{"), 2],
  ]) {
    reply = make
    const screen = tabClose()
    assert.equal(await screen.close(), true, label)
    assert.deepEqual(screen.selected, ["keep"], label)
    assert.deepEqual(screen.state().tabs.map(item => item.workspaceId), ["keep"], label)
    assert.deepEqual(screen.state().closed.map(item => item.workspaceId), ["first"], label)
    assert.deepEqual(screen.failures, count === 1 ? [] : ["failed"], label)
    assert.deepEqual(calls.splice(0), Array(count).fill(expected), label)
  }
})

test("workspace tab retries the same target once after its native client deadline", async t => {
  const { workspaceClosePolicy } = await import("../../lib/agent/codevalancheWorkspaceClose.ts")
  const limit = workspaceClosePolicy.deadlines.clientAttempt.value
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const calls = []
  t.mock.method(globalThis, "fetch", async (path, init) => {
    calls.push({ path, method: init.method, body: JSON.parse(init.body), signal: init.signal })
    if (calls.length > 1) return Response.json({ ok: true })
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }))
  })
  const screen = tabClose()
  const pending = screen.close()
  assert.equal(screen.close(), pending)
  t.mock.timers.tick(limit - 1)
  assert.equal(calls[0].signal.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(calls[0].signal.aborted, true)
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(1)
  assert.equal(await pending, true)
  assert.deepEqual(calls.map(({ signal, ...request }) => request),
    Array(2).fill({ ...agentMessageRoutes[id], body: { workspaceId: "first" } }))
  assert.deepEqual(screen.failures, [])
  assert.deepEqual(screen.selected, ["keep"])
})
