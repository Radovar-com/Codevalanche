import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import {
  requestCodevalancheAgentTool as requestTool, runCodevalancheAgentNextActions as execute,
  finishCodevalancheAgentRun as finish, requestCodevalancheAgentRunRecovery as recover,
} from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import { requestAgentChatInterruptedRunChoice as choose } from "../../app/studio/_components/containers/agentChatInterruptedRunChoice.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const tool = { runId: "r", capabilityId: "test.tool", providerId: "test", toolInput: { data: "x" } }
const answer = (value = {}) => ({ ok: true, json: async () => ({ requestId: "id", ok: true, runId: "r", ...value }) })

test("all run commands enforce the native id limits before transport and keep explicit error answers", async () => {
  const never = async () => assert.fail("invalid command sent")
  for (const id of ["", "\ud800", "run\nid", "😀".repeat(513)]) {
    assert.equal((await requestTool({ ...tool, runId: id }, never)).error, "run_id_invalid")
    assert.equal((await execute(id, never)).error, "run_id_invalid")
    assert.equal((await finish({ runId: id }, never)).error, "run_id_invalid")
    assert.equal((await recover({ runId: id, decision: "continue" }, never)).error, "run_id_invalid")
  }
  const id = "😀".repeat(512)
  const refusal = await execute(id, async (path, init) => {
    assert.equal(path, agentMessageRoutes["runs.execute"].path(id))
    assert.equal(init.body, "{}")
    return answer({ runId: id, ok: false, error: "run_not_found" })
  })
  assert.equal(refusal.error, "run_not_found")
})

test("generic Studio tools and the native pair keep distinct input rules without relaxing the shared id maximum", async () => {
  for (const fields of [{ toolCallId: "😀".repeat(513) }, { providerId: null }, { capabilityId: true }, { deadlineAt: 123 }]) {
    const result = await requestTool({ ...tool, ...fields }, async () => assert.fail("invalid tool input sent"))
    assert.equal(result.error, "native_harness_binding_required")
  }
  for (const input of [tool, { ...tool, capabilityId: "external_agent.run", providerId: "external-agent" }]) {
    const toolCallId = "😀".repeat(512)
    const result = await requestTool({ ...input, toolCallId, deadlineAt: null }, async (path, init) => {
      assert.equal(path, agentMessageRoutes["runs.input"].path("r"))
      assert.equal(init.method, "POST")
      const { id, ...body } = JSON.parse(init.body)
      assert.ok(id)
      assert.deepEqual(body, { capabilityId: input.capabilityId, providerId: input.providerId, toolCallId, toolInput: input.toolInput, deadlineAt: null })
      return answer()
    })
    assert.equal(result.ok, true)
  }
})

test("finish preserves the default and exact Unicode reason while rejecting too many scalars", async () => {
  for (const reason of [undefined, "", "😀".repeat(4096)]) {
    assert.equal((await finish({ runId: "r", reason }, async (path, init) => {
      assert.equal(path, agentMessageRoutes["runs.execute"].path("r"))
      const body = JSON.parse(init.body)
      assert.equal(body.action, "finish_run")
      assert.equal(body.reason, reason || "completed")
      return answer()
    })).ok, true)
  }
  const failed = await finish({ runId: "r", reason: "😀".repeat(4097) }, async () => assert.fail("oversized reason sent"))
  assert.equal(failed.error, "Invalid request body")
})

test("recovery accepts only known choices and preserves the engine fallback for unsupported display text", async () => {
  const { choicePolicy } = await import("../../lib/agent/codevalancheRunCommands.generated.ts")
  assert.equal(choicePolicy.deadlines.engineStart.value, 30000)
  assert.equal(choicePolicy.deadlines.clientAttempt.value, 45000)
  assert.equal((await recover({ runId: "r", decision: "future" }, async () => assert.fail("unknown choice sent"))).error, "invalid_recovery_decision")
  for (const [decision, displayPrompt, keep] of [["continue", "😀".repeat(100), true], ["verify", "😀".repeat(101), false],
    ["repeat", " line\nbreak ", false], ["stop", "  words  ", true]]) {
    const signal = new AbortController().signal
    const result = await recover({ runId: "r", decision, displayPrompt, signal }, async (url, init) => {
      assert.equal(url, agentMessageRoutes["runs.recover"].path("r"))
      assert.equal(init.signal, signal)
      const body = JSON.parse(init.body)
      assert.equal(body.decision, decision)
      assert.equal(body.displayPrompt, keep ? displayPrompt : undefined)
      return answer()
    })
    assert.equal(result.ok, true)
  }
})

test("no command accepts another run, and recovery cannot follow itself or a failed handoff", async () => {
  const other = async () => answer({ runId: "other" })
  const results = [await requestTool(tool, other), await execute("r", other), await finish({ runId: "r" }, other),
    await recover({ runId: "r", decision: "stop" }, other)]
  for (const bad of [{ nextRunId: "r" }, { nextRunId: "bad\nid" }, { nextRunId: " x" }, { ok: false, nextRunId: "x" }]) {
    results.push(await recover({ runId: "r", decision: "verify" }, async () => answer(bad)))
  }
  for (const result of results) assert.deepEqual(result, { requestId: "unknown", ok: false, error: "invalid_agent_protocol_response" })
  const choice = { runId: "r", decision: "continue" }
  assert.deepEqual(await choose({ ...choice, fetchImpl: async () => answer({ nextRunId: "x" }) }), { kind: "handed_off", nextRunId: "x" })
  const calls = []
  const pending = await choose({ ...choice, fetchImpl: async (url, init) => {
    calls.push(init.method)
    return init.method === "POST" ? answer({ ok: false, error: "recovery_outcome_unknown" }) : answer({ ok: false, error: "run_not_found" })
  } })
  assert.equal(pending.kind, "outcome_unknown")
  assert.deepEqual(calls, ["POST", "GET"])
})

test("execute projects five direct replies and binds the finished writer to the current state", async () => {
  const { runCommands, renderRunCommands } = await import("../../scripts/contracts/render-run-commands.mjs")
  const ops = runCommands(read)
  const run = ops["runs.execute"]
  assert.deepEqual(run, JSON.parse(read("contracts/agent-replies/runs.execute.json")))
  assert.deepEqual(run.response, { $type: "CodevalancheAgentApiResponse" })
  const { direct } = run.policy.response
  const branches = [
    ["finished", 200, ["requestId", "ok", "runId", "state"]],
    ["refused", 200, ["requestId", "ok", "runId", "error"]],
    ["missing", 404, ["ok", "runId", "error"]],
    ["retired", 409, ["ok", "runId", "code", "error"]],
    ["thrown", 500, ["ok", "error"]],
  ]
  assert.deepEqual(Object.keys(direct).sort(), branches.map(([name]) => name).sort())
  for (const [name, expectedStatus, keys] of branches) {
    const { status, body } = direct[name]
    assert.equal(status, expectedStatus, name)
    assert.equal(body.type, "object", name)
    assert.equal(body.additionalProperties, false, name)
    assert.deepEqual(body.required, keys, name)
    assert.deepEqual(Object.keys(body.properties), keys, name)
    assert.deepEqual(body.properties.ok, { const: name === "finished" }, name)
    const changed = structuredClone(run)
    changed.policy.response.direct[name].body.properties.ok.const = name !== "finished"
    assert.throws(() => renderRunCommands({ ...ops, "runs.execute": changed }),
      /Unsupported run command declaration/u, name)
  }
  assert.deepEqual(direct.finished.body.properties.state, {
    type: "object", required: ["status"],
    properties: { runId: { type: "string" }, status: { type: "string", minLength: 1 } },
  })
  assert.deepEqual(direct.missing.body.properties.error, { const: "run_not_found" })
  assert.deepEqual(direct.retired.body.properties.code, { const: "codevalanche_internal_loop_run_retired" })
  const file = "desktop/native/rust/codevalanche-agent-runtime/src/http/runs/execution.rs"
  const changed = read(file).replace("run_contract::finished(&context.request_id, id, &state)",
    "run_contract::finished(&context.request_id, id, &other)")
  assert.notEqual(changed, read(file))
  assert.throws(() => runCommands(path => path === file ? changed : read(path)), /Unsupported native command answer/u)
})

test("all three run command projections detect changes in their declarations", async t => {
  const { runCommands, renderRunCommands } = await import("../../scripts/contracts/render-run-commands.mjs")
  const { planMutations, mutateDeclaration } = await import("../../scripts/contracts/agent-action-mutation-plan.mjs")
  const ops = runCommands(read)
  const client = read("lib/agent/codevalancheRunCommands.generated.ts")
  const wire = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations
  for (const operation of Object.keys(ops)) {
    const projection = op => {
      const { policy, ...publicWire } = op
      return { client: renderRunCommands({ ...ops, [operation]: op }), wire: publicWire }
    }
    const expected = { client, wire: wire[operation] }
    assert.deepEqual(projection(ops[operation]), expected)
    const cases = planMutations(operation, ops[operation])
    const refused = []
    for (const item of cases) {
      let candidate
      const changed = mutateDeclaration(ops[operation], item)
      try { candidate = projection(changed) } catch (error) {
        assert.match(error.message, /^Unsupported run command declaration$/u, item.id)
        refused.push(item.id)
        continue
      }
      assert.notDeepEqual(candidate, expected, item.id)
    }
    assert.deepEqual(projection(runCommands(read)[operation]), expected)
    t.diagnostic(JSON.stringify({ operation, total: cases.length, refused, changed: cases.filter(c => !refused.includes(c.id)).map(c => c.id) }))
  }
})
