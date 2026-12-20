import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

import {
  CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY,
  buildCodevalancheAgentTerminalExecRiskKey,
  replayCodevalancheAgentRun,
  validateCodevalancheAgentEventLog,
  type CodevalancheAgentEvent,
  type CodevalancheAgentProviderRequest,
  type CodevalancheAgentProviderResult,
} from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  buildCodevalancheAgentFsWriteFileSerializedRequest,
  buildCodevalancheAgentTerminalExecSerializedRequest,
  createCodevalancheAgentRunOwner,
  createFakeCodevalancheAgentFsWriteFileProvider,
  createFakeCodevalancheAgentTerminalExecProvider,
  createInMemoryCodevalancheAgentEventStore,
  sanitizeCodevalancheAgentSnapshotForJson,
} from "../lib/agent/codevalancheAgentRunOwner.ts"

test("run owner keeps exact fake-provider and request-builder exports after extraction", async () => {
  const leaf = await import("../lib/agent/codevalancheAgentRunOwnerFakeProviders.ts").catch(() => null)
  assert.ok(leaf, "fake-provider leaf is missing")
  assert.equal(leaf.createFakeCodevalancheAgentFsWriteFileProvider, createFakeCodevalancheAgentFsWriteFileProvider)
  assert.equal(leaf.createFakeCodevalancheAgentTerminalExecProvider, createFakeCodevalancheAgentTerminalExecProvider)
  assert.equal(leaf.buildCodevalancheAgentFsWriteFileSerializedRequest, buildCodevalancheAgentFsWriteFileSerializedRequest)
  assert.equal(leaf.buildCodevalancheAgentTerminalExecSerializedRequest, buildCodevalancheAgentTerminalExecSerializedRequest)
})

test("run owner reexports the same in-memory event store after extraction", async () => {
  const leaf = await import("../lib/agent/codevalancheAgentRunOwnerInMemoryStore.ts").catch(() => null)
  assert.ok(leaf, "in-memory event-store leaf is missing")
  assert.equal(leaf.createInMemoryCodevalancheAgentEventStore, createInMemoryCodevalancheAgentEventStore)
})

test("run owner module stays within 1500 physical lines", async () => {
  const source = await readFile(new URL("../lib/agent/codevalancheAgentRunOwner.ts", import.meta.url), "utf8")
  const lines = source.trimEnd().split(/\r?\n/u).length
  assert.ok(lines <= 1_500, `run owner has ${lines} physical lines`)
})

function deterministicClock() {
  let tick = 0
  return () => `2026-06-03T10:00:${String(tick++).padStart(2, "0")}.000Z`
}

function deterministicId() {
  const counts = new Map<string, number>()
  return (prefix: string) => {
    const next = (counts.get(prefix) || 0) + 1
    counts.set(prefix, next)
    return `${prefix}_${next}`
  }
}

function createOwner(input: {
  providerCalls?: { count: number; requests: CodevalancheAgentProviderRequest[] }
  files?: Record<string, string>
  goal?: {
    id: string
    objective: string
    conversationId: string
    statusAtStart: "active"
    evidencePolicyVersion: 1
  }
} = {}) {
  const providerCalls = input.providerCalls || { count: 0, requests: [] }
  const provider = createFakeCodevalancheAgentFsWriteFileProvider({
    id: "local-fs",
    transport: "in_process",
    files: input.files,
  })
  const wrappedProvider = {
    ...provider,
    async execute(request: CodevalancheAgentProviderRequest) {
      providerCalls.count++
      providerCalls.requests.push(request)
      return provider.execute(request)
    },
  }
  const store = createInMemoryCodevalancheAgentEventStore()
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: { "local-fs": wrappedProvider },
    now: deterministicClock(),
    newId: deterministicId(),
  })

  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    goal: input.goal,
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })

  return { owner, provider, providerCalls }
}

test("fs.write_file capability is high risk and reversible", () => {
  assert.equal(CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id, "fs.write_file")
  assert.equal(CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.risk, "high")
  assert.deepEqual(CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.requires, ["fs.write"])
  assert.equal(CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.cancelPolicy, "reversible")
})

test("terminal.exec capability is critical and non-cancelable after start", () => {
  assert.equal(CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id, "terminal.exec")
  assert.equal(CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.risk, "critical")
  assert.deepEqual(CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.requires, ["terminal.exec"])
  assert.equal(CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.cancelPolicy, "non_cancelable_after_start")
})

test("write without approval appends approval.requested and does not call provider", async () => {
  const providerCalls = { count: 0, requests: [] as CodevalancheAgentProviderRequest[] }
  const { owner } = createOwner({ providerCalls })

  owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "tool_1",
    toolInput: { relativePath: "app/page.tsx", content: "new" },
    cancelPolicy: "reversible",
  })
  const state = await owner.runNextActions()
  const events = owner.events()

  assert.equal(providerCalls.count, 0)
  assert.equal(state.status, "waiting_approval")
  assert.equal(events.map((event) => event.kind).join(","), "run.started,tool.requested,approval.requested")
  assert.deepEqual(events.map((event) => event.seq), [1, 2, 3])
})

test("approval granted changes effective permissions but preserves permissionSnapshot", async () => {
  const { owner } = createOwner()
  owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "tool_1",
    toolInput: { relativePath: "app/page.tsx", content: "new" },
    cancelPolicy: "reversible",
  })
  await owner.runNextActions()
  const approval = owner.events().find((event) => event.kind === "approval.requested")
  assert.ok(approval)

  const state = owner.grantApproval({
    approvalId: (approval.payload as { approvalId: string }).approvalId,
    scope: "fs.write",
    grant: "auto",
  })

  assert.deepEqual(state.permissionSnapshot, [{ scope: "fs.read", grant: "auto", boundary: "run" }])
  assert.ok(state.effectivePermissions.some((permission) => permission.scope === "fs.write" && permission.grant === "auto"))
})

test("approval decisions reject an identity that is not pending before append", () => {
  const { owner } = createOwner()

  assert.throws(
    () => owner.grantApproval({ approvalId: "approval_missing", scope: "fs.write", grant: "auto" }),
    /codevalanche_agent_approval_not_pending/,
  )
  assert.throws(
    () => owner.rejectApproval({ approvalId: "approval_missing", scope: "fs.write" }),
    /codevalanche_agent_approval_not_pending/,
  )
})

test("approval decisions require the exact scope of the pending request before append", async () => {
  const { owner } = createOwner()
  owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "tool_scope_match",
    toolInput: { relativePath: "app/page.tsx", content: "new" },
    cancelPolicy: "reversible",
  })
  const waiting = await owner.runNextActions()
  const approvalId = waiting.pendingApprovalIds[0]
  assert.ok(approvalId)

  assert.throws(
    () => owner.grantApproval({ approvalId, scope: "terminal.exec", grant: "auto" }),
    /codevalanche_agent_approval_scope_mismatch/,
  )
  assert.deepEqual(owner.replay().pendingApprovalIds, [approvalId])
  assert.equal(owner.events().some((event) => event.kind === "approval.granted"), false)
})

test("claim waiver is appended, replayed, and validated as durable policy", () => {
  const { owner } = createOwner()

  const state = owner.recordClaimWaived({
    claimId: "verification_command",
    reason: "Operator accepted an external verification packet for this run.",
    actor: { id: "local-user", kind: "local_user" },
    createdAt: "2026-07-03T10:00:00.000Z",
  })
  const eventLog = owner.events()

  assert.equal(eventLog.at(-1)?.kind, "claim.waived")
  assert.equal(validateCodevalancheAgentEventLog(eventLog).ok, true)
  assert.equal(state.claimWaivers.length, 1)
  assert.equal(replayCodevalancheAgentRun(eventLog).claimWaivers[0]?.claimId, "verification_command")
})

test("approval rejection preserves requested tool metadata for event-log validation", async () => {
  const { owner } = createOwner()
  owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "tool_1",
    toolInput: { relativePath: "app/page.tsx", content: "new" },
    cancelPolicy: "reversible",
  })
  await owner.runNextActions()
  const approval = owner.events().find((event) => event.kind === "approval.requested")
  assert.ok(approval)
  const requestedPayload = approval.payload as {
    approvalId: string
    boundary: "run" | "workspace" | "provider" | "global"
    toolCallId: string
    capabilityId: string
    providerId: string
    riskKey?: string
  }

  owner.rejectApproval({
    approvalId: requestedPayload.approvalId,
    scope: "fs.write",
    reason: "denied",
  })

  const rejected = owner.events().find((event) => event.kind === "approval.rejected")
  assert.ok(rejected)
  assert.deepEqual(rejected.payload, {
    approvalId: requestedPayload.approvalId,
    scope: "fs.write",
    grant: "deny",
    boundary: requestedPayload.boundary,
    toolCallId: requestedPayload.toolCallId,
    capabilityId: requestedPayload.capabilityId,
    providerId: requestedPayload.providerId,
    riskKey: requestedPayload.riskKey,
    reason: "denied",
  })
  assert.deepEqual(owner.events().slice(-3).map((event) => event.kind), [
    "approval.rejected",
    "tool.failed",
    "run.failed",
  ])
  const terminalizedTool = owner.events().at(-2)?.payload as {
    toolCallId?: string
    error?: { code?: string }
  }
  assert.equal(terminalizedTool.toolCallId, "tool_1")
  assert.equal(terminalizedTool.error?.code, "run_failed_before_tool_start")
  assert.equal(owner.events().at(-1)?.kind, "run.failed")
  assert.equal((owner.events().at(-1)?.payload as { reason?: string }).reason, "approval_rejected:fs.write")
  assert.equal(validateCodevalancheAgentEventLog(owner.events()).ok, true)
})

test("batched fs.write approval does not allow a different write without action-bound riskKey", async () => {
  const providerCalls = { count: 0, requests: [] as CodevalancheAgentProviderRequest[] }
  const { owner } = createOwner({ providerCalls })

  owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "tool_1",
    toolInput: { relativePath: "app/page.tsx", content: "one" },
    cancelPolicy: "reversible",
  })
  await owner.runNextActions()
  const approval = owner.events().find((event) => event.kind === "approval.requested")
  assert.ok(approval)
  owner.grantApproval({
    approvalId: (approval.payload as { approvalId: string }).approvalId,
    scope: "fs.write",
    grant: "batch",
    batched: true,
  })
  await owner.runNextActions()

  owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "tool_2",
    toolInput: { relativePath: "app/other.tsx", content: "two" },
    cancelPolicy: "reversible",
  })
  await owner.runNextActions()

  assert.equal(providerCalls.count, 1)
  assert.deepEqual(providerCalls.requests.map((request) => request.verifiedPermission), [
    { verified: true, capabilityId: "fs.write_file", scopes: ["fs.write"] },
  ])
  assert.equal(owner.events().filter((event) => event.kind === "approval.requested").length, 1)
  const secondToolCall = owner.replay().toolCalls.find((toolCall) => toolCall.toolCallId === "tool_2")
  assert.equal(secondToolCall?.status, "failed")
  assert.equal(secondToolCall?.error?.code, "fs_write_requires_approval")
})

test("local and remote fake providers use the same serialized fs.write_file request", async () => {
  const local = createFakeCodevalancheAgentFsWriteFileProvider({ id: "local-fs", transport: "in_process" })
  const remote = createFakeCodevalancheAgentFsWriteFileProvider({ id: "remote-fs", transport: "websocket" })
  const input = { relativePath: "app/page.tsx", content: "same", encoding: "utf8" as const }
  const localRequest = buildCodevalancheAgentFsWriteFileSerializedRequest("local-fs", input)
  const remoteRequest = buildCodevalancheAgentFsWriteFileSerializedRequest("remote-fs", input)

  assert.equal(local.transport, "in_process")
  assert.equal(remote.transport, "websocket")
  assert.equal(localRequest.capabilityId, remoteRequest.capabilityId)
  assert.deepEqual(localRequest.input, remoteRequest.input)

  const localResult = await local.execute(localRequest)
  const remoteResult = await remote.execute(remoteRequest)
  assert.deepEqual(localResult, remoteResult)
})

test("run owner appends provider result with contiguous seq and snapshot metadata", async () => {
  const { owner } = createOwner({ files: { "app/page.tsx": "old content" } })
  owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "tool_1",
    toolInput: { relativePath: "app/page.tsx", content: "new content" },
    cancelPolicy: "reversible",
  })
  await owner.runNextActions()
  const approval = owner.events().find((event) => event.kind === "approval.requested")
  assert.ok(approval)
  owner.grantApproval({
    approvalId: (approval.payload as { approvalId: string }).approvalId,
    scope: "fs.write",
    grant: "batch",
    batched: true,
  })
  const state = await owner.runNextActions()
  const events = owner.events()
  const resolved = events.find((event) => event.kind === "tool.resolved")
  assert.ok(resolved)
  const output = (resolved.payload as { output: { snapshot: { previousContent: string; existed: boolean } } }).output

  assert.deepEqual(events.map((event) => event.seq), [1, 2, 3, 4, 5, 6])
  assert.deepEqual(
    events.map((event) => event.kind),
    ["run.started", "tool.requested", "approval.requested", "approval.batched", "tool.started", "tool.resolved"],
  )
  assert.equal(state.toolCalls[0]?.status, "resolved")
  assert.equal(output.snapshot.existed, true)
  assert.equal(output.snapshot.previousContent, "old content")
})

test("run owner forwards its authoritative goal to provider requests", async () => {
  const providerCalls = { count: 0, requests: [] as CodevalancheAgentProviderRequest[] }
  const goal = {
    id: "goal_provider_correlation",
    objective: "Correlate native children",
    conversationId: "conversation_1",
    statusAtStart: "active" as const,
    evidencePolicyVersion: 1 as const,
  }
  const { owner } = createOwner({ providerCalls, goal })
  owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "tool_goal_1",
    toolInput: { relativePath: "app/page.tsx", content: "new" },
    cancelPolicy: "reversible",
  })
  await owner.runNextActions()
  const approval = owner.events().find((event) => event.kind === "approval.requested")
  assert.ok(approval)
  owner.grantApproval({
    approvalId: (approval.payload as { approvalId: string }).approvalId,
    scope: "fs.write",
    grant: "batch",
    batched: true,
  })
  await owner.runNextActions()

  assert.equal(providerCalls.count, 1)
  assert.deepEqual(providerCalls.requests[0]?.goal, goal)
})

test("run owner claims non-streaming tool before provider execution to prevent duplicate concurrent calls", async () => {
  let resolveProvider: ((result: CodevalancheAgentProviderResult) => void) | undefined
  const providerCalls = { count: 0, requests: [] as CodevalancheAgentProviderRequest[] }
  const store = createInMemoryCodevalancheAgentEventStore()
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: {
      "slow-fs": {
        id: "slow-fs",
        transport: "in_process",
        execute(request) {
          providerCalls.count++
          providerCalls.requests.push(request)
          return new Promise<CodevalancheAgentProviderResult>((resolve) => {
            resolveProvider = resolve
          })
        },
      },
    },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "slow-fs",
    toolCallId: "tool_1",
    toolInput: { relativePath: "app/page.tsx", content: "new" },
    cancelPolicy: "reversible",
  })
  await owner.runNextActions()
  const approval = owner.events().find((event) => event.kind === "approval.requested")
  assert.ok(approval)
  owner.grantApproval({
    approvalId: (approval.payload as { approvalId: string }).approvalId,
    scope: "fs.write",
    grant: "batch",
    batched: true,
  })

  const firstRun = owner.runNextActions()
  const secondRun = owner.runNextActions()
  await secondRun

  assert.equal(providerCalls.count, 1)
  assert.equal(owner.events().filter((event) => event.kind === "tool.started").length, 1)
  assert.equal(owner.replay().toolCalls[0]?.status, "running")
  assert.ok(resolveProvider)
  resolveProvider({
    ok: true,
    output: {
      relativePath: "app/page.tsx",
      bytesWritten: 3,
      encoding: "utf8",
      snapshot: { relativePath: "app/page.tsx", existed: false, encoding: "utf8" },
    },
  })
  await firstRun

  assert.equal(owner.events().filter((event) => event.kind === "tool.resolved").length, 1)
  assert.equal(owner.replay().toolCalls[0]?.status, "resolved")
})

test("run owner stores redacted fs.write_file snapshot metadata", async () => {
  const { owner } = createOwner({ files: { ".env.local": "OPENAI_API_KEY=sk-secret GH_TOKEN=ghp-secret" } })
  owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "tool_1",
    toolInput: { relativePath: ".env.local", content: "OPENAI_API_KEY=sk-next" },
    cancelPolicy: "reversible",
  })
  await owner.runNextActions()
  const approval = owner.events().find((event) => event.kind === "approval.requested")
  assert.ok(approval)
  owner.grantApproval({
    approvalId: (approval.payload as { approvalId: string }).approvalId,
    scope: "fs.write",
    grant: "batch",
    batched: true,
  })
  await owner.runNextActions()

  const resolved = owner.events().find((event) => event.kind === "tool.resolved")
  assert.ok(resolved)
  const json = JSON.stringify(resolved)
  assert.equal(json.includes("sk-secret"), false)
  assert.equal(json.includes("ghp-secret"), false)
  assert.ok(json.includes("***REDACTED***"))
})

test("replay of write event log does not call provider", async () => {
  const providerCalls = { count: 0, requests: [] as CodevalancheAgentProviderRequest[] }
  const { owner } = createOwner({ providerCalls })
  owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "tool_1",
    toolInput: { relativePath: "app/page.tsx", content: "new" },
    cancelPolicy: "reversible",
  })
  await owner.runNextActions()
  const approval = owner.events().find((event) => event.kind === "approval.requested")
  assert.ok(approval)
  owner.grantApproval({
    approvalId: (approval.payload as { approvalId: string }).approvalId,
    scope: "fs.write",
    grant: "batch",
    batched: true,
  })
  await owner.runNextActions()
  assert.equal(providerCalls.count, 1)

  providerCalls.count = 0
  const replayed = replayCodevalancheAgentRun(owner.events())
  assert.equal(providerCalls.count, 0)
  assert.equal(replayed.toolCalls[0]?.status, "resolved")
})

test("cancel request terminalizes at every safe boundary, including after a resolved reversible write", async () => {
  const before = createOwner()
  before.owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "tool_1",
    toolInput: { relativePath: "app/page.tsx", content: "new" },
    cancelPolicy: "reversible",
  })
  const beforeState = before.owner.requestCancel({ reason: "user" })
  assert.equal(beforeState.status, "cancelled")
  assert.deepEqual(before.owner.events().slice(-3).map((event) => event.kind), [
    "run.cancel.requested",
    "tool.failed",
    "run.cancelled",
  ])
  const cancelledTool = before.owner.events().at(-2)?.payload as {
    toolCallId?: string
    error?: { code?: string }
  }
  assert.equal(cancelledTool.toolCallId, "tool_1")
  assert.equal(cancelledTool.error?.code, "run_cancelled_before_tool_start")
  assert.equal(validateCodevalancheAgentEventLog(before.owner.events()).ok, true)

  const after = createOwner()
  after.owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "tool_1",
    toolInput: { relativePath: "app/page.tsx", content: "new" },
    cancelPolicy: "reversible",
  })
  await after.owner.runNextActions()
  const approval = after.owner.events().find((event) => event.kind === "approval.requested")
  assert.ok(approval)
  after.owner.grantApproval({
    approvalId: (approval.payload as { approvalId: string }).approvalId,
    scope: "fs.write",
    grant: "batch",
    batched: true,
  })
  await after.owner.runNextActions()
  const afterState = after.owner.requestCancel({ autoCancelIfSafe: true })
  assert.equal(afterState.status, "cancelled")
  assert.equal(after.owner.events().at(-1)?.kind, "run.cancelled")
})

test("reversible in-flight work is accounted before cancellation reaches its terminal boundary", async () => {
  let resolveProvider: ((result: CodevalancheAgentProviderResult) => void) | undefined
  const store = createInMemoryCodevalancheAgentEventStore()
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: {
      "slow-fs": {
        id: "slow-fs",
        transport: "in_process",
        execute() {
          return new Promise<CodevalancheAgentProviderResult>((resolve) => {
            resolveProvider = resolve
          })
        },
      },
    },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "slow-fs",
    toolCallId: "tool_1",
    toolInput: { relativePath: "app/page.tsx", content: "new" },
    cancelPolicy: "reversible",
  })
  await owner.runNextActions()
  const approval = owner.events().find((event) => event.kind === "approval.requested")
  assert.ok(approval)
  owner.grantApproval({
    approvalId: (approval.payload as { approvalId: string }).approvalId,
    scope: "fs.write",
    grant: "batch",
    batched: true,
  })

  const running = owner.runNextActions()
  const requested = owner.requestCancel({ autoCancelIfSafe: true })
  assert.equal(requested.status, "cancel_requested")
  assert.equal(owner.events().some((event) => event.kind === "run.cancelled"), false)
  assert.ok(resolveProvider)
  resolveProvider({
    ok: true,
    output: {
      relativePath: "app/page.tsx",
      bytesWritten: 3,
      encoding: "utf8",
      snapshot: { relativePath: "app/page.tsx", existed: false, encoding: "utf8" },
    },
  })
  await running

  assert.deepEqual(owner.events().slice(-2).map((event) => event.kind), ["tool.resolved", "run.cancelled"])
  assert.equal(owner.events().some((event) => event.kind === "tool.resolved"), true)
  assert.equal(owner.replay().status, "cancelled")
})

test("boundary-only in-flight provider output is accounted before cancellation", async () => {
  let resolveProvider: ((result: CodevalancheAgentProviderResult) => void) | undefined
  const owner = createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    providers: {
      "slow-read": {
        id: "slow-read",
        transport: "in_process",
        execute() {
          return new Promise<CodevalancheAgentProviderResult>((resolve) => {
            resolveProvider = resolve
          })
        },
      },
    },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "fs.read_file",
    providerId: "slow-read",
    toolCallId: "read_1",
    toolInput: { relativePath: "app/page.tsx", encoding: "utf8" },
    cancelPolicy: "boundary_only",
  })

  const running = owner.runNextActions()
  const requested = owner.requestCancel({ autoCancelIfSafe: true })
  assert.equal(requested.status, "cancel_requested")
  assert.ok(resolveProvider)
  resolveProvider({
    ok: true,
    output: { relativePath: "app/page.tsx", content: "export default null", encoding: "utf8" },
  })
  await running

  assert.deepEqual(owner.events().slice(-2).map((event) => event.kind), ["tool.resolved", "run.cancelled"])
  assert.equal(owner.replay().status, "cancelled")
})

test("cancel or failure during the first provider call prevents later precomputed actions", async () => {
  let resolveFirst: ((result: CodevalancheAgentProviderResult) => void) | undefined
  const calls: string[] = []
  const createTwoToolOwner = (firstResult: "slow_success" | "slow_failure" | "failure") => {
    const owner = createCodevalancheAgentRunOwner({
      store: createInMemoryCodevalancheAgentEventStore(),
      providers: {
        reads: {
          id: "reads",
          transport: "in_process",
          execute(request) {
            const toolCallId = request.input && typeof request.input === "object"
              ? String((request.input as { relativePath?: unknown }).relativePath || "")
              : ""
            calls.push(toolCallId)
            if (toolCallId === "first" && firstResult !== "failure") {
              return new Promise<CodevalancheAgentProviderResult>((resolve) => {
                resolveFirst = resolve
              })
            }
            if (toolCallId === "first") {
              return Promise.resolve({ ok: false, error: { code: "first_failed", message: "first failed" } })
            }
            return Promise.resolve({
              ok: true,
              output: { relativePath: toolCallId, content: "second", encoding: "utf8" },
            })
          },
        },
      },
      now: deterministicClock(),
      newId: deterministicId(),
    })
    owner.startRun({
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
      permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
    })
    for (const relativePath of firstResult === "slow_failure" ? ["first"] : ["first", "second"]) {
      owner.requestTool({
        capabilityId: "fs.read_file",
        providerId: "reads",
        toolCallId: `read_${relativePath}`,
        toolInput: { relativePath, encoding: "utf8" },
        cancelPolicy: "boundary_only",
      })
    }
    return owner
  }

  const cancelledOwner = createTwoToolOwner("slow_success")
  const running = cancelledOwner.runNextActions()
  cancelledOwner.requestCancel({ autoCancelIfSafe: true })
  assert.ok(resolveFirst)
  resolveFirst({ ok: true, output: { relativePath: "first", content: "first", encoding: "utf8" } })
  await running
  assert.deepEqual(calls, ["first"])
  assert.equal(cancelledOwner.replay().status, "cancelled")

  const cancelledFailureOwner = createTwoToolOwner("slow_failure")
  const failing = cancelledFailureOwner.runNextActions()
  cancelledFailureOwner.requestCancel({ autoCancelIfSafe: true })
  assert.ok(resolveFirst)
  resolveFirst({ ok: false, error: { code: "first_failed", message: "first failed" } })
  await failing
  const cancelledFailureKinds = cancelledFailureOwner.events().map((event) => event.kind)
  assert.deepEqual(cancelledFailureKinds.slice(-3), ["run.cancel.requested", "tool.failed", "run.cancelled"])
  assert.equal(cancelledFailureKinds.filter((kind) => kind === "run.cancelled").length, 1)
  assert.equal(cancelledFailureKinds.some((kind) => kind === "run.failed" || kind === "tool.resolved"), false)

  calls.length = 0
  const failedOwner = createTwoToolOwner("failure")
  await failedOwner.runNextActions()
  assert.deepEqual(calls, ["first"])
  assert.deepEqual(failedOwner.events().slice(-2).map((event) => event.kind), ["tool.failed", "run.failed"])
  assert.equal(failedOwner.replay().status, "failed")
})

test("finishRun rejects cancellation-first and every pending action or provider", async () => {
  const pendingAction = createOwner().owner
  pendingAction.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "write_pending",
    toolInput: { relativePath: "app/page.tsx", content: "new" },
  })
  assert.throws(() => pendingAction.finishRun(), /run_has_pending_actions/)
  assert.equal(pendingAction.events().some((event) => event.kind === "run.finished"), false)
  await pendingAction.runNextActions()
  assert.equal(pendingAction.replay().status, "waiting_approval")
  assert.throws(() => pendingAction.finishRun(), /run_has_pending_actions/)

  let resolveProvider: ((result: CodevalancheAgentProviderResult) => void) | undefined
  const pendingProvider = createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    providers: {
      read: {
        id: "read",
        transport: "in_process",
        execute() {
          return new Promise<CodevalancheAgentProviderResult>((resolve) => {
            resolveProvider = resolve
          })
        },
      },
    },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  pendingProvider.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  pendingProvider.requestTool({
    capabilityId: "fs.read_file",
    providerId: "read",
    toolCallId: "read_pending",
    toolInput: { relativePath: "app/page.tsx" },
  })
  const running = pendingProvider.runNextActions()
  assert.throws(() => pendingProvider.finishRun(), /run_has_pending_actions/)
  pendingProvider.requestCancel({ autoCancelIfSafe: true })
  assert.throws(() => pendingProvider.finishRun(), /run_cancel_requested/)
  assert.equal(pendingProvider.events().some((event) => event.kind === "run.finished"), false)
  assert.ok(resolveProvider)
  resolveProvider({ ok: true, output: { relativePath: "app/page.tsx", content: "ok", encoding: "utf8" } })
  await running
  assert.equal(pendingProvider.replay().status, "cancelled")
})

test("every owner-created failed projection is closed by a durable run.failed event", async () => {
  const owner = createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    providers: {},
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "fs.read_file",
    providerId: "missing-provider",
    toolCallId: "read_1",
    toolInput: { relativePath: "app/page.tsx" },
  })

  const state = await owner.runNextActions()
  assert.equal(state.status, "failed")
  assert.ok(state.finishedAt)
  assert.deepEqual(owner.events().slice(-2).map((event) => event.kind), ["tool.failed", "run.failed"])
  assert.equal((owner.events().at(-1)?.payload as { reason?: string }).reason, "provider_missing")
})

test("finishRun repairs an externally appended failed projection instead of overwriting it with success", () => {
  const store = createInMemoryCodevalancheAgentEventStore()
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: {},
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  store.append({
    v: 1,
    runId: "run_1",
    seq: 2,
    ts: "2026-06-03T10:00:01.000Z",
    kind: "tool.requested",
    payloadV: 1,
    payload: {
      toolCallId: "read_1",
      capabilityId: "fs.read_file",
      providerId: "missing",
      input: { relativePath: "app/page.tsx" },
      cancelPolicy: "boundary_only",
    },
  })
  store.append({
    v: 1,
    runId: "run_1",
    seq: 3,
    ts: "2026-06-03T10:00:02.000Z",
    kind: "tool.failed",
    payloadV: 1,
    payload: {
      toolCallId: "read_1",
      capabilityId: "fs.read_file",
      providerId: "missing",
      error: { code: "external_failure", message: "external failure" },
    },
  })

  assert.throws(() => owner.finishRun(), /run_terminal:run_1:run\.failed/)
  assert.equal(owner.events().at(-1)?.kind, "run.failed")
  assert.equal(owner.events().some((event) => event.kind === "run.finished"), false)
})

test("thrown provider exceptions become redacted tool.failed plus terminal run.failed", async () => {
  const owner = createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    providers: {
      throwing: {
        id: "throwing",
        transport: "in_process",
        async execute() {
          throw new Error("provider crashed with OPENAI_API_KEY=sk-secret")
        },
      },
    },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "fs.read_file",
    providerId: "throwing",
    toolCallId: "read_1",
    toolInput: { relativePath: "app/page.tsx" },
  })

  const state = await owner.runNextActions()
  assert.equal(state.status, "failed")
  assert.deepEqual(owner.events().slice(-2).map((event) => event.kind), ["tool.failed", "run.failed"])
  assert.equal(JSON.stringify(owner.events()).includes("sk-secret"), false)
  const failure = owner.events().at(-2)?.payload as { error?: { code?: string; message?: string } }
  assert.equal(failure.error?.code, "provider_execution_failed")
  assert.match(failure.error?.message || "", /REDACTED/)
})


test("resumeRun rejects every terminal run event", () => {
  const baseEvents = createOwner().owner.events()
  const cases: Array<{ kind: "run.finished" | "run.failed" | "run.cancelled"; events: CodevalancheAgentEvent[] }> = [
    {
      kind: "run.finished",
      events: [...baseEvents, {
        v: 1,
        runId: "run_1",
        seq: 2,
        ts: "2026-06-03T10:00:01.000Z",
        kind: "run.finished",
        payloadV: 1,
        payload: { reason: "done" },
      }],
    },
    {
      kind: "run.failed",
      events: [...baseEvents, {
        v: 1,
        runId: "run_1",
        seq: 2,
        ts: "2026-06-03T10:00:01.000Z",
        kind: "run.failed",
        payloadV: 1,
        payload: { reason: "provider_failed" },
      }],
    },
    {
      kind: "run.cancelled",
      events: [
        ...baseEvents,
        {
          v: 1,
          runId: "run_1",
          seq: 2,
          ts: "2026-06-03T10:00:01.000Z",
          kind: "run.cancel.requested",
          payloadV: 1,
          payload: { reason: "user" },
        },
        {
          v: 1,
          runId: "run_1",
          seq: 3,
          ts: "2026-06-03T10:00:02.000Z",
          kind: "run.cancelled",
          payloadV: 1,
          payload: { reason: "safe_boundary_reached" },
        },
      ],
    },
  ]

  for (const input of cases) {
    const owner = createCodevalancheAgentRunOwner({
      store: createInMemoryCodevalancheAgentEventStore(input.events),
      providers: {},
      now: deterministicClock(),
      newId: deterministicId(),
    })
    assert.throws(
      () => owner.resumeRun("run_1"),
      new RegExp(`run_terminal:run_1:${input.kind.replace(".", "\\.")}`),
    )
    assert.deepEqual(owner.events(), [])
  }
})

test("run owner rejects every mutation after a terminal run event", async () => {
  const { owner } = createOwner()
  owner.finishRun()
  const terminalEvents = owner.events()
  const expected = /run_terminal:run_1:run\.finished/
  const syncMutations: Array<() => unknown> = [
    () => owner.requestTool({
      capabilityId: "fs.read_file",
      providerId: "local-fs",
      toolCallId: "tool_after_terminal",
      toolInput: { relativePath: "app/page.tsx" },
    }),
    () => owner.grantApproval({ approvalId: "approval_after_terminal", scope: "fs.write" }),
    () => owner.rejectApproval({ approvalId: "approval_after_terminal", scope: "fs.write" }),
    () => owner.requestCancel({ reason: "too_late" }),
    () => owner.recordExternalDiffDecisionRequested({
      approvalId: "external_diff_after_terminal",
      toolCallId: "tool_after_terminal",
      artifactId: "artifact_after_terminal",
      decision: "reject",
      worktreePath: null,
      changedPaths: [],
      diffSha256: null,
    }),
    () => owner.recordExternalDiffDecided({
      approvalId: "external_diff_after_terminal",
      toolCallId: "tool_after_terminal",
      artifactId: "artifact_after_terminal",
      decision: "reject",
      worktreePath: null,
      changedPaths: [],
      diffSha256: null,
      result: "rejected",
      applied: false,
      disposedSandbox: true,
    }),
    () => owner.recordBudgetUpdated({
      budgetId: "tokens",
      metric: "tokens",
      current: 1,
      limit: 10,
      severity: "info",
    }),
    () => owner.recordEvidence({
      toolCallId: "tool_after_terminal",
      capabilityId: "fs.read_file",
      providerId: "local-fs",
      kind: "summary",
      content: "late evidence",
    }),
    () => owner.recordClaimWaived({
      claimId: "verification_command",
      reason: "late waiver",
      actor: { id: "local-user", kind: "local_user" },
      createdAt: "2026-06-03T10:00:02.000Z",
    }),
    () => owner.finishRun(),
  ]

  for (const mutate of syncMutations) assert.throws(mutate, expected)
  await assert.rejects(owner.runNextActions(), expected)
  assert.throws(() => owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [],
  }), /run_already_started/)
  assert.deepEqual(owner.events(), terminalEvents)
  assert.equal(owner.replay().status, "finished")
})

test("event store validates each run independently and rejects non-contiguous seq", () => {
  const store = createInMemoryCodevalancheAgentEventStore()
  const first: CodevalancheAgentEvent = {
    v: 1,
    runId: "run_1",
    seq: 1,
    ts: "2026-06-03T10:00:00.000Z",
    kind: "run.started",
    payloadV: 1,
    payload: {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
      permissionSnapshot: [],
    },
  }
  store.append(first)

  assert.throws(() => store.append({ ...first, seq: 3 }), /non_contiguous_seq/)
  store.append({ ...first, runId: "run_2", seq: 1 })
  assert.equal(store.list().length, 2)
  assert.equal(store.list("run_1").length, 1)
  assert.equal(store.list("run_2").length, 1)
  assert.equal(validateCodevalancheAgentEventLog([first, { ...first, runId: "run_2", seq: 2 }]).ok, false)
})

test("snapshot JSON sanitization redacts secret-like content", () => {
  const sanitized = sanitizeCodevalancheAgentSnapshotForJson({
    relativePath: ".env.local",
    existed: true,
    previousContent: "OPENAI_API_KEY=sk-secret GH_TOKEN=ghp-secret",
    encoding: "utf8",
  })

  const json = JSON.stringify(sanitized)
  assert.equal(json.includes("sk-secret"), false)
  assert.equal(json.includes("ghp-secret"), false)
  assert.ok(json.includes("***REDACTED***"))
})

test("terminal owner admission rejects a second requested terminal without appending", () => {
  const store = createInMemoryCodevalancheAgentEventStore()
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: {},
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [],
  })
  owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    toolCallId: "terminal_1",
    toolInput: { command: "npm test", cwd: "C:/repo", shell: "powershell" },
  })
  const eventsBeforeRefusal = owner.events()

  assert.throws(() => owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    toolCallId: "terminal_2",
    toolInput: { command: "npm run build", cwd: "C:/repo", shell: "powershell" },
  }), /terminal_session_busy/)
  assert.deepEqual(owner.events(), eventsBeforeRefusal)
})

test("terminal owner admission treats a waiting approval as busy without appending", async () => {
  const provider = createFakeCodevalancheAgentTerminalExecProvider({
    id: "local-terminal",
    transport: "in_process",
    stdout: ["ok\n"],
  })
  const owner = createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    providers: { "local-terminal": provider },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [],
  })
  owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    toolCallId: "terminal_1",
    toolInput: { command: "npm test", cwd: "C:/repo", shell: "powershell" },
  })
  const waiting = await owner.runNextActions()
  assert.equal(waiting.status, "waiting_approval")
  const eventsBeforeRefusal = owner.events()

  assert.throws(() => owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    toolCallId: "terminal_2",
    toolInput: { command: "npm run build", cwd: "C:/repo", shell: "powershell" },
  }), /terminal_session_busy/)
  assert.deepEqual(owner.events(), eventsBeforeRefusal)
})

test("terminal owner admission treats a running provider as busy without appending", async () => {
  const provider = createFakeCodevalancheAgentTerminalExecProvider({
    id: "local-terminal",
    transport: "in_process",
    stdout: ["ok\n"],
  })
  let markProviderEntered!: () => void
  const providerEntered = new Promise<void>((resolve) => {
    markProviderEntered = resolve
  })
  let releaseProvider!: () => void
  const providerRelease = new Promise<void>((resolve) => {
    releaseProvider = resolve
  })
  const owner = createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    providers: {
      "local-terminal": {
        ...provider,
        async executeStreaming(request, emit) {
          markProviderEntered()
          await providerRelease
          return provider.executeStreaming!(request, emit)
        },
      },
    },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "terminal.exec", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    toolCallId: "terminal_1",
    toolInput: { command: "npm test", cwd: "C:/repo", shell: "powershell" },
  })
  const execution = owner.runNextActions()
  await providerEntered
  assert.equal(owner.replay().toolCalls[0]?.status, "running")
  const eventsBeforeRefusal = owner.events()

  try {
    assert.throws(() => owner.requestTool({
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      toolCallId: "terminal_2",
      toolInput: { command: "npm run build", cwd: "C:/repo", shell: "powershell" },
    }), /terminal_session_busy/)
    assert.deepEqual(owner.events(), eventsBeforeRefusal)
  } finally {
    releaseProvider()
    await execution
  }
})

test("terminal owner admission allows a later terminal after settlement", async () => {
  const provider = createFakeCodevalancheAgentTerminalExecProvider({
    id: "local-terminal",
    transport: "in_process",
    stdout: ["ok\n"],
  })
  const owner = createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    providers: { "local-terminal": provider },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "terminal.exec", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    toolCallId: "terminal_1",
    toolInput: { command: "npm test", cwd: "C:/repo", shell: "powershell" },
  })
  const settled = await owner.runNextActions()
  assert.equal(settled.toolCalls[0]?.status, "resolved")

  owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    toolCallId: "terminal_2",
    toolInput: { command: "npm run build", cwd: "C:/repo", shell: "powershell" },
  })
  assert.equal(owner.replay().toolCalls.filter((toolCall) => toolCall.capabilityId === "terminal.exec").length, 2)
})

test("terminal owner admission does not narrow non-terminal tool requests", () => {
  const owner = createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    providers: {},
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [],
  })
  owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    toolCallId: "terminal_1",
    toolInput: { command: "npm test", cwd: "C:/repo", shell: "powershell" },
  })

  owner.requestTool({
    capabilityId: "fs.read_file",
    providerId: "local-fs",
    toolCallId: "read_1",
    toolInput: { path: "package.json" },
  })
  assert.deepEqual(owner.replay().toolCalls.map((toolCall) => toolCall.toolCallId), ["terminal_1", "read_1"])
})

test("terminal owner admission translates an exact durable sequence race only after refreshed busy truth", () => {
  const baseStore = createInMemoryCodevalancheAgentEventStore()
  let injectCompetingTerminal = false
  const store = {
    append(event: CodevalancheAgentEvent) {
      if (injectCompetingTerminal && event.kind === "tool.requested") {
        injectCompetingTerminal = false
        baseStore.append({
          ...event,
          payload: {
            ...(event.payload as Record<string, unknown>),
            toolCallId: "terminal_competing",
          },
        })
        throw new Error(`invalid_codevalanche_agent_event_log:non_contiguous_seq:${event.seq}`)
      }
      baseStore.append(event)
    },
    list(runId?: string) {
      return baseStore.list(runId)
    },
    listSince(runId: string, afterSeq: number) {
      return baseStore.listSince!(runId, afterSeq)
    },
  }
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: {},
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [],
  })
  injectCompetingTerminal = true

  assert.throws(() => owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    toolCallId: "terminal_loser",
    toolInput: { command: "npm test", cwd: "C:/repo", shell: "powershell" },
  }), /terminal_session_busy/)
  assert.deepEqual(owner.replay().toolCalls.map((toolCall) => toolCall.toolCallId), ["terminal_competing"])
})

test("terminal owner admission never masks an unrelated append failure as busy", () => {
  const baseStore = createInMemoryCodevalancheAgentEventStore()
  let failTerminalAppend = false
  const store = {
    append(event: CodevalancheAgentEvent) {
      if (failTerminalAppend && event.kind === "tool.requested") {
        throw new Error("codevalanche_agent_event_log_append_requires_audit")
      }
      baseStore.append(event)
    },
    list(runId?: string) {
      return baseStore.list(runId)
    },
    listSince(runId: string, afterSeq: number) {
      return baseStore.listSince!(runId, afterSeq)
    },
  }
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: {},
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [],
  })
  failTerminalAppend = true

  assert.throws(() => owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    toolCallId: "terminal_1",
    toolInput: { command: "npm test", cwd: "C:/repo", shell: "powershell" },
  }), /codevalanche_agent_event_log_append_requires_audit/)
  assert.equal(owner.replay().toolCalls.length, 0)
})

test("terminal.exec without approval appends approval.requested and does not start provider", async () => {
  const calls = { count: 0 }
  const provider = createFakeCodevalancheAgentTerminalExecProvider({
    id: "local-terminal",
    transport: "in_process",
    stdout: ["ok\n"],
  })
  const store = createInMemoryCodevalancheAgentEventStore()
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: {
      "local-terminal": {
        ...provider,
        async executeStreaming(request, emit) {
          calls.count++
          return provider.executeStreaming!(request, emit)
        },
      },
    },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [],
  })
  owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    toolCallId: "terminal_1",
    toolInput: { command: "npm run typecheck:v2", cwd: "C:/repo", shell: "powershell" },
  })

  const state = await owner.runNextActions()

  assert.equal(calls.count, 0)
  assert.equal(state.status, "waiting_approval")
  assert.equal(state.toolCalls[0]?.cancelPolicy, "non_cancelable_after_start")
  assert.equal(owner.events().filter((event) => event.kind === "approval.requested").length, 1)
})

test("terminal.exec full snapshot allows local commands and refuses outside deletion despite approval", async () => {
  const scenarios = [
    { command: "npm run build", cwd: "C:/repo", outside: false, approved: false },
    { command: "Remove-Item ./cleanup.txt", cwd: "C:/repo/subdir", outside: false, approved: false },
    { command: "Remove-Item ../cleanup.txt", cwd: "C:/repo", outside: true, approved: false },
    { command: "Remove-Item ./cleanup.txt", cwd: "C:/repo-sibling", outside: true, approved: true },
    { command: "Write-Output before\r\nRemove-Item ../cleanup.txt", cwd: "C:/repo", outside: true, approved: true },
    { command: "Write-Output 'before\nRemove-Item ../cleanup.txt'", cwd: "C:/repo", outside: false, approved: false },
  ]
  for (const { command, cwd, outside, approved } of scenarios) {
    let calls = 0
    const provider = createFakeCodevalancheAgentTerminalExecProvider({
      id: "local-terminal",
      transport: "in_process",
      stdout: ["ok\n"],
    })
    const store = createInMemoryCodevalancheAgentEventStore()
    const owner = createCodevalancheAgentRunOwner({
      store,
      providers: {
        "local-terminal": {
          ...provider,
          async executeStreaming(request, emit) {
            calls++
            return provider.executeStreaming!(request, emit)
          },
        },
      },
      now: deterministicClock(),
      newId: deterministicId(),
    })
    const workspaceRoot = "C:/repo"
    owner.startRun({
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_1", rootRef: "local:" + workspaceRoot },
      permissionMode: "full",
      permissionSnapshot: [{ scope: "terminal.exec", grant: "auto", boundary: "run" }],
    })
    const terminal = { capabilityId: "terminal.exec", providerId: "local-terminal", toolCallId: "terminal_1" }
    const toolInput = { command, cwd, shell: "powershell" } as const
    owner.requestTool({ ...terminal, toolInput })
    if (approved) {
      const last = owner.events().at(-1)!
      const approval = {
        ...terminal,
        approvalId: "approval_terminal_exec_legacy",
        boundary: "run",
        scope: "terminal.exec",
        riskKey: buildCodevalancheAgentTerminalExecRiskKey({ ...toolInput, workspaceRoot }),
      }
      store.append({ ...last, seq: last.seq + 1, kind: "approval.requested", payload: { ...approval, grant: "ask" } })
      store.append({ ...last, seq: last.seq + 2, kind: "approval.granted", payload: { ...approval, grant: "auto" } })
    }

    const state = await owner.runNextActions()

    assert.equal(calls, outside ? 0 : 1, `${cwd}: ${command}`)
    assert.notEqual(state.status, "waiting_approval")
    assert.deepEqual(state.pendingApprovalIds, [])
    assert.equal(owner.events().filter((event) => event.kind === "approval.requested").length, approved ? 1 : 0)
    assert.equal(state.toolCalls[0]?.status, outside ? "failed" : "resolved")
    assert.equal(state.toolCalls[0]?.error?.code, outside ? "terminal_command_blocked" : undefined)
  }
})

test("terminal.exec snapshot outside Full still requires approval for arbitrary inline code", async () => {
  const calls = { count: 0 }
  const provider = createFakeCodevalancheAgentTerminalExecProvider({
    id: "local-terminal",
    transport: "in_process",
    stdout: ["should not run\n"],
  })
  const store = createInMemoryCodevalancheAgentEventStore()
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: {
      "local-terminal": {
        ...provider,
        async executeStreaming(request, emit) {
          calls.count++
          return provider.executeStreaming!(request, emit)
        },
      },
    },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "terminal.exec", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    toolCallId: "terminal_1",
    toolInput: {
      command: "node -e \"console.log('CODEVALANCHE_FULL_MODE_APPROVAL_PROOF_001')\"",
      cwd: "C:/repo",
      shell: "powershell",
    },
  })

  const state = await owner.runNextActions()

  assert.equal(calls.count, 0)
  assert.equal(state.status, "waiting_approval")
  assert.equal(owner.events().filter((event) => event.kind === "approval.requested").length, 1)
})

test("terminal.exec streams started stdout stderr exit and resolved events with contiguous seq", async () => {
  const provider = createFakeCodevalancheAgentTerminalExecProvider({
    id: "local-terminal",
    transport: "in_process",
    stdout: ["line 1\n", "line 2\n"],
    stderr: ["warn\n"],
  })
  const store = createInMemoryCodevalancheAgentEventStore()
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: { "local-terminal": provider },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [],
  })
  owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    toolCallId: "terminal_1",
    toolInput: { command: "npm run typecheck:v2", cwd: "C:/repo", shell: "powershell" },
  })

  const waiting = await owner.runNextActions()
  const approvalId = waiting.pendingApprovalIds[0]
  assert.ok(approvalId)
  owner.grantApproval({ approvalId, scope: "terminal.exec", grant: "auto" })
  const state = await owner.runNextActions()
  const events = owner.events()

  assert.deepEqual(events.map((event) => event.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.deepEqual(
    events.map((event) => event.kind),
    [
      "run.started",
      "tool.requested",
      "approval.requested",
      "approval.granted",
      "tool.started",
      "tool.stdout",
      "tool.stdout",
      "tool.stderr",
      "tool.exited",
      "tool.resolved",
    ],
  )
  assert.equal(state.toolCalls[0]?.status, "resolved")
  assert.deepEqual(state.toolCalls[0]?.stdout, ["line 1\n", "line 2\n"])
  assert.deepEqual(state.toolCalls[0]?.stderr, ["warn\n"])
  assert.equal(state.toolCalls[0]?.exitCode, 0)
})

test("local and remote terminal providers use the same serialized request shape", async () => {
  const local = createFakeCodevalancheAgentTerminalExecProvider({ id: "local-terminal", transport: "in_process", stdout: ["ok"] })
  const remote = createFakeCodevalancheAgentTerminalExecProvider({ id: "remote-terminal", transport: "websocket", stdout: ["ok"] })
  const input = { command: "npm test", cwd: "C:/repo", shell: "powershell" as const }
  const localRequest = buildCodevalancheAgentTerminalExecSerializedRequest("local-terminal", input)
  const remoteRequest = buildCodevalancheAgentTerminalExecSerializedRequest("remote-terminal", input)

  assert.equal(local.transport, "in_process")
  assert.equal(remote.transport, "websocket")
  assert.equal(localRequest.capabilityId, remoteRequest.capabilityId)
  assert.deepEqual(localRequest.input, remoteRequest.input)
  assert.deepEqual(await local.execute(localRequest), await remote.execute(remoteRequest))
})

test("replay of terminal event log does not call provider and preserves streamed output", async () => {
  const calls = { count: 0 }
  const provider = createFakeCodevalancheAgentTerminalExecProvider({
    id: "local-terminal",
    transport: "in_process",
    stdout: ["hello\n"],
  })
  const store = createInMemoryCodevalancheAgentEventStore()
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: {
      "local-terminal": {
        ...provider,
        async executeStreaming(request, emit) {
          calls.count++
          return provider.executeStreaming!(request, emit)
        },
      },
    },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [],
  })
  owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    toolCallId: "terminal_1",
    toolInput: { command: "echo hello" },
  })
  const waiting = await owner.runNextActions()
  const approvalId = waiting.pendingApprovalIds[0]
  assert.ok(approvalId)
  owner.grantApproval({ approvalId, scope: "terminal.exec", grant: "auto" })
  await owner.runNextActions()
  assert.equal(calls.count, 1)

  calls.count = 0
  const replayed = replayCodevalancheAgentRun(owner.events())
  assert.equal(calls.count, 0)
  assert.equal(replayed.toolCalls[0]?.status, "resolved")
  assert.deepEqual(replayed.toolCalls[0]?.stdout, ["hello\n"])
})

test("terminal.exec waits for its non-cancelable started process before terminal cancellation", async () => {
  let resolveProvider: ((result: CodevalancheAgentProviderResult) => void) | undefined
  const store = createInMemoryCodevalancheAgentEventStore()
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: {
      "slow-terminal": {
        id: "slow-terminal",
        transport: "in_process",
        execute() {
          return Promise.resolve({ ok: false, error: { code: "unexpected_path", message: "unexpected" } })
        },
        executeStreaming(_request, emit) {
          emit.started()
          emit.stdout("running\n")
          return new Promise<CodevalancheAgentProviderResult>((resolve) => {
            resolveProvider = resolve
          })
        },
      },
    },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [],
  })
  owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "slow-terminal",
    toolCallId: "terminal_1",
    toolInput: { command: "npm run dev" },
  })

  const waiting = await owner.runNextActions()
  const approvalId = waiting.pendingApprovalIds[0]
  assert.ok(approvalId)
  owner.grantApproval({ approvalId, scope: "terminal.exec", grant: "auto" })
  const running = owner.runNextActions()
  assert.equal(owner.replay().toolCalls[0]?.status, "running")
  const cancelState = owner.requestCancel({ autoCancelIfSafe: true })
  assert.equal(cancelState.status, "cancel_requested")
  assert.equal(owner.events().some((event) => event.kind === "run.cancelled"), false)
  assert.ok(resolveProvider)
  resolveProvider({
    ok: true,
    output: { command: "npm run dev", exitCode: 0, stdout: "running\n", stderr: "" },
  })
  await running

  assert.deepEqual(owner.events().slice(-2).map((event) => event.kind), ["tool.resolved", "run.cancelled"])
  assert.equal(owner.replay().status, "cancelled")
  assert.equal(owner.replay().toolCalls[0]?.status, "resolved")
})
