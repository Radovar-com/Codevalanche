// Replay of the plain JSON response, including the production parser.
// Only the request and transport are synthetic. Never infer identity from a mutated reply.
import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"

import {
  startCodevalancheAgentProtocolRun, finishCodevalancheAgentRun,
  runCodevalancheAgentNextActions, requestCodevalancheAgentTool,
} from "../../../lib/agent/codevalancheAgentProtocolClient.ts"
import { readCodevalancheAgentEnvelope } from "../../../lib/agent/codevalancheAgentProtocolParsers.ts"
import { agentMessageRoutes } from "../../../lib/generated/contracts/agent-message/index.ts"
const counts = { "runs.execute": 5, "runs.start": 22, "runs.input": 4 }

export async function consume(id, { status, body, index }) {
  assert.ok(Object.hasOwn(counts, id), "Unknown operation " + id)
  assert.ok(Number.isInteger(index) && index >= 0 && index < counts[id], id + " sample index")
  const route = agentMessageRoutes[id]
  // A new run id is assigned by the engine, whereas input and execute have a fixed target.
  const runId = id === "runs.input" ? "run_2" : id === "runs.execute" ? "run_1" : undefined
  const calls = []
  const fetchImpl = async (url, init) => {
    assert.equal(url, runId === undefined ? route.path : route.path(runId))
    assert.equal(init.method, route.method)
    calls.push(JSON.parse(init.body))
    return Response.json(body, { status })
  }

  let result
  if (id === "runs.input") {
    result = await requestCodevalancheAgentTool({
      runId, capabilityId: "fixture", providerId: "fixture", toolCallId: "tool", toolInput: {},
    }, fetchImpl)
  } else if (id === "runs.execute") {
    // The first two samples exercise the explicit finish action.
    result = index < 2
      ? await finishCodevalancheAgentRun({ runId }, fetchImpl)
      : await runCodevalancheAgentNextActions(runId, fetchImpl)
  } else {
    const incidentId = [1, 2, 3, 21].includes(index) ? "inc" : undefined
    const admissionKey = [2, 3, 21].includes(index) ? "adm" : undefined
    result = await startCodevalancheAgentProtocolRun({
      workspaceRoot: "/work", workspaceId: "ws", conversationId: "conv", prompt: "test",
      selectedModelId: "codex:gpt-5.6", incidentId, admissionKey,
    }, fetchImpl)
    assert.equal(calls[0].incidentId, incidentId)
    assert.equal(calls[0].admissionKey, admissionKey)
  }
  assert.equal(calls.length, 1, id)
  if (result.ok) return "ok"

  // The parser, start confirmation and command guards can each synthesize
  // a generic negative reply. Count only a preserved native negative as refusal.
  // The parser itself supplies requestId "unknown" on older replies.
  const normalized = readCodevalancheAgentEnvelope(body, status >= 200 && status < 300, runId)
  return normalized?.ok === false && isDeepStrictEqual(normalized, result) ? "refusal" : "invalid"
}
