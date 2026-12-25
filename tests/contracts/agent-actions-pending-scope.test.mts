import assert from "node:assert/strict"
import test from "node:test"
import { executeCodevalancheAgentProtocolPrompt } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"

for (const scope of [undefined, "unknown", "terminal.exec", "remote.execute"]) {
  test("a prompt cannot grant a pending permission from its id or scope " + scope, async () => {
    const runId = "run_fixture"
    const approvalId = "approval_remote_execute_fixture"
    const paths: string[] = []
    const state = { runId, status: "waiting_approval", pendingApprovalIds: [approvalId] }
    const result = await executeCodevalancheAgentProtocolPrompt(
      { workspaceRoot: "/fixture", workspaceId: "fixture", prompt: "fixture", selectedModelId: "codex:gpt-5.6" },
      async path => {
        paths.push(path)
        assert.notEqual(path, agentMessageRoutes["runs.approve"].path(runId))
        const events = scope ? [{ kind: "approval.requested", runId, seq: 1, payload: { approvalId, scope, grant: "ask" } }] : []
        return Response.json({ ok: true, requestId: "request_fixture", runId, state, events })
      },
    )
    assert.deepEqual(paths, [agentMessageRoutes["runs.start"].path, agentMessageRoutes["runs.input"].path(runId),
      agentMessageRoutes["runs.execute"].path(runId)])
    assert.deepEqual(result.at(-1)?.state, state)
  })
}
