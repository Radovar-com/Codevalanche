import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheAgentMcpCallRiskKey,
  normalizeCodevalancheAgentMcpCallInput,
} from "../../lib/agent/codevalancheAgentMcpContracts.ts"
import {
  CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY,
  CODEVALANCHE_AGENT_MCP_SEARCH_CAPABILITY,
  decideCodevalancheAgentNextActions,
  getCodevalancheAgentCapabilityPermissionRequirement,
  replayCodevalancheAgentRun,
  requiresCodevalancheAgentVerifiedPermissionMarker,
  type CodevalancheAgentEvent,
  type CodevalancheAgentProviderRequest,
  type CodevalancheAgentProviderResult,
} from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  deriveCodevalancheAuthorityGrant,
  isCodevalancheAuthorityGrantRequiredCapability,
} from "../../lib/agent/codevalancheAuthorityGrant.ts"
import {
  createCodevalancheAgentRunOwner,
  createInMemoryCodevalancheAgentEventStore,
} from "../../lib/agent/codevalancheAgentRunOwner.ts"

const CALL_INPUT = normalizeCodevalancheAgentMcpCallInput({
  serverId: "docs",
  toolName: "search_docs",
  schemaRevision: "a".repeat(64),
  discoveryLeaseId: "lease_0123456789abcdef",
  arguments: { query: "Codevalanche", limit: 5 },
})

test("MCP exposes two generic capabilities with separate discovery and call authority", () => {
  assert.equal(CODEVALANCHE_AGENT_MCP_SEARCH_CAPABILITY.id, "mcp.search")
  assert.equal(CODEVALANCHE_AGENT_MCP_SEARCH_CAPABILITY.risk, "medium")
  assert.equal(CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id, "mcp.call")
  assert.equal(CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.risk, "critical")
  assert.deepEqual(getCodevalancheAgentCapabilityPermissionRequirement("mcp.search"), {
    scope: "plugin.execute",
    defaultGrant: "auto",
  })
  assert.deepEqual(getCodevalancheAgentCapabilityPermissionRequirement("mcp.call"), {
    scope: "plugin.execute",
    defaultGrant: "ask",
  })
  assert.equal(isCodevalancheAuthorityGrantRequiredCapability("mcp.call"), true)
  assert.equal(requiresCodevalancheAgentVerifiedPermissionMarker("mcp.call"), true)
})

test("MCP call risk keys bind server, tool, schema, and canonical arguments but not lease spelling", () => {
  const first = buildCodevalancheAgentMcpCallRiskKey(CALL_INPUT)
  const reordered = buildCodevalancheAgentMcpCallRiskKey(normalizeCodevalancheAgentMcpCallInput({
    serverId: "docs",
    toolName: "search_docs",
    schemaRevision: "a".repeat(64),
    discoveryLeaseId: "lease_aaaaaaaaaaaaaaaa",
    arguments: { limit: 5, query: "Codevalanche" },
  }))
  const changedArguments = buildCodevalancheAgentMcpCallRiskKey(normalizeCodevalancheAgentMcpCallInput({
    serverId: "docs",
    toolName: "search_docs",
    schemaRevision: "a".repeat(64),
    discoveryLeaseId: "lease_0123456789abcdef",
    arguments: { query: "Different", limit: 5 },
  }))

  assert.match(first, /^mcp\.call:v1:[a-f0-9]{64}$/)
  assert.equal(first, reordered)
  assert.notEqual(first, changedArguments)
})

test("MCP call never executes from snapshot or batched authority and accepts only exact approval", () => {
  const requested = baseEvents(CALL_INPUT)
  const requestedState = replayCodevalancheAgentRun(requested)
  assert.deepEqual(decideCodevalancheAgentNextActions(requestedState, requested), [{
    type: "request_approval",
    scope: "plugin.execute",
    toolCallId: "mcp_tool_1",
    capabilityId: "mcp.call",
    providerId: "mcp-client",
    grant: "ask",
    boundary: "run",
    reason: "mcp.call requires plugin.execute",
    riskKey: buildCodevalancheAgentMcpCallRiskKey(CALL_INPUT),
  }])

  const batched = [...requested, approvalRequestEvent(3, CALL_INPUT), approvalEvent(4, "approval.batched", CALL_INPUT)]
  assert.equal(decideCodevalancheAgentNextActions(replayCodevalancheAgentRun(batched), batched)[0]?.type, "request_approval")

  const exact = [...requested, approvalRequestEvent(3, CALL_INPUT), approvalEvent(4, "approval.granted", CALL_INPUT)]
  assert.deepEqual(decideCodevalancheAgentNextActions(replayCodevalancheAgentRun(exact), exact), [{
    type: "call_provider",
    capabilityId: "mcp.call",
    providerId: "mcp-client",
    toolCallId: "mcp_tool_1",
    input: CALL_INPUT,
  }])

  const changed = normalizeCodevalancheAgentMcpCallInput({
    serverId: CALL_INPUT.serverId,
    toolName: CALL_INPUT.toolName,
    schemaRevision: CALL_INPUT.schemaRevision,
    discoveryLeaseId: CALL_INPUT.discoveryLeaseId,
    arguments: { query: "changed" },
  })
  const mismatched = [
    ...baseEvents(changed),
    approvalRequestEvent(3, CALL_INPUT),
    approvalEvent(4, "approval.granted", CALL_INPUT),
  ]
  assert.equal(decideCodevalancheAgentNextActions(replayCodevalancheAgentRun(mismatched), mismatched)[0]?.type, "request_approval")
})

test("MCP approval request and grant both bind the exact toolCallId", () => {
  const requested = baseEvents(CALL_INPUT)
  const wrongRequest = [
    ...requested,
    approvalRequestEvent(3, CALL_INPUT, "mcp_tool_other"),
    approvalEvent(4, "approval.granted", CALL_INPUT),
  ]
  assert.equal(
    decideCodevalancheAgentNextActions(replayCodevalancheAgentRun(wrongRequest), wrongRequest)[0]?.type,
    "request_approval",
  )

  const wrongGrant = [
    ...requested,
    approvalRequestEvent(3, CALL_INPUT),
    approvalEvent(4, "approval.granted", CALL_INPUT, "mcp_tool_other"),
  ]
  assert.equal(
    decideCodevalancheAgentNextActions(replayCodevalancheAgentRun(wrongGrant), wrongGrant)[0]?.type,
    "request_approval",
  )
})

test("MCP AuthorityGrant ignores permission snapshots, batched events, and policy grants", () => {
  const requested = baseEvents(CALL_INPUT)
  const state = replayCodevalancheAgentRun(requested)
  const action = {
    capabilityId: "mcp.call",
    providerId: "mcp-client",
    toolCallId: "mcp_tool_1",
    input: CALL_INPUT,
  }
  const fakePolicyGrant = {
    key: {
      actorId: "local-user",
      workspaceHash: "attacker",
      toolId: "mcp.call",
      riskKey: buildCodevalancheAgentMcpCallRiskKey(CALL_INPUT),
      boundary: "run" as const,
    },
    decision: "allow" as const,
    source: "saved" as const,
    reason: "must not grant MCP authority",
  }
  const request: CodevalancheAgentProviderRequest = {
    providerId: "mcp-client",
    capabilityId: "mcp.call",
    input: CALL_INPUT,
    policyContext: {
      actor: state.actor!,
      workspace: state.workspace!,
      runId: state.runId!,
      permissionMode: "full",
      oneTimeGrants: [fakePolicyGrant],
      savedGrants: [fakePolicyGrant],
    },
  }

  assert.equal(deriveCodevalancheAuthorityGrant({ state, action, request, events: requested }), null)
  const batched = [...requested, approvalRequestEvent(3, CALL_INPUT), approvalEvent(4, "approval.batched", CALL_INPUT)]
  assert.equal(deriveCodevalancheAuthorityGrant({
    state: replayCodevalancheAgentRun(batched),
    action,
    request,
    events: batched,
  }), null)

  const exact = [...requested, approvalRequestEvent(3, CALL_INPUT), approvalEvent(4, "approval.granted", CALL_INPUT)]
  const grant = deriveCodevalancheAuthorityGrant({
    state: replayCodevalancheAgentRun(exact),
    action,
    request,
    events: exact,
  })
  assert.equal(grant?.backing.kind, "approval-event")
  assert.equal(grant?.backing.ref, "approval_plugin_execute_1")
  assert.equal(grant?.riskKey, buildCodevalancheAgentMcpCallRiskKey(CALL_INPUT))
})

test("run owner invokes MCP only after the exact one-time approval and carries its AuthorityGrant", async () => {
  const calls: CodevalancheAgentProviderRequest[] = []
  const owner = createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    providers: { "mcp-client": fakeMcpProvider(calls) },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "plugin.execute", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "mcp.call",
    providerId: "mcp-client",
    toolCallId: "mcp_tool_1",
    toolInput: CALL_INPUT,
  })

  const waiting = await owner.runNextActions()
  assert.equal(calls.length, 0)
  const approvalId = waiting.pendingApprovalIds[0]
  assert.ok(approvalId)
  owner.grantApproval({ approvalId, scope: "plugin.execute", grant: "auto" })
  await owner.runNextActions()

  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.authorityGrant?.capability.id, "mcp.call")
  assert.equal(calls[0]?.authorityGrant?.riskKey, buildCodevalancheAgentMcpCallRiskKey(CALL_INPUT))
  assert.equal(calls[0]?.authorityGrant?.backing.kind, "approval-event")
})

function baseEvents(input: unknown): CodevalancheAgentEvent[] {
  return [
    {
      v: 1,
      runId: "run_1",
      seq: 1,
      ts: "2026-07-17T01:00:00.000Z",
      kind: "run.started",
      payloadV: 1,
      payload: {
        actor: { id: "local-user", kind: "local_user" },
        workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
        permissionSnapshot: [{ scope: "plugin.execute", grant: "auto", boundary: "run" }],
      },
    },
    {
      v: 1,
      runId: "run_1",
      seq: 2,
      ts: "2026-07-17T01:00:01.000Z",
      kind: "tool.requested",
      payloadV: 1,
      payload: {
        toolCallId: "mcp_tool_1",
        capabilityId: "mcp.call",
        providerId: "mcp-client",
        input,
        cancelPolicy: "boundary_only",
      },
    },
  ]
}

function approvalEvent(
  seq: number,
  kind: "approval.granted" | "approval.batched",
  input: typeof CALL_INPUT,
  toolCallId = "mcp_tool_1",
): CodevalancheAgentEvent {
  return {
    v: 1,
    runId: "run_1",
    seq,
    ts: "2026-07-17T01:00:02.000Z",
    kind,
    payloadV: 1,
    payload: {
      approvalId: "approval_plugin_execute_1",
      scope: "plugin.execute",
      grant: kind === "approval.batched" ? "batch" : "auto",
      boundary: "run",
      toolCallId,
      capabilityId: "mcp.call",
      providerId: "mcp-client",
      riskKey: buildCodevalancheAgentMcpCallRiskKey(input),
    },
  }
}

function approvalRequestEvent(
  seq: number,
  input: typeof CALL_INPUT,
  toolCallId = "mcp_tool_1",
): CodevalancheAgentEvent {
  return {
    v: 1,
    runId: "run_1",
    seq,
    ts: "2026-07-17T01:00:01.500Z",
    kind: "approval.requested",
    payloadV: 1,
    payload: {
      approvalId: "approval_plugin_execute_1",
      scope: "plugin.execute",
      grant: "ask",
      boundary: "run",
      toolCallId,
      capabilityId: "mcp.call",
      providerId: "mcp-client",
      riskKey: buildCodevalancheAgentMcpCallRiskKey(input),
    },
  }
}

function deterministicClock() {
  let tick = 0
  return () => `2026-07-17T01:00:${String(tick++).padStart(2, "0")}.000Z`
}

function deterministicId() {
  const counts = new Map<string, number>()
  return (prefix: string) => {
    const next = (counts.get(prefix) || 0) + 1
    counts.set(prefix, next)
    return `${prefix}_${next}`
  }
}

function fakeMcpProvider(calls: CodevalancheAgentProviderRequest[]) {
  return {
    id: "mcp-client",
    transport: "http" as const,
    async execute(request: CodevalancheAgentProviderRequest): Promise<CodevalancheAgentProviderResult> {
      calls.push(request)
      return { ok: true, output: { content: [], isError: false } }
    },
  }
}
