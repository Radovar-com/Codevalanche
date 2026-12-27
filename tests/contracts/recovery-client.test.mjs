import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import * as recovery from "../../lib/agent/codevalancheRunRecoveryRead.ts"

const route = agentMessageRoutes["runs.recoveryState"]

test("only explicit success gives the timeline its recovery choices", () => {
  const read = recovery.readRecoveryStateAnswer
  for (const bad of [{ ok: "false" }, { ok: 1 }, { ok: true, outcomeUnknown: "false" },
    { ok: true, choices: "stop" }, { ok: true, error: "unknown" }, null, {}, []]) {
    assert.equal(read(bad), null)
  }
  assert.deepEqual(read({ ok: true }), { ok: true })
  assert.deepEqual(read({ ok: true, choices: ["verify", "future", null, "stop"], extra: true }),
    { ok: true, choices: ["verify", "stop"] })
  assert.deepEqual(read({ ok: true, choices: ["future"] }), { ok: true, choices: [] })
})

test("recovery read rejects malformed or long ids before transport, counts full Unicode points and uses its declared deadline", async () => {
  const { getRecoveryState: request, recoveryPolicy: policy } = recovery
  const max = policy.limits.runId.value
  const calls = []
  const send = async (path, init) => {
    calls.push({ path, init })
    return Response.json({ ok: true, outcomeUnknown: true, choices: ["continue", "verify", "repeat", "stop"] })
  }
  for (const bad of ["", "\uD800", "\uDC00", "a\nb", "x\u007f", "😀".repeat(max) + "!"]) {
    assert.deepEqual(await request(bad, route, send), { kind: "failed", error: "run_id_invalid" })
  }
  assert.deepEqual(calls, [])
  const valid = "😀".repeat(max)
  const result = await request(valid, route, send)
  assert.deepEqual(result, { kind: "read", result: { ok: true, outcomeUnknown: true, choices: ["continue", "verify", "repeat", "stop"] } })
  assert.deepEqual(calls, [{ path: route.path(valid), init: { method: "GET", cache: "no-store", timeoutMs: policy.deadlines.clientAttempt.value } }])
})

test("an unreadable or uncertain recovery answer cannot clear an existing choice", async () => {
  const ask = response => recovery.getRecoveryState("run", route, async () => response)
  assert.equal((await ask(new Response(null, { status: 403 }))).kind, "forbidden")
  assert.equal((await ask(new Response("not JSON"))).kind, "failed")
  assert.equal((await ask(Response.json({ ok: true, choices: [] }, { status: 503 }))).kind, "failed")
  for (const error of [...recovery.recoveryPolicy.errors, "future"]) {
    assert.deepEqual(await ask(Response.json({ ok: false, error }, { status: 503 })), { kind: "failed", error })
  }
})

test("each recovery wire or policy edit changes the generated projection or is refused", async t => {
  const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
  const { recoveryOperation, renderRecoveryClient } = await import("../../scripts/contracts/render-run-recovery.mjs")
  const { planMutations, mutateDeclaration } = await import("../../scripts/contracts/agent-action-mutation-plan.mjs")
  const fromNative = () => {
    const source = "contracts/agent-replies/runs.recoveryState.json"
    const text = read(source)
    const inputs = []
    const declaration = recoveryOperation(file => {
      inputs.push(file)
      return text
    })
    assert.deepEqual(inputs, [source])
    assert.equal(JSON.stringify(declaration), JSON.stringify(JSON.parse(text)))
    return declaration
  }
  const operation = fromNative()
  const client = read("lib/agent/codevalancheRunRecoveryRead.ts")
  const wire = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations["runs.recoveryState"]
  const projection = op => {
    const { policy, ...publicWire } = op
    return { client: renderRecoveryClient(op), wire: publicWire }
  }
  const expected = { client, wire }
  assert.deepEqual(projection(operation), expected)
  const cases = planMutations("runs.recoveryState", operation)
  for (const kind of ["field", "value", "code", "limit", "type", "deadline", "unit"]) assert.ok(cases.some(item => item.kind === kind), kind)
  const refused = []
  for (const item of cases) {
    const changed = mutateDeclaration(operation, item)
    let candidate
    try {
      candidate = projection(changed)
    } catch (error) {
      assert.match(error.message, /^Unsupported recovery reader declaration$/u, item.id)
      refused.push(item.id)
      continue
    }
    assert.notDeepEqual(candidate, expected, item.id)
  }
  assert.deepEqual(projection(fromNative()), expected)
  t.diagnostic(JSON.stringify({ operation: "runs.recoveryState", total: cases.length, refused, changed: cases.filter(c => !refused.includes(c.id)).map(c => c.id) }))
})
