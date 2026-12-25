import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { createEmptyCodevalancheChatKernelState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { buildCodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"

registerRepositoryImportResolution()
const { isAgentRunCancelReceiptConsistent, requestCodevalancheAgentRunCancel } =
  await import("../../lib/agent/codevalancheAgentProtocolClient.ts")
const { cancelCodevalancheAgentStudioRun } = await import("../../lib/agent/codevalancheAgentStudioClient.ts")

const runId = "run_stop_fixture"
const running = { ...createEmptyCodevalancheChatKernelState(), runId, status: "running" as const }
const cancelled = { ...running, status: "cancelled" as const }
const queuePause = { attempted: true, paused: true, error: null }
const command = { runId, requestId: "press-A" }
const receipt = { ok: true, ...command, state: cancelled, stoppedRunId: runId, queuePause }
const post = agentMessageRoutes["runs.cancel"].path(runId)
const read = agentMessageRoutes["runs.events"].path(runId)

async function studio(body: unknown) {
  const projection = buildCodevalancheAgentStudioProjection({ state: running })
  const calls: string[] = []
  const result = await cancelCodevalancheAgentStudioRun({
    projection, reason: "user",
    fetchImpl: async (url, init) => {
      calls.push(`${init?.method} ${url}`)
      return Response.json(init?.method === "POST" ? body
        : { ok: true, requestId: "read", runId, state: cancelled, events: [] })
    },
  })
  return { calls, result, projection }
}

for (const legacy of [false, true]) {
  test("Studio omits the top-level error on Stop success " + (legacy ? "with a legacy null" : "with no error field"), async () => {
    const body = legacy ? { ...receipt, error: null } : receipt
    assert.equal(isAgentRunCancelReceiptConsistent(body, runId), true)
    const raw = await requestCodevalancheAgentRunCancel(command, async () => Response.json(body))
    assert.deepEqual(raw, body)
    const { calls, result } = await studio(body)
    assert.deepEqual(calls, [`POST ${post}`, `GET ${read}`])
    assert.equal(result.ok, true)
    assert.equal(result.runId, runId)
    assert.equal(result.projection.status, "cancelled")
    assert.equal(Object.hasOwn(result, "error"), false)
    assert.deepEqual(result.queuePause, queuePause)
  })
}

for (const error of [null, "stop_target_started_after_press"]) {
  test("a Stop refusal never confirms cancellation with error " + error, async () => {
    const body = { ...command, ok: false, error }
    const expected = error ?? "invalid_agent_protocol_response"
    assert.equal(isAgentRunCancelReceiptConsistent(body, runId), error !== null)
    const raw = await requestCodevalancheAgentRunCancel(command, async () => Response.json(body))
    assert.equal(raw.ok, false)
    assert.equal(raw.error, expected)
    const { calls, result, projection } = await studio(body)
    assert.deepEqual(calls, [`POST ${post}`])
    assert.equal(result.ok, false)
    assert.equal(result.error, expected)
    assert.equal(result.runId, runId)
    assert.equal(result.projection, projection)
    assert.equal(result.projection.status, "running")
  })
}
