import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY,
  replayCodevalancheAgentRun,
  type CodevalancheAgentProviderRequest,
} from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createJsonlCodevalancheAgentEventStore } from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import {
  buildCodevalancheAgentPlannerProposeSerializedRequest,
  createCodevalancheAgentRunOwner,
  createFakeCodevalancheAgentPlannerProvider,
  createInMemoryCodevalancheAgentEventStore,
} from "../../lib/agent/codevalancheAgentRunOwner.ts"

function deterministicClock() {
  let tick = 0
  return () => `2026-06-03T13:00:${String(tick++).padStart(2, "0")}.000Z`
}

function deterministicId() {
  const counts = new Map<string, number>()
  return (prefix: string) => {
    const next = (counts.get(prefix) || 0) + 1
    counts.set(prefix, next)
    return `${prefix}_${next}`
  }
}

function tempLogRoot(label: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codevalanche-agent-planner-${label}-`))
}

test("planner.propose capability uses model.invoke permission and boundary cancellation", () => {
  assert.equal(CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY.id, "planner.propose")
  assert.equal(CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY.risk, "medium")
  assert.deepEqual(CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY.requires, ["model.invoke"])
  assert.equal(CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY.cancelPolicy, "boundary_only")
})

test("planner.propose without model permission requests approval before provider call", async () => {
  let calls = 0
  const provider = createFakeCodevalancheAgentPlannerProvider({ id: "planner", transport: "in_process" })
  const owner = createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    providers: {
      planner: {
        ...provider,
        async execute(request) {
          calls++
          return provider.execute(request)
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
    capabilityId: "planner.propose",
    providerId: "planner",
    toolCallId: "planner_1",
    toolInput: { goal: "Make a safe change", availableCapabilities: ["fs.read_file", "fs.write_file"] },
  })

  const state = await owner.runNextActions()

  assert.equal(calls, 0)
  assert.equal(state.status, "waiting_approval")
  assert.equal(owner.events().filter((event) => event.kind === "approval.requested").length, 1)
})

test("planner.propose appends plan.proposed before tool.resolved with contiguous seq", async () => {
  const provider = createFakeCodevalancheAgentPlannerProvider({
    id: "planner",
    transport: "in_process",
    plan: {
      planId: "plan_1",
      summary: "Two step plan",
      steps: [
        { id: "step_1", title: "Read file", suggestedCapabilityId: "fs.read_file" },
        { id: "step_2", title: "Write file", suggestedCapabilityId: "fs.write_file" },
      ],
    },
  })
  const owner = createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    providers: { planner: provider },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "model.invoke", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "planner.propose",
    providerId: "planner",
    toolCallId: "planner_1",
    toolInput: { goal: "Change app page", availableCapabilities: ["fs.read_file", "fs.write_file"] },
  })

  const state = await owner.runNextActions()

  assert.deepEqual(owner.events().map((event) => event.seq), [1, 2, 3, 4, 5])
  assert.deepEqual(owner.events().map((event) => event.kind), ["run.started", "tool.requested", "tool.started", "plan.proposed", "tool.resolved"])
  assert.equal(state.planProposals.length, 1)
  assert.equal(state.planProposals[0]?.planId, "plan_1")
  assert.equal(state.planProposals[0]?.steps.length, 2)
  assert.equal(state.toolCalls[0]?.status, "resolved")
})

test("local and remote planner providers use the same serialized request shape", async () => {
  const local = createFakeCodevalancheAgentPlannerProvider({ id: "local-planner", transport: "in_process", plan: { planId: "plan_same" } })
  const remote = createFakeCodevalancheAgentPlannerProvider({ id: "remote-planner", transport: "http", plan: { planId: "plan_same" } })
  const input = {
    goal: "Build feature",
    context: "Workspace has app/page.tsx",
    availableCapabilities: ["fs.read_file", "fs.write_file", "terminal.exec"],
  }
  const localRequest = buildCodevalancheAgentPlannerProposeSerializedRequest("local-planner", input)
  const remoteRequest = buildCodevalancheAgentPlannerProposeSerializedRequest("remote-planner", input)

  assert.equal(local.transport, "in_process")
  assert.equal(remote.transport, "http")
  assert.equal(localRequest.capabilityId, remoteRequest.capabilityId)
  assert.deepEqual(localRequest.input, remoteRequest.input)
  const localResult = await local.execute(localRequest)
  const remoteResult = await remote.execute(remoteRequest)
  assert.equal(localResult.ok, true)
  assert.equal(remoteResult.ok, true)
  assert.deepEqual(
    (localResult as { output: { goal: string; steps: unknown[] } }).output.steps,
    (remoteResult as { output: { goal: string; steps: unknown[] } }).output.steps,
  )
})

test("replay of planner event log does not call provider", async () => {
  let calls = 0
  const provider = createFakeCodevalancheAgentPlannerProvider({ id: "planner", transport: "in_process" })
  const owner = createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    providers: {
      planner: {
        ...provider,
        async execute(request: CodevalancheAgentProviderRequest) {
          calls++
          return provider.execute(request)
        },
      },
    },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "model.invoke", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "planner.propose",
    providerId: "planner",
    toolCallId: "planner_1",
    toolInput: { goal: "Build feature" },
  })
  await owner.runNextActions()
  assert.equal(calls, 1)

  calls = 0
  const replayed = replayCodevalancheAgentRun(owner.events())
  assert.equal(calls, 0)
  assert.equal(replayed.planProposals.length, 1)
})

test("planner proposal is persisted and replayed from durable event log", async () => {
  const rootDir = tempLogRoot("durable")
  const now = deterministicClock()
  const newId = deterministicId()
  const provider = createFakeCodevalancheAgentPlannerProvider({ id: "planner", transport: "in_process", plan: { planId: "plan_disk" } })
  const firstOwner = createCodevalancheAgentRunOwner({
    store: createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: now() }),
    providers: { planner: provider },
    now,
    newId,
  })
  firstOwner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "model.invoke", grant: "auto", boundary: "run" }],
  })
  firstOwner.requestTool({
    capabilityId: "planner.propose",
    providerId: "planner",
    toolCallId: "planner_1",
    toolInput: { goal: "Build feature" },
  })
  await firstOwner.runNextActions()
  const runId = firstOwner.events()[0]?.runId
  assert.ok(runId)

  const secondOwner = createCodevalancheAgentRunOwner({
    store: createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: now() }),
    providers: {},
    now,
    newId,
  })
  const replayed = secondOwner.resumeRun(runId)

  assert.equal(replayed.planProposals.length, 1)
  assert.equal(replayed.planProposals[0]?.planId, "plan_disk")
  assert.equal(secondOwner.events().filter((event) => event.kind === "plan.proposed").length, 1)
})

test("planner proposal redacts secret-like text before event log", async () => {
  const provider = createFakeCodevalancheAgentPlannerProvider({
    id: "planner",
    transport: "in_process",
    plan: {
      planId: "plan_secret",
      goal: "Use OPENAI_API_KEY=sk-secret",
      summary: "Token sk-anothersecret should not persist",
      steps: [{ id: "step_1", title: "Do not leak GH_TOKEN=ghp-secret" }],
    },
  })
  const owner = createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    providers: { planner: provider },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "model.invoke", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "planner.propose",
    providerId: "planner",
    toolCallId: "planner_1",
    toolInput: { goal: "Plan safely" },
  })
  await owner.runNextActions()

  const json = JSON.stringify(owner.events())
  assert.equal(json.includes("sk-secret"), false)
  assert.equal(json.includes("sk-anothersecret"), false)
  assert.equal(json.includes("ghp-secret"), false)
  assert.equal(json.includes("OPENAI_API_KEY"), true, "D1 preserves the variable name")
  assert.equal(json.includes("GH_TOKEN"), true, "D1 preserves the variable name")
  assert.ok(json.includes("[REDACTED]"))
})
