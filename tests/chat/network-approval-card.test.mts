import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { isApprovalScope, operationContracts } from "../../lib/generated/contracts/agent-actions/index.ts"
import { findCodevalancheAgentStudioPendingApproval } from "../../lib/agent/codevalancheAgentStudioPendingApproval.ts"

import {
  createEmptyCodevalancheAgentRunState,
  reduceCodevalancheAgentRunState,
} from "../../lib/agent/codevalancheAgentRunStateReducer.ts"
import { buildCodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { buildApprovalPart } from "../../app/studio/_components/codevalancheResponseTimelineModel.ts"

const EXTERNAL = { toolCallId: "tool_1", capabilityId: "external_agent.run", providerId: "external-agent" }

/** The run as the engine journals it when an agent asks with this scope. */
function pendingCard(approvalId: string, scope: string, nativeRequest: Record<string, unknown>) {
  const event = (seq: number, kind: string, payload: unknown) => ({
    v: 1, runId: "run_1", seq, ts: `2026-12-23T00:00:0${seq}.000Z`, kind, payloadV: 1, payload,
  }) as unknown as CodevalancheAgentEvent
  const events = [
    event(1, "run.started", { actor: { id: "u", kind: "local_user" }, permissionSnapshot: [], workspace: { id: "w", rootRef: "local:/ws" } }),
    event(2, "tool.requested", { ...EXTERNAL, input: {} }),
    event(3, "tool.started", EXTERNAL),
    event(4, "approval.requested", { ...EXTERNAL, approvalId, scope, boundary: "run", nativeRequest }),
  ]
  const state = events.reduce(reduceCodevalancheAgentRunState, createEmptyCodevalancheAgentRunState())
  assert.equal(state.status, "waiting_approval")
  const approval = buildCodevalancheAgentStudioProjection({ state, events }).pendingApproval
  return { approval, part: buildApprovalPart(approval, null) }
}

test("Codex asking for network access is a card that names it and answers with the engine's scope", () => {
  const { approval, part } = pendingCard("native_codex_run_1_7", "network", {
    harnessId: "codex", method: "item/permissions/requestApproval", title: "Allow more access",
    commandPreview: "Network access\nWrite /srv", cwd: "/ws", allowAlways: { scope: "session" },
  })
  assert.equal(approval?.scope, "network", "the engine refuses an answer given under another scope")
  assert.equal(part?.commandPreview, "Network access\nWrite /srv")
  assert.equal(part?.cwd, "/ws")
  assert.equal(part?.allowAlways?.scope, "session")
})

test("Z Code asking before WebFetch has a card", () => {
  const { approval, part } = pendingCard("approval_9", "network", {
    harnessId: "zcode", method: "interaction/requestPermission", title: "WebFetch",
    commandPreview: '{"url":"https://example.com"}', cwd: "/ws",
  })
  assert.equal(approval?.approvalId, "approval_9")
  assert.equal(part?.commandPreview, "https://example.com")
})

test("every scope the engine takes an answer for, an agent's own request is shown under", () => {
  const source = readFileSync(new URL("../../desktop/native/rust/codevalanche-agent-runtime/src/http/runs/approve.rs", import.meta.url), "utf8")
  const list = /vocabulary!\(ApprovalScope\s*\{([^}]+)\}/u.exec(source)?.[1] ?? ""
  const scopes = [...list.matchAll(/=>\s*"([^"]+)"/gu)].map((match) => match[1]!)
  assert.ok(scopes.includes("terminal.exec") && scopes.includes("network") && scopes.length >= 5, list)
  assert.deepEqual(operationContracts["runs.approve"].policy.values.approvalScopes, scopes)
  assert.ok(scopes.every(isApprovalScope))
  assert.equal(isApprovalScope("unrecognized"), false)
  // plugin.execute is the app's own MCP call and carries its risk key, never an agent's request.
  for (const scope of scopes.filter((name) => name !== "plugin.execute")) {
    assert.equal(pendingCard("approval_1", scope, { harnessId: "x", method: "m", commandPreview: "p" }).approval?.scope, scope)
  }
})

test("the plugin scope needs its matching requested MCP tool", () => {
  const request = { approvalId: "plugin", scope: "plugin.execute", capabilityId: "mcp.call", toolCallId: "tool",
    providerId: "provider", riskKey: "mcp.call:v1:example" }
  const event: CodevalancheAgentEvent = { v: 1, runId: "r", seq: 1, ts: "", kind: "approval.requested", payloadV: 1, payload: request }
  const tool = { ...request, status: "requested" as const, input: { serverId: "example", toolName: "list" } }
  const card = (tools: typeof tool[]) => findCodevalancheAgentStudioPendingApproval({ pendingApprovalIds: ["plugin"], toolCalls: tools }, [event])
  assert.equal(card([tool])?.scope, "plugin.execute")
  assert.equal(card([tool])?.mcpToolName, "list")
  assert.equal(card([])?.scope, "unsupported")
  assert.equal(card([{ ...tool, providerId: "other" }])?.scope, "unsupported")
})
