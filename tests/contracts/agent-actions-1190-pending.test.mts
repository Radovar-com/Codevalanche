import assert from "node:assert/strict"
import test from "node:test"
import { executeCodevalancheAgentProtocolPrompt } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"

const runId = "run_fixture"

// This file can run independently against the previous client.
test("a legacy pending ID alone cannot authorize an automatic remote approval", async () => {
  const sent: string[] = []
  const waiting = { runId, status: "waiting_approval", pendingApprovalIds: ["approval_remote_execute_1"] }
  const replies = await executeCodevalancheAgentProtocolPrompt({
    workspaceRoot: "/fixture", workspaceId: "fixture", prompt: "Fixture", selectedModelId: "codex:gpt-5.6",
  }, async (path, init) => {
    if (init?.method === "POST") sent.push(path)
    assert.notEqual(path, agentMessageRoutes["runs.approve"].path(runId), "an ID is not a permission grant")
    const state = sent.length < 3 ? { runId, status: "running", pendingApprovalIds: [] } : waiting
    return Response.json({ ok: true, requestId: "fixture", runId, state, events: [] })
  })
  assert.deepEqual(sent, [
    agentMessageRoutes["runs.start"].path, agentMessageRoutes["runs.input"].path(runId), agentMessageRoutes["runs.execute"].path(runId),
  ])
  assert.ok(replies.some(reply => "state" in reply && reply.state?.status === "waiting_approval"))
})
