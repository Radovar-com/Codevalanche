/**
 * CHARACTERIZATION - resuming a run is a WRITE, not a read.
 *
 * createCodevalancheAgentRunOwner().resumeRun() calls settleRunTerminalIfNeeded(),
 * which appends tool.failed for every still-requested tool and then run.failed /
 * run.cancelled whenever the REDUCED state disagrees with the log's terminal
 * events. resumeCodevalancheAgentRunFromDurableEventLog inherits this.
 *
 * So opening a crashed or legacy run in order to look at it changes the durable
 * log and changes what every later replay produces. This file pins exactly what
 * gets appended, and pins that the repair is not repeatable - the second resume
 * refuses rather than appending nothing.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"

import {
  replayCodevalancheAgentRun,
  validateCodevalancheAgentEventLog,
  type CodevalancheAgentApprovalPayload,
  type CodevalancheAgentEvent,
} from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  createJsonlCodevalancheAgentEventStore,
  readCodevalancheAgentDurableEvents,
  verifyCodevalancheAgentDurableEventLogAudit,
} from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import { resumeCodevalancheAgentRunFromDurableEventLog } from "../helpers/codevalancheAgentDurableResume.mts"
import {
  createCodevalancheAgentRunOwner,
  createFakeCodevalancheAgentFsWriteFileProvider,
} from "../../lib/agent/codevalancheAgentRunOwner.ts"
import {
  deterministicClock,
  deterministicId,
  tempLogRoot,
} from "../fixtures/codevalanche-durable-runstate-replay-run-driver.mts"

const LEASE_OWNER = "owner_stable_across_restart"

function providers() {
  return { "local-fs": createFakeCodevalancheAgentFsWriteFileProvider({ id: "local-fs", transport: "in_process" }) }
}

/**
 * Produces a REAL durable log whose reduced status is "failed" while the log
 * carries no terminal event - the shape an older build (or a writer that died
 * between the rejection and the terminal append) leaves behind.
 *
 * The first three events are written by the shipped owner. Only the fourth is
 * appended directly, because the shipped rejectApproval settles the run in the
 * same call and could never leave this shape behind.
 */
async function buildUnsettledFailedRun(rootDir: string): Promise<{ runId: string; events: CodevalancheAgentEvent[] }> {
  const now = deterministicClock()
  const store = createJsonlCodevalancheAgentEventStore({
    rootDir,
    createdAt: "2026-06-03T12:00:00.000Z",
    leaseOwnerId: LEASE_OWNER,
  })
  const owner = createCodevalancheAgentRunOwner({ store, providers: providers(), now, newId: deterministicId() })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  const runId = owner.events()[0].runId
  owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "tool_write",
    toolInput: { relativePath: "app/page.tsx", content: "new" },
    cancelPolicy: "reversible",
  })
  // The approval is only emitted once the run is stepped.
  await owner.runNextActions()
  const approvalRequested = owner.events().find((event) => event.kind === "approval.requested")
  if (!approvalRequested) {
    throw new Error("expected the owner to have requested an approval")
  }
  const requestedPayload = approvalRequested.payload as CodevalancheAgentApprovalPayload
  store.append({
    v: 1,
    runId,
    seq: owner.events().length + 1,
    ts: now(),
    kind: "approval.rejected",
    payloadV: 1,
    payload: { ...requestedPayload, grant: "deny", reason: "operator declined" },
  } as CodevalancheAgentEvent)

  const events = readCodevalancheAgentDurableEvents(rootDir, runId).events
  return { runId, events }
}

test("a legacy failed projection with no terminal event is a legal, unsettled durable log", async () => {
  const rootDir = tempLogRoot("unsettled-shape")
  const { runId, events } = await buildUnsettledFailedRun(rootDir)

  assert.deepStrictEqual(events.map((event) => event.kind), [
    "run.started",
    "tool.requested",
    "approval.requested",
    "approval.rejected",
  ])
  assert.equal(validateCodevalancheAgentEventLog(events).ok, true)
  const before = replayCodevalancheAgentRun(events)
  assert.equal(before.status, "failed")
  assert.equal(before.failedReason, "approval_rejected:fs.write")
  assert.equal(before.finishedAt, null)
  assert.equal(before.toolCalls.find((toolCall) => toolCall.toolCallId === "tool_write")?.status, "requested")
  assert.equal(runId, events[0].runId)

  fs.rmSync(rootDir, { recursive: true, force: true })
})

test("resumeRun is a pure read: it never appends to the durable log", async () => {
  const rootDir = tempLogRoot("resume-writes")
  const { runId } = await buildUnsettledFailedRun(rootDir)
  const beforeEvents = readCodevalancheAgentDurableEvents(rootDir, runId).events
  const beforeState = replayCodevalancheAgentRun(beforeEvents)
  assert.equal(beforeEvents.length, 4)

  const resumeStore = createJsonlCodevalancheAgentEventStore({
    rootDir,
    createdAt: "ignored-after-existing-manifest",
    leaseOwnerId: LEASE_OWNER,
  })
  const resumeOwner = createCodevalancheAgentRunOwner({
    store: resumeStore,
    providers: providers(),
    now: deterministicClock(),
    newId: deterministicId(),
  })
  const resumedState = resumeOwner.resumeRun(runId)

  // A read of a crashed run used to append `tool.failed` and `run.failed`, so
  // whoever looked at a run last was the one who closed it. Restoring in-memory
  // state and settling a run are two different acts, and only the second is a
  // write.
  const afterEvents = readCodevalancheAgentDurableEvents(rootDir, runId).events
  assert.deepStrictEqual(afterEvents, beforeEvents, "a pure read must not append to the durable log")
  assert.deepStrictEqual(resumedState, beforeState, "the read must answer about the log it was given")
  assert.equal(resumedState.toolCalls[0]?.status, "requested")
  assert.equal(resumedState.finishedAt, null)

  const verification = verifyCodevalancheAgentDurableEventLogAudit(rootDir)
  assert.equal(verification.ok, true)
  assert.equal(verification.state, "clean")
})

test("settling an interrupted run is an EXPLICIT act, and it is the one that writes", async () => {
  const rootDir = tempLogRoot("resume-settle")
  const { runId } = await buildUnsettledFailedRun(rootDir)
  const beforeEvents = readCodevalancheAgentDurableEvents(rootDir, runId).events
  assert.equal(beforeEvents.length, 4)

  const store = createJsonlCodevalancheAgentEventStore({
    rootDir,
    createdAt: "ignored-after-existing-manifest",
    leaseOwnerId: LEASE_OWNER,
  })
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: providers(),
    now: deterministicClock(),
    newId: deterministicId(),
  })
  owner.resumeRun(runId)
  const settled = owner.settleInterruptedRunTerminal()

  // The repair itself is unchanged — the same two events, in the same order,
  // with the same reasons. What changed is that a caller has to ask for it.
  const afterEvents = readCodevalancheAgentDurableEvents(rootDir, runId).events
  assert.deepStrictEqual(afterEvents.map((event) => event.kind), [
    "run.started",
    "tool.requested",
    "approval.requested",
    "approval.rejected",
    "tool.failed",
    "run.failed",
  ])
  assert.deepStrictEqual(afterEvents.slice(0, 4), beforeEvents)
  assert.deepStrictEqual(afterEvents.map((event) => event.seq), [1, 2, 3, 4, 5, 6])
  assert.equal(validateCodevalancheAgentEventLog(afterEvents).ok, true)

  const appendedToolFailure = afterEvents[4].payload as { toolCallId: string; error: { code: string } }
  assert.equal(appendedToolFailure.toolCallId, "tool_write")
  assert.equal(appendedToolFailure.error.code, "run_failed_before_tool_start")
  assert.deepStrictEqual(afterEvents[5].payload, { reason: "approval_rejected:fs.write" })

  assert.equal(settled.toolCalls[0]?.status, "failed")
  assert.equal(settled.finishedAt, "2026-06-03T12:00:01.000Z")
  assert.equal(settled.failedReason, "approval_rejected:fs.write")

  // Idempotent: a second settle on an already-terminal run appends nothing.
  const again = owner.settleInterruptedRunTerminal()
  assert.deepStrictEqual(readCodevalancheAgentDurableEvents(rootDir, runId).events, afterEvents)
  assert.deepStrictEqual(again, settled)

  const verification = verifyCodevalancheAgentDurableEventLogAudit(rootDir)
  assert.equal(verification.ok, true)
  assert.equal(verification.state, "clean")
})

test("repeated reads are idempotent: reading twice changes nothing and refuses nothing", async () => {
  const rootDir = tempLogRoot("resume-twice")
  const { runId } = await buildUnsettledFailedRun(rootDir)

  const firstStore = createJsonlCodevalancheAgentEventStore({
    rootDir,
    createdAt: "ignored-after-existing-manifest",
    leaseOwnerId: LEASE_OWNER,
  })
  createCodevalancheAgentRunOwner({
    store: firstStore,
    providers: providers(),
    now: deterministicClock(),
    newId: deterministicId(),
  }).resumeRun(runId)
  const afterFirst = readCodevalancheAgentDurableEvents(rootDir, runId).events
  assert.equal(afterFirst.length, 4, "the first read must not have settled anything")

  // This used to throw `run_terminal`, but only because the FIRST read had
  // closed the run behind the reader's back. With the read pure, the second one
  // simply answers the same question the same way — which is what idempotent
  // means, and what a reader is entitled to.
  const second = resumeCodevalancheAgentRunFromDurableEventLog({
    rootDir,
    runId,
    providers: providers(),
    now: deterministicClock(),
    newId: deterministicId(),
  })
  assert.equal(second.runId, runId)
  assert.deepStrictEqual(readCodevalancheAgentDurableEvents(rootDir, runId).events, afterFirst)
  assert.equal(second.state.toolCalls[0]?.status, "requested")
  assert.equal(second.state.finishedAt, null)

  fs.rmSync(rootDir, { recursive: true, force: true })
})

test("resuming a healthy non-terminal run appends nothing and replays identically", async () => {
  const rootDir = tempLogRoot("resume-healthy")
  const now = deterministicClock()
  const store = createJsonlCodevalancheAgentEventStore({
    rootDir,
    createdAt: "2026-06-03T12:00:00.000Z",
    leaseOwnerId: LEASE_OWNER,
  })
  const owner = createCodevalancheAgentRunOwner({ store, providers: providers(), now, newId: deterministicId() })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  const runId = owner.events()[0].runId
  owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "tool_write",
    toolInput: { relativePath: "app/page.tsx", content: "new" },
    cancelPolicy: "reversible",
  })
  await owner.runNextActions()
  const beforeEvents = readCodevalancheAgentDurableEvents(rootDir, runId).events
  assert.equal(beforeEvents.length, 3)

  const resumeStore = createJsonlCodevalancheAgentEventStore({
    rootDir,
    createdAt: "ignored-after-existing-manifest",
    leaseOwnerId: LEASE_OWNER,
  })
  const resumed = createCodevalancheAgentRunOwner({
    store: resumeStore,
    providers: providers(),
    now: deterministicClock(),
    newId: deterministicId(),
  }).resumeRun(runId)

  const afterEvents = readCodevalancheAgentDurableEvents(rootDir, runId).events
  assert.deepStrictEqual(afterEvents, beforeEvents)
  assert.deepStrictEqual(resumed, replayCodevalancheAgentRun(beforeEvents))
  assert.equal(resumed.status, "waiting_approval")

  fs.rmSync(rootDir, { recursive: true, force: true })
})
