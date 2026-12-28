import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const load = () => import("../../scripts/contracts/render-run-direct.mjs")
const shell = "desktop/src-tauri/src/commands/authorities/backend_lifecycle_control.rs"

test("the native request schema and URL agree with the retained generic POST binding", async () => {
  const { directOperations } = await load()
  const op = directOperations(read)["runs.request"]
  const schemas = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/input_schemas.json"))
  assert.deepEqual(op.request, schemas[op.nativeSchema])
  const route = agentMessageRoutes["runs.request"]
  assert.equal(route.method, op.method)
  assert.equal(route.path("r x"), op.path.replace("{runId}", "r%20x"))
  assert.deepEqual(op.policy.errors.slice(1), ["missing_request_id", "missing_timestamp", "missing_action"])
  assert.equal(op.policy.stateAction, "get_state")
  assert.equal(op.policy.limits.id.value, 512)
  assert.equal(op.policy.limits.timestamp.value, 128)
})

test("tick keeps the existing private caller, one wake field and its real budget", async () => {
  const { directOperations } = await load()
  const op = directOperations(read)["promptQueue.tick"]
  const route = agentMessageRoutes["promptQueue.tick"]
  assert.equal(route.method, op.method)
  assert.equal(route.path, op.path)
  assert.equal(op.policy.deadlines.clientAttempt.value, 2000)
  assert.equal(op.policy.deadlines.engine.value, null)
  assert.equal(op.policy.limits.request.value, 1)
  assert.deepEqual(op.policy.request, { field: "wakeId", format: "uuid" })
  const changed = directOperations(file => file === shell ?
    read(file).replace("PROMPT_QUEUE_WAKE_BUDGET: std::time::Duration = std::time::Duration::from_secs(2)",
      "PROMPT_QUEUE_WAKE_BUDGET: std::time::Duration = std::time::Duration::from_secs(3)") : read(file))
  assert.equal(changed["promptQueue.tick"].policy.deadlines.clientAttempt.value, 3000)
})

test("native queue caller drift is caught even when the route table was not edited", async () => {
  const { directOperations } = await load()
  for (const [before, after] of [
    ['"/api/codevalanche-desktop/prompt-queue/tick"', '"/changed"'],
    ['"wakeId":wake_id', '"wrong":wake_id'],
    ["Some(PROMPT_QUEUE_WAKE_BUDGET)", "None"],
  ]) {
    assert.throws(() => directOperations(file => file === shell ? read(file).replace(before, after) : read(file)),
      /Native queue caller disagrees/u)
  }
})

test("direct operation projections detect changes in their declarations", async t => {
  const { directOperations, renderNativeOperations } = await import("../../scripts/contracts/render-run-direct.mjs")
  const { planMutations, mutateDeclaration } = await import("../../scripts/contracts/agent-action-mutation-plan.mjs")
  const ops = directOperations(read)
  const client = read("lib/generated/contracts/agent-message/native-operations.json")
  const wire = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations
  for (const operation of Object.keys(ops)) {
    const projection = op => {
      const { policy, ...publicWire } = op
      return { client: renderNativeOperations({ ...ops, [operation]: op }), wire: publicWire }
    }
    const expected = { client, wire: wire[operation] }
    assert.deepEqual(projection(ops[operation]), expected)
    const cases = planMutations(operation, ops[operation])
    const refused = []
    for (const item of cases) {
      let candidate
      const changed = mutateDeclaration(ops[operation], item)
      try { candidate = projection(changed) } catch (error) {
        assert.match(error.message, /^Unsupported direct operation declaration$/u, item.id)
        refused.push(item.id)
        continue
      }
      assert.notDeepEqual(candidate, expected, item.id)
    }
    assert.deepEqual(projection(directOperations(read)[operation]), expected)
    t.diagnostic(JSON.stringify({ operation, total: cases.length, refused, changed: cases.filter(c => !refused.includes(c.id)).map(c => c.id) }))
  }
})

test("direct response projections follow both native producers without inventing a renderer", async () => {
  const { directOperations } = await load()
  const prefix = "desktop/native/rust/codevalanche-agent-runtime/src/"
  const ops = directOperations(read)
  assert.equal(ops["runs.request"].policy.response.stateAction, "runs.read")
  assert.deepEqual(ops["promptQueue.tick"].policy.response.counters,
    ["inspected", "dispatched", "idle", "refused", "unknown", "executing"])
  for (const [file, from, to] of [
    ["http/runs/service.rs", 'self.runtime.api_action(&context, id, &body["payload"])', 'self.runtime.api_action(&context, id, &body)'],
    ["http/runs/service.rs", 'body["payload"]["action"] == request_contract::GET_STATE', 'body["payload"]["action"] == "other"'],
    ["http/runs/service.rs", 'values.push(("state", state.json_stringify()))', 'values.push(("result", state.json_stringify()))'],
  ]) {
    const source = read(prefix + file)
    assert.ok(source.includes(from), from)
    assert.throws(() => directOperations(name => name === prefix + file ? source.replace(from, to) : read(name)),
      /direct response/, from)
  }
  for (const change of [
    ack => { ack.status = 202 },
    ack => { ack.fields[1] = "id" },
    ack => { ack.counters[2] = "late" },
    ack => { ack.counters[2] = ack.counters[3] },
  ]) {
    const file = "contracts/agent-replies/promptQueue.tick.json"
    const op = JSON.parse(read(file))
    change(op.policy.response)
    const project = () => directOperations(name => name === file ? JSON.stringify(op) : read(name))
    if (op.policy.response.status !== 200 || op.policy.response.fields[1] !== "wakeId") {
      assert.throws(project, /direct response/)
    } else {
      const { renderNativeOperations } = await load()
      assert.notEqual(renderNativeOperations(project()), renderNativeOperations(ops))
    }
  }
})
