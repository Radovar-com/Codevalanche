import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { z } from "zod"
import * as actual from "../../lib/generated/contracts/agent-actions/index.ts"
import { agentMessageRoutes, agentMessageRunStatuses, agentMessageRunEventLabels } from "../../lib/generated/contracts/agent-message/index.ts"
import { createCodevalancheHeldAsks } from "../../lib/client-runtime/codevalancheHeldAsks.ts"
import { editProjection } from "../../scripts/contracts/agent-action-mutations.mjs"
import { mutateDeclaration, planMutations } from "../../scripts/contracts/agent-action-mutation-plan.mjs"
import { renderAgentActions } from "../../scripts/contracts/render-agent-actions.mjs"

const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8").replaceAll("\r\n", "\n")
const contract = JSON.parse(read("contracts/agent-actions.json"))
const saved = read("lib/generated/contracts/agent-actions/index.ts")
const run = "fixture"
const invalid = { ok: false, error: "invalid_agent_protocol_response", requestId: "unknown" }
const examples = {
  "runs.approve": {
    name: "approveRun", error: "Invalid approval request",
    input: { approvalId: "a", scope: "fs.write", grant: "auto", batched: false, resumePrompt: "p",
      expectedRequestEventRef: "event", expectedRequestRevision: 1, reason: "fixture" },
    output: { ok: false, code: "native_approval_not_delivered", error: "refused", decided: true, delivered: false },
    bad: { decided: false },
    request: "properties/expectedRequestRevision/minimum",
    response: "oneOf/4/properties/decided/const",
  },
  "runs.question": {
    name: "answerQuestion", error: "Invalid question request",
    input: { id: "q", requestId: "request", answers: { choice: { selectedOptionIds: ["a"], freeText: "b" } },
      resumePrompt: "p", expectedRequestEventRef: "event", expectedRequestRevision: 1 },
    output: { ok: false, error: "refused", details: { field: "item", rule: "invalid" } },
    bad: { details: { field: true, rule: "invalid" } },
    request: "properties/id/anyOf/0/maxLength",
    response: "properties/details/anyOf/0/properties/field/type",
  },
  "runs.cancel": {
    name: "cancelRun", error: "Invalid cancel request",
    input: { id: "c", pressedAt: "2026-01-01T00:00:00.000Z", timestamp: "2026-01-01T00:00:00.000Z",
      viewEpoch: "epoch", viewSeq: 1, reason: "fixture", autoCancelIfSafe: false },
    output: { ok: true, stoppedRunId: run, answerKept: true, queuePause: { attempted: true, paused: true, error: null } },
    bad: { answerKept: false },
    request: "properties/viewSeq/minimum",
    response: "properties/answerKept/const",
  },
}
const reply = (body, ok = true) => ({ ok, json: async () => structuredClone(body) })
const endpoint = (id, target) => "/api/codevalanche-desktop/agent/runs/" + encodeURIComponent(target) + "/" + id.slice(5)

function evaluate(source, bindings) {
  const built = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    reportDiagnostics: true,
  })
  assert.deepEqual(built.diagnostics, [])
  const exports = {}
  runInNewContext(built.outputText, { exports, TypeError, RegExp, JSON, ...bindings })
  return exports
}

function client(source) {
  return evaluate(source, { require(path) {
    if (path === "zod") return { z }
    if (path === "../agent-message/index.ts") return { agentMessageRoutes, agentMessageRunStatuses, agentMessageRunEventLabels }
    assert.fail("Unexpected client import " + path)
  } })
}

function itemAt(id, suffix) {
  const items = planMutations(id, contract.operations[id]).filter(item => item.parts.join("/") === "policy/" + suffix)
  assert.equal(items.length, 1, id + "/" + suffix)
  return items[0]
}

function prepare(api, id, target, input, error) {
  const make = () => api[examples[id].name].prepare(target, input)
  if (error) return assert.throws(make, { name: "TypeError", message: error })
  const { path, method, body } = make()
  assert.equal(path, endpoint(id, target))
  assert.equal(method, "POST")
  assert.deepEqual(JSON.parse(body), input)
}

for (const [id, sample] of Object.entries(examples)) {
  test(id + " preserves the wire fields and refuses each wrong input type before sending", async () => {
    const send = actual[sample.name]
    const inputs = [sample.input]
    if (id === "runs.question") inputs.push({ id: null, requestId: "request",
      elicitation: { action: "accept", content: { field: "text" } } })
    for (const input of inputs) {
      let calls = 0
      const pending = send(run, input, async (path, init) => {
        calls++
        assert.equal(path, endpoint(id, run))
        assert.deepEqual(init, { method: "POST", body: JSON.stringify(input) })
        return reply(sample.output)
      })
      assert.equal(calls, 1)
      assert.deepEqual(await pending, sample.output)
      for (const field of Object.keys(input)) {
        const broken = { ...input, [field]: [] }
        await assert.rejects(send(run, broken, async () => { calls++; return reply(sample.output) }),
          { name: "TypeError", message: sample.error }, field)
        assert.equal(calls, 1, field)
      }
    }
    assert.deepEqual(await send.read(run, reply({ ...sample.output, ...sample.bad })), invalid)
  })

  for (const side of ["request", "response"]) {
    test(id + " changes the " + side + " decision only after regenerating the validator", async () => {
      const item = itemAt(id, "schemas/" + side + "/" + sample[side])
      const changed = structuredClone(contract)
      changed.operations[id] = mutateDeclaration(contract.operations[id], item)
      const render = () => {
        const text = renderAgentActions(contract)
        assert.equal(text, saved)
        return client(text)
      }
      async function check(api, mutated) {
        if (side === "request") {
          const question = id === "runs.question"
          const witness = question ? { ...sample.input, id: "x".repeat(513) } : sample.input
          const sibling = question ? sample.input : { ...sample.input,
            [id === "runs.approve" ? "expectedRequestRevision" : "viewSeq"]: 2 }
          prepare(api, id, run, sibling)
          prepare(api, id, run, witness, mutated === question ? undefined : sample.error)
        } else {
          const decode = async body => structuredClone(await api[sample.name].read(run, reply(body)))
          const opposite = { ...sample.output, ...sample.bad }
          assert.deepEqual(await decode(sample.output), mutated ? invalid : sample.output)
          assert.deepEqual(await decode(opposite), mutated ? opposite : invalid)
        }
      }
      await check(render(), false)
      await check(client(renderAgentActions(changed)), true)
      await check(render(), false)
    })
  }
}

// Alter the same token as the data checker, without recompiling the schemas.
// Only an observable decision of the corresponding reader counts here.
function edit(source, item) {
  const tree = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true)
  assert.deepEqual(tree.parseDiagnostics, [])
  const found = tree.statements.filter(ts.isVariableStatement)
    .flatMap(row => [...row.declarationList.declarations])
    .filter(decl => decl.name.getText(tree) === "operationContracts")
  assert.equal(found.length, 1)
  const node = found[0].initializer.expression
  assert.ok(ts.isObjectLiteralExpression(node))
  assert.deepEqual(JSON.parse(node.getText(tree)), contract.operations)
  const changed = editProjection(ts, source, { tree, node }, item)
  assert.notEqual(changed, source)
  return changed
}

async function observe(api, item, changed) {
  const { operation: id, before, after, parts } = item
  const original = !changed
  const sample = examples[id]
  if (parts[1] === "errors") {
    assert.equal(api.isActionError(id, before), original, item.id)
    assert.equal(api.isActionError(id, "unlisted"), false)
    // The cancel prefix also recognizes longer strings independently of the exact code.
    assert.equal(api.isActionError(id, after), before === "run_terminal:" || changed, item.id)
  } else if (parts[2] === "runId") {
    const boundary = "😀".repeat(before)
    prepare(api, id, boundary, sample.input)
    prepare(api, id, boundary + "x", sample.input, changed ? undefined : "Invalid run id")
    prepare(api, id, boundary + "xx", sample.input, "Invalid run id")
  } else if (parts[2] === "approvalScopes") {
    assert.equal(api.isApprovalScope(before), original, item.id)
    assert.equal(api.isApprovalScope(after), changed, item.id)
    prepare(api, id, run, { ...sample.input, scope: before }, changed ? "Invalid approval" : undefined)
  } else {
    const prefix = parts[2] === "terminalErrorPrefix"
    const error = before + (prefix ? "fixture" : "")
    if (prefix) assert.equal(api.isActionError(id, error), original, item.id)
    if (id === "runs.cancel") {
      const body = { ok: false, error }
      const read = async ok => structuredClone(await api.cancelRun.read(run, reply(body, ok)))
      assert.deepEqual(await read(true), body)
      assert.deepEqual(await read(false), changed ? body : invalid)
    } else assert.ok(prefix)
  }
}

for (const [id, count] of [["runs.approve", 25], ["runs.question", 21], ["runs.cancel", 19]]) {
  test(id + " consumes each error, scope, terminal prefix, run bound and Stop target independently", async () => {
    const { errors, values } = contract.operations[id].policy
    const paths = [...errors.map((_, i) => "errors/" + i), "limits/runId/value", "values/terminalErrorPrefix/0"]
    if (id === "runs.approve") paths.push(...values.approvalScopes.map((_, i) => "values/approvalScopes/" + i))
    if (id === "runs.cancel") paths.push("values/targetStartedAfterPress/0")
    assert.equal(new Set(paths).size, count)
    for (const path of paths) {
      const item = itemAt(id, path)
      await observe(actual, item, false)
      await observe(client(edit(saved, item)), item, true)
      await observe(client(saved), item, false)
    }
  })
}

// Exercise a consumer-only regression: the exported contract stays identical,
// and even the original boundary tests still pass with a frozen limit.
test("a frozen run bound fails the changed decision with an intact data export", async () => {
  const readLimit = "operationContracts[id].policy.limits.runId.value"
  assert.equal(saved.split(readLimit).length, 2)
  const frozen = saved.replace(readLimit, "512")
  for (const id of Object.keys(examples)) {
    const item = itemAt(id, "limits/runId/value")
    const api = client(frozen)
    assert.deepEqual(structuredClone(api.operationContracts), contract.operations)
    await observe(api, item, false)
    const stale = client(edit(frozen, item))
    assert.equal(stale.operationContracts[id].policy.limits.runId.value, item.after)
    await assert.rejects(observe(stale, item, true), { name: "TypeError", message: "Invalid run id" })
    await observe(client(edit(saved, item)), item, true)
  }
})

// Select the actual protocol functions, leaving unrelated application imports out.
const protocolSource = read("lib/agent/codevalancheAgentProtocolClient.ts")
function protocol(api, timeouts) {
  const names = [
    "CODEVALANCHE_AGENT_COMMAND_ID_HEADER", "commandHeaders", "sendDecision", "approveCodevalancheAgentRun",
    "rejectCodevalancheAgentRunApproval", "answerCodevalancheAgentUserQuestion", "answerCodevalancheAgentElicitation",
    "cancelPolicy", "CODEVALANCHE_AGENT_RUN_CANCEL_TIMEOUT_MS", "prepareCodevalancheAgentRunCancel",
    "requestCodevalancheAgentRunCancel", "isAgentActionTimeout",
  ]
  const tree = ts.createSourceFile("protocol.ts", protocolSource, ts.ScriptTarget.Latest, true)
  assert.deepEqual(tree.parseDiagnostics, [])
  const selected = tree.statements.filter(node => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier.text === "../generated/contracts/agent-actions/index.ts") {
      const bindings = node.importClause?.namedBindings
      assert.ok(bindings && ts.isNamedImports(bindings) && !node.importClause.isTypeOnly)
      const timeout = bindings.elements.filter(element => element.name.text === "isAgentActionTimeout")
      assert.equal(timeout.length, 1)
      assert.ok(!timeout[0].isTypeOnly && !timeout[0].propertyName)
      assert.equal(typeof api.isAgentActionTimeout, "function")
      return true
    }
    if (ts.isFunctionDeclaration(node)) return names.includes(node.name?.text)
    if (!ts.isVariableStatement(node)) return false
    const list = node.declarationList.declarations
    return list.length === 1 && names.includes(list[0].name.getText(tree))
  })
  assert.equal(selected.length, names.length)
  assert.equal(selected.filter(ts.isImportDeclaration).length, 1)
  return evaluate(selected.map(node => node.getText(tree)).join("\n"), {
    require(path) {
      assert.equal(path, "../generated/contracts/agent-actions/index.ts")
      return api
    },
    ...api, codevalancheHeldAsks: createCodevalancheHeldAsks(),
    createCodevalancheAgentProtocolRequestId: () => "fixture-request",
    AbortSignal: { timeout(ms) { timeouts.push(ms); return new AbortController().signal } },
  })
}

async function trace(api, id, headerSize, alternative = false) {
  const calls = [], timeouts = []
  const p = protocol(api, timeouts)
  const commandId = "c".repeat(headerSize)
  const stop = id === "runs.cancel"
  const receipt = { ok: true, runId: run, state: { runId: run, status: "running" } }
  const elapsed = Object.assign(new Error("Fixture timeout"), { name: "TimeoutError" })
  const post = async (path, init) => {
    calls.push({ path, ...init })
    if (stop && calls.length <= 2) throw elapsed
    return reply(receipt)
  }
  const common = { runId: run, commandId, expectedRequestEventRef: "event", expectedRequestRevision: 7 }
  let pending, expected
  if (stop) {
    pending = p.requestCodevalancheAgentRunCancel({ runId: run, requestId: commandId,
      pressedAtMs: 0, viewEpoch: "epoch", viewSeq: 9, autoCancelIfSafe: false }, post)
  } else if (id === "runs.approve") {
    const input = { ...common, scope: "fs.write", approvalId: "a", resumePrompt: "p" }
    pending = alternative ? p.rejectCodevalancheAgentRunApproval({ ...input, reason: "fixture" }, post)
      : p.approveCodevalancheAgentRun({ ...input, batched: true }, post)
    expected = { scope: "fs.write", approvalId: "a", resumePrompt: "p", batched: !alternative,
      grant: alternative ? "deny" : "batch", ...(alternative ? { reason: "fixture" } : {}) }
  } else {
    const input = { ...common, requestId: "request" }
    const elicitation = { action: "accept", content: { field: "value" } }
    const answers = { choice: { freeText: "fixture" } }
    pending = alternative ? p.answerCodevalancheAgentElicitation({ ...input, elicitation }, post)
      : p.answerCodevalancheAgentUserQuestion({ ...input, answers, resumePrompt: "p" }, post)
    expected = { id: "fixture-request", requestId: "request", ...(alternative ? { elicitation } : { answers, resumePrompt: "p" }) }
  }
  if (stop) assert.equal(calls.length, 1, "Stop must post in the same turn")
  let outcome
  try { outcome = structuredClone(await pending) }
  catch (error) {
    assert.ok(stop && error === elapsed)
    outcome = "timeout"
  }
  assert.deepEqual(outcome, stop && calls.length === 2 ? "timeout" : receipt)
  const first = calls[0]
  const body = JSON.parse(first.body)
  if (stop) {
    assert.deepEqual(body, { id: commandId, pressedAt: "1970-01-01T00:00:00.000Z",
      viewEpoch: "epoch", viewSeq: 9, reason: body.reason, autoCancelIfSafe: false })
    assert.deepEqual(timeouts, calls.map(() => timeouts[0]))
    assert.equal(new Set(calls.map(call => call.signal)).size, calls.length)
  } else {
    assert.equal(calls.length, 1)
    assert.deepEqual(body, { ...expected, expectedRequestEventRef: "event", expectedRequestRevision: 7 })
  }
  for (const call of calls) {
    assert.equal(call.path, endpoint(id, run))
    assert.equal(call.method, "POST")
    assert.equal(call.priority, "high")
    assert.equal(call.body, first.body)
    assert.deepEqual(call.headers, first.headers)
  }
  return { deadline: stop ? timeouts[0] : first.timeoutMs, attempts: calls.length,
    reason: stop ? body.reason : null, header: first.headers["x-codevalanche-command-id"] }
}

for (const id of Object.keys(examples)) {
  test(id + " consumes protocol metadata and retains the complete command", async () => {
    const stop = id === "runs.cancel"
    const base = { deadline: stop ? 8000 : 300000, attempts: stop ? 2 : 1, reason: stop ? "user" : null, header: "c".repeat(160) }
    const rows = [
      [id, "deadlines/clientAttempt/value", "deadline"],
      ["runs.approve", "limits/commandId/value", "header"],
    ]
    if (stop) rows.push([id, "values/defaultReason/0", "reason"], [id, "limits/timeoutRetries/value", "attempts"])
    for (const [owner, path, key] of rows) {
      const item = itemAt(owner, path)
      const length = key === "header" ? 161 : 160
      const control = key === "header" ? { ...base, header: undefined } : base
      const next = key === "header" ? "c".repeat(161) : key === "attempts" ? 3 : item.after
      assert.notEqual(control[key], next)
      for (const other of stop ? [false] : [false, true]) {
        assert.deepEqual(await trace(actual, id, length, other), control)
        assert.deepEqual(await trace(client(edit(saved, item)), id, length, other), { ...control, [key]: next }, item.id)
        assert.deepEqual(await trace(client(saved), id, length, other), control)
      }
    }
  })
}

test("ignoring a previously validated field changes the decision with the same declaration", () => {
  for (const [id, field] of [["runs.approve", "expectedRequestRevision"], ["runs.question", "id"], ["runs.cancel", "viewSeq"]]) {
    const { input, error } = examples[id]
    const anchor = 'if (id === "' + id + '") {\n    const result = requests[id].safeParse(wire)'
    assert.equal(saved.split(anchor).length, 2)
    const source = saved.replace(anchor, anchor.replace("(wire)", "({ ...wire, " + field + ": " + JSON.stringify(input[field]) + " })"))
    const broken = client(source)
    assert.deepEqual(structuredClone(broken.operationContracts), contract.operations)
    const bad = { ...input, [field]: [] }
    prepare(actual, id, run, bad, error)
    prepare(broken, id, run, input)
    prepare(broken, id, run, bad)
    prepare(client(saved), id, run, bad, error)
  }
})
