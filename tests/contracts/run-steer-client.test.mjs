import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { createSteerClientHttpReceiptPort } from "../../lib/agent/codevalancheSteerClientReceipt.ts"
import { steerBodyHash, steerIntentKey } from "../../lib/agent/codevalancheSteerDeliveryContracts.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const scope = { tenantId: "t", userId: "u", workspaceId: "w", conversationId: "c", runId: "r", intentId: "m" }
const message = " exact \r\nwords 🙂 "
const bodyIdentity = steerBodyHash(message)
const record = { message, materials: [], bodyIdentity, identity: { ...scope, harnessId: "fixture" }, attachmentSnapshot: null }
const createdAt = "2026-01-01T10:00:00.000Z"
const receipt = {
  format: "codevalanche.steer_receipt.v1", scope, key: steerIntentKey(scope), bodySha256: bodyIdentity, message,
  materials: [], attemptId: "9c348c35-9e52-4c1e-b949-0236675d40a2", phase: "accepted", createdAt,
  native: { harnessId: "fixture", acceptedAt: createdAt }, refusal: null, projection: "pending",
}
const envelope = { ok: true, runId: "r", messageId: "desktop-run-steer:r:m", createdAt, receipt }
const create = fetchImpl => createSteerClientHttpReceiptPort({ isCurrent: () => true, fetchImpl })

test("a contradictory HTTP envelope cannot confirm a matching receipt", async () => {
  for (const fields of [{ ok: false }, { ok: "true" }, { runId: "other" }, { createdAt: [] },
    { messageId: "desktop-run-steer:r:other" }, { error: "not_sent" }]) {
    const port = create(async () => Response.json({ ...envelope, ...fields }))
    assert.equal((await port.inspect(await port.lookup(record), record)).kind, "unknown")
  }
  const port = create(async () => Response.json(envelope, { status: 503 }))
  assert.equal((await port.inspect(await port.send(record), record)).kind, "unknown")
})

test("explicit refusals still bind on 409, a dispatching receipt is uncertain and old ports can omit metadata", async () => {
  const cases = [
    [envelope, 200, "accepted"], [{ receipt }, 200, "accepted"], [{ ok: true, receipt }, 200, "accepted"],
    [{ ...envelope, ok: false, error: "steer_refused", receipt: { ...receipt, phase: "refused", native: null, refusal: "closed" } }, 409, "refused"],
    [{ receipt: { ...receipt, phase: "dispatching", native: null } }, 503, "unknown"],
    [{ ...envelope, receipt: { ...receipt, phase: "refused", native: null, refusal: "closed" } }, 200, "unknown"],
  ]
  for (const [body, status, expected] of cases) {
    const port = create(async () => Response.json(body, { status }))
    assert.equal((await port.inspect(await port.lookup(record), record)).kind, expected)
  }
})

test("lookup refuses invalid ids, blank text and malformed attachments before dispatch", async () => {
  const port = create(async () => assert.fail("invalid steer request sent"))
  for (const patch of [{ identity: { ...record.identity, runId: "" } }, { message: "  " }, { message: "\ud800" },
    { identity: { ...record.identity, intentId: "a".repeat(513) } }, { materials: [{ type: "attachment", id: "x" }] }]) {
    assert.equal(await port.lookup({ ...record, ...patch }), null)
  }
})

test("the Studio adapter sends the intact attachment and mode, lookup never resends, the request budget stays 20 seconds", async () => {
  const { steerPolicy } = await import("../../lib/agent/codevalancheRunSteer.ts")
  assert.equal(steerPolicy.deadlines.clientAttempt.value, 20000)
  assert.equal(steerPolicy.limits.message.value, 4000000)
  const materials = [{ type: "attachment", id: "a", batchId: "b" }]
  const withFile = { ...record, materials, bodyIdentity: steerBodyHash(message, materials) }
  const calls = []
  const route = agentMessageRoutes["runs.steer"]
  const port = createSteerClientHttpReceiptPort({ isCurrent: () => true, modeOf: () => "now", fetchImpl: async (url, init) => {
    assert.equal(url, route.path("r"))
    assert.equal(init.method, route.method)
    assert.equal(init.credentials, "same-origin")
    assert.equal(init.cache, "no-store")
    calls.push(JSON.parse(init.body))
    return Response.json({ ok: false, runId: "r" }, { status: 409 })
  } })
  await port.send(withFile)
  await port.lookup(withFile)
  assert.deepEqual(calls, [
    { action: "deliver", messageId: "m", message, materials, mode: "now" },
    { action: "reconcile", messageId: "m", message, materials },
  ])
})

test("every steer mutation changes a projection or fails generation", async t => {
  const { steerOperation, renderSteerClient } = await import("../../scripts/contracts/render-run-steer.mjs")
  const { planMutations, mutateDeclaration } = await import("../../scripts/contracts/agent-action-mutation-plan.mjs")
  const operation = "runs.steer"
  const original = steerOperation(read)
  const client = read("lib/agent/codevalancheRunSteer.ts")
  const wire = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations[operation]
  const projection = op => {
    const { policy, ...publicWire } = op
    return { client: renderSteerClient(op), wire: publicWire }
  }
  const expected = { client, wire }
  assert.deepEqual(projection(original), expected)
  const cases = planMutations(operation, original)
  const refused = []
  for (const item of cases) {
    let candidate
    const changed = mutateDeclaration(original, item)
    try { candidate = projection(changed) } catch (error) {
      assert.match(error.message, /^Unsupported steer declaration$/u, item.id)
      refused.push(item.id)
      continue
    }
    assert.notDeepEqual(candidate, expected, item.id)
  }
  assert.deepEqual(projection(steerOperation(read)), expected)
  t.diagnostic(JSON.stringify({ operation, total: cases.length, refused, changed: cases.filter(c => !refused.includes(c.id)).map(c => c.id) }))
})

// Resolve Studio's aliases without mounting a component or replacing its logic.
async function loadSteerScreen() {
  const { registerHooks } = await import("node:module")
  const root = new URL("../../", import.meta.url)
  const hook = registerHooks({ resolve(id, context, next) {
    if (context.parentURL?.startsWith(root.href) && (id.startsWith("@/") || id.startsWith("."))) {
      const file = id.startsWith("@/") ? new URL(id.slice(2), root) : new URL(id, context.parentURL)
      if (!/\.\w+$/u.test(file.pathname)) file.pathname += ".ts"
      return next(file.href, context)
    }
    return next(id, context)
  } })
  try {
    return await import("../../app/studio/_components/containers/agentChatSteerUiRuntime.ts")
  } finally { hook.deregister() }
}

async function submitFromScreen(reply) {
  const { createAgentChatSteerUiRuntime } = await loadSteerScreen()
  const records = new Map(), calls = [], accepted = [], cleared = [], forgotten = []
  const rows = [{ id: "previous", body: "kept" }]
  const { intentId, ...target } = scope
  const screen = createAgentChatSteerUiRuntime({
    storage: {
      async change(key, update) {
        const value = update(structuredClone(records.get(key) ?? null))
        records.set(key, structuredClone(value))
        return structuredClone(value)
      },
      async read(key) { return structuredClone(records.get(key) ?? null) },
      async page() { return { records: [], next: null } },
    },
    fetchImpl: async (path, init) => {
      calls.push({ path, method: init.method, body: JSON.parse(init.body) })
      return reply(init.signal, calls.length)
    },
    current: () => ({
      identity: { ...target, authorityKey: "fixture", accountKey: "fixture", harnessId: "fixture",
        modelId: "fixture", driverId: "fixture", turnId: null },
      conversationKey: "c", canUseRun: run => run === target.runId,
      readComposer: () => ({ agentPrompt: message, localEntries: rows }),
      captureContent: () => ({ revision: "fixture", isContentCurrent: () => true }),
      project: entry => rows.push(entry), recordAcceptedSteer: value => accepted.push(value),
      changePrompt: value => cleared.push(value), rememberPending() {}, onUnknown() {},
      forgetPending: value => forgotten.push(value.messageId),
    }),
  })
  try {
    const result = await screen.submit({ runId: target.runId, messageId: intentId, message })
    const route = agentMessageRoutes["runs.steer"]
    assert.deepEqual(calls.map(call => ({ path: call.path, method: call.method, ...call.body })), calls.map((_, index) => ({
      path: route.path(target.runId), method: route.method, action: index ? "reconcile" : "deliver",
      messageId: intentId, message, materials: [],
    })))
    assert.ok(calls.length === 1 || calls.length === 2)
    assert.deepEqual(rows[0], { id: "previous", body: "kept" })
    return { result, calls, rows, accepted, cleared, forgotten }
  } finally { screen.dispose() }
}

test("steer screen publishes only a verified delivery and preserves the earlier row", async () => {
  for (const body of [envelope, { receipt }, { ok: true, receipt }]) {
    const screen = await submitFromScreen(() => Response.json(body))
    assert.equal(screen.result, "delivered")
    assert.equal(screen.calls.length, 1)
    assert.deepEqual(screen.rows.map(row => [row.id, row.body]), [["previous", "kept"], [envelope.messageId, message]])
    assert.deepEqual(screen.accepted, [{ runId: scope.runId, messageId: scope.intentId, turnId: null, deliveredAt: createdAt }])
    assert.deepEqual(screen.cleared, [""])
    assert.deepEqual(screen.forgotten, [scope.intentId])
  }
})

const raw = JSON.stringify(envelope)
for (const [label, make, expected = "indeterminate"] of [
  ["pending", () => Response.json(envelope, { status: 202 })],
  ["HTTP error", () => Response.json(envelope, { status: 503 })],
  ["explicit error", () => Response.json({ ...envelope, code: "failed" })],
  ["other run", () => Response.json({ ...envelope, runId: "other" })],
  ["other intent", () => Response.json({ ...envelope, messageId: "desktop-run-steer:r:other" })],
  ["other native target", () => Response.json({ ...envelope, receipt: { ...receipt, scope: { ...scope, runId: "other" } } })],
  ["different acceptance time", () => Response.json({ ...envelope, createdAt: "2026-01-02T10:00:00.000Z" })],
  ["unconfirmed refusal", () => Response.json({ ...envelope, ok: false, error: "steer_delivery_indeterminate",
    receipt: { ...receipt, phase: "refused", native: null, refusal: "run_not_live" } }, { status: 503 })],
  ["other body", () => Response.json({ ...envelope, receipt: { ...receipt, message: "other" } })],
  ["two decisions", () => new Response('{"ok":false,' + raw.slice(1))],
  ["two scopes", () => new Response(raw.replace('"runId":"r","intentId"', '"run\\u0049d":"other","runId":"r","intentId"'))],
  ["broken", () => new Response("{")],
  ["definite refusal", () => Response.json({ ...envelope, ok: false, error: "steer_run_not_live",
    receipt: { ...receipt, phase: "refused", native: null, refusal: "run_not_live" } }, { status: 409 }), "refused"],
]) test("steer screen preserves the earlier row after " + label, async () => {
  const screen = await submitFromScreen(make)
  assert.equal(screen.result, expected)
  assert.equal(screen.rows.length, 1)
  assert.deepEqual([screen.accepted, screen.cleared, screen.forgotten], [[], [], []])
})

test("steer screen checks the same intent once after interruption, without a second delivery", async t => {
  const { steerPolicy } = await import("../../lib/agent/codevalancheRunSteer.ts")
  const budgets = []
  t.mock.method(AbortSignal, "timeout", delay => {
    budgets.push(delay)
    const controller = new AbortController()
    if (budgets.length % 2) queueMicrotask(() => controller.abort(new Error("fixture")))
    return controller.signal
  })
  for (const known of [false, true]) {
    const screen = await submitFromScreen(async (signal, attempt) => {
      if (attempt === 1) return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
      return known ? Response.json(envelope) : Response.json({ ok: false }, { status: 503 })
    })
    assert.deepEqual(budgets.splice(0), Array(2).fill(steerPolicy.deadlines.clientAttempt.value))
    assert.equal(screen.result, known ? "delivered" : "indeterminate")
    assert.deepEqual(screen.calls.map(call => call.body.action), ["deliver", "reconcile"])
    assert.deepEqual(screen.cleared, known ? [""] : [])
    assert.equal(screen.accepted.length, known ? 1 : 0)
  }
})
