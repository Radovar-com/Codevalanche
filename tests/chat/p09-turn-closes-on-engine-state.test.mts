import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { buildCodevalancheChatProjection } from "../../lib/agent/codevalancheChatProjection.ts"
import { buildCodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import { buildDesktopProtocolRunningStatusLabelFromAgentEvent } from "../../lib/agent/codevalancheChatLiveState.ts"
import { projectCodevalancheHarnessSemanticEvent } from "../../lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts"

/**
 * P09 P6: the presentation and the steps view close the turn from the engine's
 * state (`state.status`), not from lifecycle events in the page they fold. A
 * page can lack the terminal event while the engine already says the run is
 * over, and can hold `run.cancelled` while the engine still says
 * `cancel_requested`.
 */

const RUN_ID = "run_p09_p6"
const THREAD = "019a0000-0000-7000-8000-0000000000a0"
const TURN = "019a0000-0000-7000-8000-0000000000b0"
const CHILD = "019a0000-0000-7000-8000-0000000000c1"
const BASE_MS = Date.parse("2026-12-05T09:00:00.000Z")

function journal() {
  const events: CodevalancheAgentEvent[] = []
  const push = (kind: CodevalancheAgentEvent["kind"], payload: unknown) => {
    events.push({ v: 1, runId: RUN_ID, seq: events.length + 1, ts: new Date(BASE_MS + (events.length + 1) * 1000).toISOString(), kind, payloadV: 1, payload })
  }
  push("run.started", { actor: { id: "local-user", kind: "local_user" }, workspace: { id: "w1", rootRef: "local:C:\\fixture" } })
  const codex = (method: string, item: Record<string, unknown>) => {
    const line = JSON.stringify(projectCodevalancheHarnessSemanticEvent({ harnessId: "codex", raw: { type: method, threadId: THREAD, turnId: TURN, item } }))
    push("tool.stdout", { toolCallId: "tc_external", capabilityId: "external_agent.run", chunk: `${line}\n` })
  }
  return { events, push, codex }
}

function engineState(status: CodevalancheAgentRunState["status"]): CodevalancheAgentRunState {
  return {
    ...createEmptyCodevalancheAgentRunState(),
    runId: RUN_ID,
    status,
    ...(status === "cancelled" || status === "finished" || status === "failed" ? { finishedAt: new Date(BASE_MS + 60_000).toISOString() } : {}),
  } as CodevalancheAgentRunState
}

function withRunningCommand() {
  const run = journal()
  run.push("tool.requested", { toolCallId: "command", capabilityId: "terminal.exec", providerId: "terminal", input: { command: "npm test" }, cancelPolicy: "reversible" })
  run.push("tool.started", { toolCallId: "command", capabilityId: "terminal.exec", providerId: "terminal" })
  return run
}

function withRunningSubagent() {
  const run = journal()
  run.codex("item/started", { type: "subAgentActivity", id: "call_act", kind: "started", agentThreadId: CHILD, agentPath: "/root/src_files" })
  return run
}

test("steps close when the engine says cancelled, with no terminal event in the page", () => {
  const run = withRunningCommand()
  const { steps } = buildCodevalancheChatProjection({ state: engineState("cancelled"), events: run.events, view: "steps" })
  assert.equal(steps?.settled, true, "the turn is closed by the engine's state")
  assert.equal(steps?.steps[0]?.status, "stopped", "the open row stops with the run")
})

test("steps stay open while the engine still says cancel_requested, though the page holds run.cancelled", () => {
  const run = withRunningCommand()
  run.push("run.cancelled", { reason: "person" })
  const { steps } = buildCodevalancheChatProjection({ state: engineState("cancel_requested"), events: run.events, view: "steps" })
  assert.equal(steps?.settled, false, "a journal event does not close the turn ahead of the engine")
})

test("steps of an interrupted run stop with it, from the engine's state", () => {
  const run = withRunningCommand()
  const { steps } = buildCodevalancheChatProjection({ state: engineState("interrupted"), events: run.events, view: "steps" })
  assert.equal(steps?.settled, true)
  assert.equal(steps?.steps[0]?.status, "stopped")
})

test("presentation ends the run (runEnded) from the engine's state, not from events", () => {
  const ended = buildCodevalancheAgentStudioProjection({ state: engineState("cancelled"), events: withRunningSubagent().events })
  assert.equal(ended.childActivities[0]?.status, "failed", "a subagent still running when the engine ended the run is not working")

  const stopping = withRunningSubagent()
  stopping.push("run.cancelled", { reason: "person" })
  const live = buildCodevalancheAgentStudioProjection({ state: engineState("cancel_requested"), events: stopping.events })
  assert.equal(live.childActivities[0]?.status, "working", "a run.cancelled event alone does not end the run")
})

test("the live label does not announce the end of a run from its event", () => {
  const event: CodevalancheAgentEvent = { v: 1, runId: RUN_ID, seq: 9, ts: new Date(BASE_MS).toISOString(), kind: "run.finished", payloadV: 1, payload: {} }
  assert.equal(buildDesktopProtocolRunningStatusLabelFromAgentEvent(event), null)
})

test("worked duration is bounded by the engine, even on a partial or contradictory page", async () => {
  const { resolveCodevalancheAgentRunHistoryDurationMs } = await import("../../lib/agent/codevalancheAgentRunHistoryDuration.ts")
  const run = journal()
  const state = { ...engineState("finished"), startedAt: run.events[0].ts, finishedAt: new Date(BASE_MS + 8000).toISOString() }
  assert.equal(resolveCodevalancheAgentRunHistoryDurationMs(run.events, state), 7000)
  run.push("run.finished", {})
  assert.equal(resolveCodevalancheAgentRunHistoryDurationMs(run.events, engineState("running")), null)
})
