import assert from "node:assert/strict"
import test from "node:test"
import { requestCodevalancheAgentRunCancel, requestCodevalancheAgentRunRecovery } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

test("a Studio draft keeps one incident through a lost Start reply and its retry", async () => {
  const { runNativeDefaultTransportFixture } = await import("../_helpers/codevalancheNativeDefaultTransportFixture.mts")
  const draft = {
    id: "draft-f5-fixture",
    conversationId: "conversation",
    body: "Text exact\r\nțară",
    createdAt: "2026-11-19T08:00:00.000Z",
    attachments: [],
    workspaceRevision: "fixture-revision",
    modelId: "codex:fixture",
    modelChoice: { connectionId: "fixture", driverId: "codex", modelId: "fixture", harnessId: "codex" },
    nativePermission: { contractId: "codex", value: "read-only", native: { permissions: "read-only" } },
    reasoningEffort: null,
    mode: "chat",
  }
  const lost = await runNativeDefaultTransportFixture(draft, undefined, () => { throw new Error("lost Start reply") })
  const retried = await runNativeDefaultTransportFixture(structuredClone(draft))
  // One send carries the start and the tool input together. What follows an unanswered send only
  // asks the engine whether it took that same admission key; the message is never posted again.
  for (const { requests, errors } of [lost, retried]) {
    assert.deepEqual(requests.map(({ url }) => url), [
      "/api/codevalanche-desktop/agent/runs",
      "/api/codevalanche-desktop/agent/admissions/receipt",
    ], JSON.stringify(errors))
    assert.deepEqual(requests[1].body, {
      admissionKey: "draft-f5-fixture", workspaceId: "workspace", workspaceRoot: "C:/fixture-workspace", conversationId: "conversation",
    })
  }
  const start = retried.requests[0].body
  assert.equal(start.incidentId, "draft-f5-fixture")
  assert.equal(start.admissionKey, "draft-f5-fixture")
  assert.deepEqual(start, lost.requests[0].body)
  const { toolInput } = start.send
  assert.equal(toolInput.prompt, "Text exact\r\nțară")
  assert.deepEqual(start.nativePermission, draft.nativePermission)
  assert.equal(Object.hasOwn(toolInput, "incidentId"), false)

  const commands: Array<{ url: string; id: string }> = []
  const fetchImpl = async (url: string, init?: { body?: string }) => {
    const id = JSON.parse(init?.body ?? "{}").id
    commands.push({ url, id })
    return { ok: true, json: async () => ({ requestId: id, ok: true, runId: "run_fixture" }) }
  }
  await requestCodevalancheAgentRunCancel({ runId: "run_fixture" }, fetchImpl)
  await requestCodevalancheAgentRunRecovery({ runId: "run_fixture", decision: "continue" }, fetchImpl)
  assert.deepEqual(commands.map(({ url }) => url), [
    "/api/codevalanche-desktop/agent/runs/run_fixture/cancel",
    "/api/codevalanche-desktop/agent/runs/run_fixture/recover",
  ])
  assert.match(commands[0].id, /^req_cancel_/)
  assert.match(commands[1].id, /^req_recover_/)
  assert.equal(new Set([start.id, ...commands.map(({ id }) => id)]).size, 3)
})

test("Studio reattachment receives the original incident in the scoped journal", async () => {
  const { restoreCodevalancheAgentStudioRun } = await import("../../lib/agent/codevalancheAgentStudioClient.ts")
  const runId = "run_fixture"
  const expectedScope = { workspaceId: "workspace", conversationId: "conversation" }
  const workspace = { id: expectedScope.workspaceId, conversationId: expectedScope.conversationId, rootRef: "local:C:/fixture" }
  const seen: unknown[] = []
  const result = await restoreCodevalancheAgentStudioRun({
    runId,
    expectedScope,
    onEvents: (events) => seen.push(...events.map(event => (event.payload as Record<string, unknown>).incidentId)),
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        requestId: "req_read_fixture",
        runId,
        state: { ...createEmptyCodevalancheAgentRunState(), runId, status: "running", workspace },
        events: [{
          kind: "run.started",
          seq: 1,
          runId,
          ts: "2026-11-19T08:00:00.000Z",
          payload: { workspace, incidentId: "draft-f5-fixture" },
        }],
      }),
    }),
  })
  assert.equal(result.restoreState, "attached")
  assert.deepEqual(seen, ["draft-f5-fixture"])
})
