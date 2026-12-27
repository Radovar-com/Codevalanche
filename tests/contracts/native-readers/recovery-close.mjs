import assert from "node:assert/strict"

import { agentMessageRoutes } from "../../../lib/generated/contracts/agent-message/index.ts"
import { getRecoveryState } from "../../../lib/agent/codevalancheRunRecoveryRead.ts"
import { requestWorkspaceClose } from "../../../lib/agent/codevalancheWorkspaceClose.ts"

export async function consume(id, { status, body }) {
  if (id !== "runs.recoveryState" && id !== "workspaces.close") {
    throw new RangeError("Unsupported operation: " + id)
  }
  const route = agentMessageRoutes[id]
  const runId = "run_1"
  const workspaceId = "workspace_1"
  const calls = []
  const request = async (path, init) => {
    calls.push([path, init.method])
    if (id === "workspaces.close") assert.deepEqual(JSON.parse(init.body), { workspaceId })
    return body === undefined || [204, 205, 304].includes(status)
      ? new Response(null, { status })
      : Response.json(body, { status })
  }

  if (id === "runs.recoveryState") {
    const reply = await getRecoveryState(runId, route, request)
    assert.deepEqual(calls, [[route.path(runId), "GET"]])
    if (reply.kind === "read") return "ok"
    if (reply.kind === "forbidden" || typeof reply.error === "string") return "refusal"
    return "invalid"
  }

  // This client returns only a boolean. Non-200 responses skip body parsing.
  const closed = await requestWorkspaceClose(workspaceId, request)
  assert.deepEqual(calls, [[route.path, "POST"]])
  return closed ? "ok" : "refusal"
}
