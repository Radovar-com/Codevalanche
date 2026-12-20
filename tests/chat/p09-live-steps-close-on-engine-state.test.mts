import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createCodevalancheAgentRunStepFold, foldCodevalancheAgentRunSteps } from "../../lib/agent/codevalancheAgentRunSteps.ts"
import {
  subscribeAgentChatRunBoundary,
  type AgentChatRunBoundary,
} from "../../app/studio/_components/containers/agentChatRunBoundarySignal.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

/**
 * P09 P7 (follow-up of P6): the live steps of a run -- the store the
 * conversation streams into -- close, stop at an interruption and reopen from
 * the ENGINE's state, which reaches them through the projection the window
 * shows (the Send stream's receipt and `run_state` frames, every read of the
 * run). Once the engine has spoken, a lifecycle event in the stream
 * (`run.finished`, `run.cancelled`, the interruption's `tool.failed`,
 * `run.recovery.decision`) no longer decides it. A fold the engine never spoke
 * to (a journal page read without its state, an older engine) still reads the
 * run's end from its events.
 */

const BASE_MS = Date.parse("2026-12-06T10:00:00.000Z")

function event(runId: string, seq: number, kind: string, payload: Record<string, unknown> = {}): CodevalancheAgentEvent {
  return { v: 1, runId, seq, ts: new Date(BASE_MS + seq * 1000).toISOString(), kind, payloadV: 1, payload } as CodevalancheAgentEvent
}

function toolStarted(runId: string, seq: number, toolCallId: string): CodevalancheAgentEvent[] {
  return [
    event(runId, seq, "tool.requested", { toolCallId, capabilityId: "shell.exec", input: { command: "npm test" } }),
    event(runId, seq + 1, "tool.started", { toolCallId, capabilityId: "shell.exec" }),
  ]
}

async function loadStore() {
  const store = await import("../../app/studio/_components/codevalancheAgentRunStepsStore.ts")
  store.resetCodevalancheAgentRunStepsStoreForTests()
  return store
}

test("a lifecycle event in the stream does not close the live steps; the engine's state does", async () => {
  const store = await loadStore()
  const heard: AgentChatRunBoundary[] = []
  const stop = subscribeAgentChatRunBoundary("w1:p7a", (boundary) => { heard.push(boundary) })
  try {
    const runId = "run_p7_live"
    // The Send receipt: the engine's state before the run's first event.
    store.acceptCodevalancheAgentRunStepsEngineState({ runId, status: "running", nativeRunStatus: "running" })
    for (const next of [event(runId, 1, "run.started"), ...toolStarted(runId, 2, "tc_1"), event(runId, 4, "run.cancelled")]) {
      store.acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey: "w1:p7a", event: next, workspaceRoot: null })
    }
    assert.equal(store.readCodevalancheAgentRunSteps(runId).snapshot?.settled, false, "the event alone does not end the turn")
    assert.equal(store.readCodevalancheAgentRunSteps(runId).snapshot?.steps[0]?.status, "running")

    store.acceptCodevalancheAgentRunStepsEngineState({ runId, status: "cancel_requested", nativeRunStatus: "cancel_requested" })
    assert.equal(store.readCodevalancheAgentRunSteps(runId).snapshot?.settled, false, "a Stop under way keeps the rows open")

    store.acceptCodevalancheAgentRunStepsEngineState({ runId, status: "cancelled", nativeRunStatus: "cancelled" })
    const ended = store.readCodevalancheAgentRunSteps(runId).snapshot
    assert.equal(ended?.settled, true)
    assert.equal(ended?.steps[0]?.status, "stopped")
    assert.deepEqual(heard, [
      { conversationKey: "w1:p7a", runId, settled: false },
      { conversationKey: "w1:p7a", runId, settled: true },
    ])
  } finally {
    stop()
  }
})

test("live steps wait for the first run projection even if cancellation arrives before it", async () => {
  const store = await loadStore()
  const runId = "run_p7_before_receipt"
  const heard: AgentChatRunBoundary[] = []
  const stop = subscribeAgentChatRunBoundary("w1:p7-first", boundary => { heard.push(boundary) })
  try {
    for (const next of [...toolStarted(runId, 1, "tc_first"), event(runId, 3, "run.cancelled")]) {
      store.acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey: "w1:p7-first", stateSource: "engine", event: next, workspaceRoot: null })
    }
    const snapshot = () => store.readCodevalancheAgentRunSteps(runId).snapshot
    assert.equal(snapshot()?.settled, false)
    store.acceptCodevalancheAgentRunStepsEngineState({ runId, status: "cancel_requested" })
    assert.equal(snapshot()?.steps[0]?.status, "running")
    store.acceptCodevalancheAgentRunStepsEngineState({ runId, status: "cancelled" })
    assert.equal(snapshot()?.steps[0]?.status, "stopped")
    assert.deepEqual(heard.map(row => row.settled), [false, true])
  } finally {
    stop()
  }
})

test("the engine's state that arrived before the run's first event closes the fold made later", async () => {
  const store = await loadStore()
  const runId = "run_p7_early"
  store.acceptCodevalancheAgentRunStepsEngineState({ runId, status: "finished" })
  store.acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey: "w1:p7b", event: event(runId, 1, "run.started"), workspaceRoot: null })
  assert.equal(store.readCodevalancheAgentRunSteps(runId).snapshot?.settled, true)
})

test("an interrupted run's steps stop and reopen on Continue from the engine's state, not from its events", async () => {
  const store = await loadStore()
  const runId = "run_p7_interrupted"
  store.acceptCodevalancheAgentRunStepsEngineState({ runId, status: "running", nativeRunStatus: "running" })
  const interruption = event(runId, 4, "tool.failed", {
    toolCallId: "tc_external", capabilityId: "external_agent.run",
    error: { code: "external_agent_interrupted_by_runtime_restart", message: "restart" },
  })
  for (const next of [event(runId, 1, "run.started"), ...toolStarted(runId, 2, "tc_1"), interruption]) {
    store.acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey: "w1:p7c", event: next, workspaceRoot: null })
  }
  assert.equal(store.readCodevalancheAgentRunSteps(runId).snapshot?.settled, false, "the interruption event alone does not stop the turn")

  store.acceptCodevalancheAgentRunStepsEngineState({ runId, status: "interrupted", nativeRunStatus: "interrupted" })
  assert.equal(store.readCodevalancheAgentRunSteps(runId).snapshot?.settled, true)
  assert.equal(store.readCodevalancheAgentRunSteps(runId).snapshot?.steps[0]?.status, "stopped")

  store.acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey: "w1:p7c", event: event(runId, 5, "run.recovery.decision", { decision: "continue" }), workspaceRoot: null })
  assert.equal(store.readCodevalancheAgentRunSteps(runId).snapshot?.settled, true, "the decision event alone does not reopen it")

  store.acceptCodevalancheAgentRunStepsEngineState({ runId, status: "running", nativeRunStatus: "running" })
  assert.equal(store.readCodevalancheAgentRunSteps(runId).snapshot?.settled, false)
  assert.equal(store.readCodevalancheAgentRunSteps(runId).snapshot?.steps[0]?.status, "stopped", "the interrupted rows stay stopped")
})

test("a projection without the engine's own word closes the steps by its display status, which has the engine's lifecycle", async () => {
  const store = await loadStore()
  const runId = "run_p7_display"
  for (const next of [event(runId, 1, "run.started"), ...toolStarted(runId, 2, "tc_1")]) {
    store.acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey: "w1:p7d", event: next, workspaceRoot: null })
  }
  store.acceptCodevalancheAgentRunStepsEngineState({ runId, status: "running_external_agent" })
  assert.equal(store.readCodevalancheAgentRunSteps(runId).snapshot?.settled, false)
  store.acceptCodevalancheAgentRunStepsEngineState({ runId, status: "external_diff_decided" })
  assert.equal(store.readCodevalancheAgentRunSteps(runId).snapshot?.settled, true)
})

test("the steps fold and a journal fold take the end from the engine's state", () => {
  const runId = "run_p7_fold"
  const events = [event(runId, 1, "run.started"), ...toolStarted(runId, 2, "tc_1"), event(runId, 4, "run.finished")]
  assert.equal(foldCodevalancheAgentRunSteps(events).settled, true, "a page read without the engine's state still ends from its events")
  const stopping = [...events.slice(0, 3), event(runId, 4, "run.cancelled")]
  assert.equal(foldCodevalancheAgentRunSteps(stopping, { runState: { status: "cancel_requested", finishedAt: null } }).settled, false)
  const ended = foldCodevalancheAgentRunSteps(events, { runState: { status: "finished", finishedAt: "2026-12-06T10:00:09.000Z" } })
  assert.equal(ended.settled, true)
  assert.equal(ended.steps[0]?.status, "stopped")
  assert.equal(ended.steps[0]?.durationMs, 6000)

  const fold = createCodevalancheAgentRunStepFold()
  assert.equal(fold.acceptRunState({ status: "running", finishedAt: null }), false)
  for (const next of events) fold.accept(next)
  assert.equal(fold.settled, false, "the engine spoke first: its run.finished event does not end the turn")
  assert.equal(fold.acceptRunState({ status: "failed", finishedAt: null }), true)
  assert.equal(fold.settled, true)
})
