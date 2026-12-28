import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { runState, statePolicy } from "../../lib/agent/codevalanchePassiveReads.ts"
import { invalidRunId } from "../../lib/agent/codevalancheRunRecoveryRead.ts"
import { buildExternalDiffPreview, buildWorkspaceMutationAuditPreview } from "../../lib/agent/codevalancheAgentStudioProjectionExternalPreview.ts"
import { redactCodevalancheAgentStudioProjectionText } from "../../lib/agent/codevalancheAgentStudioProjectionRedaction.ts"
import { isRecord } from "../../lib/isRecord.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"

const source = readFileSync(new URL("../../app/studio/_components/codevalancheStudioRunDiffInspection.ts", import.meta.url), "utf8")
const inspection = source.slice(source.indexOf("const NATIVE_WORKSPACE_OBSERVATION_FORMAT")).replaceAll("export ", "")
const target = { runId: "run", workspaceId: "workspace", conversationId: "thread", artifactId: "changes" }
const diff = "diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new\n"
const artifact = { format: "unified_diff", artifactId: target.artifactId, content: diff }
const call = { toolCallId: "call", capabilityId: "external_agent.run", providerId: "external-agent",
  status: "resolved", output: { diffArtifact: artifact } }
const workspace = { id: target.workspaceId, conversationId: target.conversationId }
const ready = { status: "ready", diff, changedPaths: ["file.txt"] }
const unavailable = { status: "unavailable" }

async function inspect(fields: object, artifactId = target.artifactId, status = 200) {
  const state = { runId: target.runId, workspace, toolCalls: [call], evidence: [], ...fields }
  const lines: string[] = []
  const ports = { runState, statePolicy, invalidRunId, buildExternalDiffPreview, buildWorkspaceMutationAuditPreview,
    redactCodevalancheAgentStudioProjectionText, isRecord, agentMessageRoutes,
    requestCodevalancheRoute: async (route: string) => {
      lines.push(route)
      return Response.json({ ok: true, runId: target.runId, state }, { status })
    },
  }
  const load = Function(...Object.keys(ports), stripTypeScriptTypes(inspection) +
    "\nreturn readCodevalancheStudioRunDiffInspection")(...Object.values(ports))
  const result = await load({ ...target, artifactId })
  assert.deepEqual(lines, [agentMessageRoutes["runs.read"].path(target.runId)])
  return result
}

test("a broken call does not hide the requested diff later in the same run", async () => {
  const other = { ...call, toolCallId: "other", output: { diffArtifact: { ...artifact, artifactId: "other", content: "other" } } }
  assert.deepEqual(await inspect({ toolCalls: [null, [], 1, { ...call, output: [] }, other, call, null] }), ready)
})

test("a broken evidence item does not discard a valid diff", async () => {
  assert.deepEqual(await inspect({ evidence: [null, [], { toolCallId: 2 }, { toolCallId: "call" }, null] }), ready)
  assert.deepEqual(await inspect({ evidence: [null] }), ready)
  assert.deepEqual(await inspect({ evidence: {} }), unavailable)
})

test("a diff needs real text, a resolved external call and an unambiguous artifact ID", async () => {
  for (const patch of [{ content: {} }, { content: ["other"] }, { artifactId: ["changes"] }, { unavailable: true }, { unavailable: "false" }]) {
    assert.deepEqual(await inspect({ toolCalls: [{ ...call, output: { diffArtifact: { ...artifact, ...patch } } }] }), unavailable)
  }
  for (const patch of [{ status: "failed" }, { providerId: "other" }, { capabilityId: "other" }, { toolCallId: " " }]) {
    assert.deepEqual(await inspect({ toolCalls: [{ ...call, ...patch }] }), unavailable)
  }
  assert.deepEqual(await inspect({ toolCalls: [{ ...call, output: { diffArtifact: { ...artifact, artifactId: null } } }] }, "diff_call"), ready)
})

test("partial reads preserve scope, HTTP errors and the native audit barrier", async () => {
  assert.deepEqual(await inspect({}), ready)
  assert.deepEqual(await inspect({}, "other"), unavailable)
  for (const patch of [{ runId: "wrong" }, { workspace: { ...workspace, id: "wrong" } },
    { workspace: { ...workspace, conversationId: "wrong" } }, { toolCalls: null }]) {
    assert.deepEqual(await inspect(patch), unavailable)
  }
  const native = { ...call, output: { ...call.output, workspaceMutationAudit: {
    format: "codevalanche.native_workspace_observation.v1", artifactId: "native-observation:run",
    workspaceId: target.workspaceId, status: "captured", changedPaths: ["file.txt"], diffSha256: "invalid",
  } } }
  assert.deepEqual(await inspect({ toolCalls: [null, native, call] }), unavailable)
  assert.deepEqual(await inspect({}, "changes", 404), unavailable)
  assert.deepEqual(await inspect({}, "changes", 503), { status: "failed", reason: "unreachable" })
})
