import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import "../_helpers/repair-r13/L14/_loader/register.mts"
import { codevalancheAgentLiveRunningWorkRequests } from "../../lib/generated/contracts/workspace-routes/index.ts"
import { sendAgentChatLiveEffort, sendAgentChatLiveNativePermission } from "../../app/studio/_components/containers/agentChatLiveNativePermission.ts"
import {
  answerCodevalancheAgentElicitation,
  answerCodevalancheAgentUserQuestion,
  approveCodevalancheAgentRun,
  rejectCodevalancheAgentRunApproval,
} from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { createSteerClientHttpReceiptPort } from "../../lib/agent/codevalancheSteerClientReceipt.ts"
import { fetchQueueSnapshot, submitQueueIntent, submitQueuedSteerIntent } from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"
import {
  readCodevalancheRunsARestartWouldStop,
  recordCodevalancheRestartIntent,
  withdrawCodevalancheRestartIntent,
} from "../../app/studio/_components/codevalancheStudioRestartGateModel.ts"

/**
 * Tipar 10: the controls a person uses on a working day (approve, answer, effort, permission, steer,
 * running work, a run's state, the prompt queue, queued steer, closing a project, restarting) are described once,
 * in the runtime's message contract. The Rust routes, the native request schemas and the Studio's request types are
 * generated from it; this test holds the Studio's real callers to that one source.
 */

const runtime = new URL("../../desktop/native/rust/codevalanche-agent-runtime/src/http/", import.meta.url)
const contract = JSON.parse(readFileSync(new URL("message_contract.json", runtime), "utf8"))
const schemas = JSON.parse(readFileSync(new URL("input_schemas.json", runtime), "utf8"))
const bindings = readFileSync(new URL("bindings.rs", runtime), "utf8").replace(/\r\n/gu, "\n")
const generated = /\/\/ BEGIN generated message routes\n([\s\S]*?)\/\/ END generated message routes/u.exec(bindings)?.[1] ?? ""
const handWritten = bindings.replace(generated, "")
const DAILY = [
  "runs.approve", "runs.question", "runs.effort", "runs.permissionMode", "runs.steer",
  "runs.running", "runs.read", "runs.queuedSteer", "runs.restartIntent", "runs.restartIntent.withdraw",
  "workspaces.close", "promptQueue.read", "promptQueue.intent", "promptQueue.tick", "chatAttachments.upload",
] as const
type DailyOperation = (typeof DAILY)[number]
const RUN = "run/with space"
const WORKSPACE = "ws one"

/**
 * Routes the runtime still writes by hand. Moving one into the contract removes it here; a new hand-written route
 * fails until it is either described in the contract or named here on purpose.
 */
const HAND_WRITTEN = [
  "/api/codevalanche-desktop/agent/live/stream",
  "/api/codevalanche-desktop/agent/companion",
  "/api/codevalanche-desktop/agent/runs/[runId]/events/detail",
  "/api/codevalanche-desktop/agent/runs/[runId]/steps",
  "/api/codevalanche-desktop/agent/runs/[runId]/subagents",
  "/api/codevalanche-desktop/composer-prediction",
  "/api/codevalanche-desktop/harness-commands",
  "/api/codevalanche-desktop/permissions",
  "/api/codevalanche/workspaces/[workspaceId]/activity/computer-use",
  "/api/codevalanche/workspaces/[workspaceId]/agent-coordination",
  "/api/codevalanche/workspaces/[workspaceId]/agent-tools",
  "/api/codevalanche/workspaces/[workspaceId]/agent-tools/history",
  "/api/codevalanche/workspaces/[workspaceId]/agent-tools/manifest",
  "/api/codevalanche/workspaces/[workspaceId]/agent-turns",
  "/api/codevalanche/workspaces/[workspaceId]/agent-undo",
  "/api/codevalanche/workspaces/[workspaceId]/ai-review-decisions",
  "/api/codevalanche/workspaces/[workspaceId]/browser-agent",
  "/api/codevalanche/workspaces/[workspaceId]/conversations/[conversationId]/harness-turn",
]

type Call = { path: string; method: string; body: Record<string, unknown> }
function recorder() {
  const calls: Call[] = []
  const fetchImpl = (async (target: string, init?: { method?: string; body?: string }) => {
    calls.push({ path: String(target), method: init?.method ?? "GET", body: JSON.parse(init?.body ?? "{}") })
    return { ok: true, status: 200, json: async () => ({ ok: true, runId: RUN, requestId: "fixture", runs: [] }) }
  }) as never
  return { calls, fetchImpl }
}

function expectCall(call: Call | undefined, operationId: DailyOperation) {
  const operation = contract.operations[operationId]
  assert.ok(call, operationId)
  assert.equal(call.method, operation.method, `${operationId}.method`)
  const expectedPath = operation.path.replace("{runId}", encodeURIComponent(RUN)).replace("{workspaceId}", encodeURIComponent(WORKSPACE))
  assert.equal(call.path.split("?")[0], expectedPath, `${operationId}.path`)
  for (const field of operation.studio?.required ?? operation.request?.required ?? []) assert.ok(Object.hasOwn(call.body, field), `${operationId} sends ${field}`)
  for (const field of Object.keys(call.body)) {
    assert.ok(Object.hasOwn(operation.request?.properties ?? {}, field) || Object.hasOwn(operation.studio?.fields ?? {}, field), `${operationId}.${field} is in the contract`)
  }
  for (const field of new URL(call.path, "http://studio").searchParams.keys()) {
    assert.ok(Object.hasOwn(operation.querySchema?.properties ?? {}, field), `${operationId}?${field} is in the contract`)
  }
}

test("the daily controls are routed by the one generated contract, not a hand-written list", () => {
  for (const operationId of DAILY) {
    const route = contract.operations[operationId].path.replace(/\{(\w+)\}/gu, "[$1]")
    assert.ok(generated.includes(`path: "${route}"`), `${operationId} is a generated route`)
    assert.ok(!handWritten.includes(`path: "${route}"`), `${operationId} is not also written by hand`)
    const native = contract.operations[operationId].nativeSchema
    if (native) assert.deepEqual(schemas[native], contract.operations[operationId].request, `${operationId}: the runtime validates the contract's own request`)
  }
  const remaining = [...handWritten.matchAll(/path:\s*"([^"]+)"/gu)].map(match => match[1])
  assert.deepEqual(remaining, HAND_WRITTEN, "a route outside the contract is named on purpose")
})

test("the separate running-work stream stays read-only and uses the native run scope", () => {
  const stream = "/api/codevalanche-desktop/agent/live/stream"
  assert.deepEqual(Object.keys(codevalancheAgentLiveRunningWorkRequests), ["GET"])
  assert.deepEqual(codevalancheAgentLiveRunningWorkRequests.GET(), { method: "GET", path: stream })
  const binding = handWritten.split("RouteDefinition {").find(entry => entry.includes(`path: "${stream}"`))
  assert.ok(binding)
  assert.match(binding, /methods:\s*&\[\s*\("GET",\s*"agent\.run"\),?\s*\]/u)
})

test("the Studio's daily calls send what the contract describes", async () => {
  const { calls, fetchImpl } = recorder()
  await approveCodevalancheAgentRun({ runId: RUN, approvalId: "approval_1", scope: "terminal.exec", batched: false, expectedRequestEventRef: "native-request:r:3", expectedRequestRevision: 3 }, fetchImpl)
  await rejectCodevalancheAgentRunApproval({ runId: RUN, approvalId: "approval_1", scope: "terminal.exec", reason: "not now" }, fetchImpl)
  await answerCodevalancheAgentUserQuestion({ runId: RUN, requestId: "question_1", answers: {} as never }, fetchImpl)
  await answerCodevalancheAgentElicitation({ runId: RUN, requestId: "question_2", elicitation: { action: "decline" } as never }, fetchImpl)
  await sendAgentChatLiveEffort({ runId: RUN, effort: "high", modelChoice: { connectionId: "c", modelId: "m", harnessId: "codex" }, fetchImpl })
  await sendAgentChatLiveNativePermission({ runId: RUN, permission: "full_access" as never, fetchImpl })
  const steer = createSteerClientHttpReceiptPort({ isCurrent: () => true, fetchImpl })
  await steer.lookup({ identity: { runId: RUN, intentId: "intent_1" }, message: "next words", materials: [] } as never)
  await readCodevalancheRunsARestartWouldStop({ fetchImpl })
  await recordCodevalancheRestartIntent({ reason: "update", fetchImpl })
  await withdrawCodevalancheRestartIntent({ fetchImpl })
  await fetchQueueSnapshot({ workspaceId: WORKSPACE, conversationId: "conv", observedGeneration: "pqg_1", fetchImpl })
  await submitQueueIntent({ workspaceId: WORKSPACE, conversationId: "conv", expected: { queueGeneration: "pqg_1", sequence: 2 },
    intent: { kind: "move", rowId: "pqr_1", targetIndex: 0 } as never, idempotencyKey: "key_1", fetchImpl })
  await submitQueuedSteerIntent({ workspaceId: WORKSPACE, conversationId: "conv", rowId: "pqr_1", runId: RUN, promptId: "p", deliveryId: "d", fetchImpl })

  const order = [
    "runs.approve", "runs.approve", "runs.question", "runs.question", "runs.effort", "runs.permissionMode", "runs.steer",
    "runs.running", "runs.restartIntent", "runs.restartIntent.withdraw", "promptQueue.read", "promptQueue.intent", "promptQueue.read",
    "runs.queuedSteer",
  ] as const
  assert.equal(calls.length, order.length, JSON.stringify(calls.map(call => call.path)))
  for (const [index, operationId] of order.entries()) expectCall(calls[index], operationId)
  assert.equal(calls[1].body.grant, "deny")
  assert.equal(calls[6].body.action, "reconcile")
})

// http_runs_list.rs compares the empty HTTP body byte for byte and checks
// the validator for both bodies. Exercise the restart decision on those bytes.
test("the running-work replies distinguish a live run, an empty list and an unreadable list", async () => {
  const file = new URL("../fixtures/fn3-agent-runtime/runs-list-node.json", import.meta.url)
  const [active, empty] = JSON.parse(readFileSync(file, "utf8")).answers
  const route = contract.operations["runs.running"]
  async function read(body: string) {
    const calls: string[] = []
    const result = await readCodevalancheRunsARestartWouldStop({
      fetchImpl: async (target, init) => {
        calls.push(`${init?.method ?? "GET"} ${target}`)
        return new Response(body, { headers: { "content-type": "application/json" } })
      },
    })
    assert.deepEqual(calls, [`${route.method} ${route.path}`])
    return result
  }
  assert.deepEqual(await read(active.body), { known: true, count: 1 })
  assert.deepEqual(await read(empty.body), { known: true, count: 0 })
  const { runs, ...rest } = JSON.parse(active.body)
  assert.deepEqual(await read(JSON.stringify(rest)), { known: false })
  assert.deepEqual(await read(JSON.stringify({ ...rest, runs: runs[0] })), { known: false })
})

test("closing a project and reading a run's changes use the contract's routes", async () => {
  const { calls, fetchImpl } = recorder()
  const original = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    const { closeCodevalancheStudioProjectWorkspace } = await import("../../app/studio/_components/codevalancheStudioProjectTabClose.ts")
    const { readCodevalancheStudioRunDiffInspection } = await import("../../app/studio/_components/codevalancheStudioRunDiffInspection.ts")
    await closeCodevalancheStudioProjectWorkspace(WORKSPACE)
    await readCodevalancheStudioRunDiffInspection({ workspaceId: WORKSPACE, conversationId: "conv", runId: RUN, artifactId: "artifact_1" } as never)
  } finally {
    globalThis.fetch = original
  }
  assert.equal(calls.length, 2, JSON.stringify(calls.map(call => call.path)))
  expectCall(calls[0], "workspaces.close")
  expectCall(calls[1], "runs.read")
})

test("no Studio file spells out a contract route by hand", () => {
  const roots = ["app/studio", "lib", "components"].map(dir => path.join(process.cwd(), dir))
  const fixed = Object.values(contract.operations as Record<string, { path: string }>).map(operation => operation.path).filter(route => !route.includes("{"))
  const offenders: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name)
      if (statSync(file).isDirectory()) { if (name !== "generated" && name !== "node_modules") walk(file); continue }
      if (!/\.(ts|tsx|mts)$/u.test(name)) continue
      const source = readFileSync(file, "utf8")
      for (const route of fixed) if (source.includes(`"${route}"`)) offenders.push(`${path.relative(process.cwd(), file)}: ${route}`)
    }
  }
  roots.forEach(walk)
  assert.deepEqual(offenders, [])
})
