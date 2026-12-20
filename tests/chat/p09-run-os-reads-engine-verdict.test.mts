import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { replayCodevalancheAgentRun } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { buildCodevalancheAgentRunOsProjectionBundle } from "../../lib/agent/codevalancheAgentRunOsProjection.ts"

// P09 P10: Run-OS (the third client reducer) takes the run's lifecycle from the
// engine's state -- the run read the projection is built from -- never from the
// run's lifecycle events. A Stop the engine has recorded reads "stopped" even if
// the event that says so has not arrived; a run.cancelled event the engine has
// not yet confirmed (still cancel_requested) does not.

const RUN = "run_p10"
const event = (seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent => ({
  v: 1, runId: RUN, seq, kind, payloadV: 1, ts: `2026-12-06T00:00:0${seq}.000Z`, payload,
})
const started = event(1, "run.started", {
  actor: { id: "local-user", kind: "local_user" },
  workspace: { id: "workspace_p10", rootRef: "local:E:/repo", conversationId: "conversation_p10" },
  permissionSnapshot: [],
})
const tool = event(2, "tool.requested", {
  toolCallId: "command", capabilityId: "terminal.exec", providerId: "terminal", input: { command: "npm test" }, cancelPolicy: "interrupt",
})

function project(events: CodevalancheAgentEvent[], engine: Partial<CodevalancheAgentRunState>) {
  const state = { ...replayCodevalancheAgentRun(events), ...engine }
  const bundle = buildCodevalancheAgentRunOsProjectionBundle({ state, events, generatedAt: "2026-12-06T00:00:09.000Z" })
  assert.ok(bundle, "Run-OS projects the run")
  return bundle.projection as typeof bundle.projection & { lifecycle?: { status: string; outcome: string | null } }
}

/** What Run-OS says about the run's end: its lifecycle reading, or the lifecycle line it adds to the message parts. */
function saysStopped(projection: ReturnType<typeof project>) {
  return projection.lifecycle?.outcome === "stopped" || projection.messageParts.some(part => part.title === "Run cancelled")
}

test("no terminal event, engine says cancelled: Run-OS says stopped", () => {
  const projection = project([started, tool], { status: "cancelled", cancelRequested: true, finishedAt: "2026-12-06T00:00:05.000Z" })
  assert.equal(projection.lifecycle?.status, "cancelled")
  assert.equal(projection.lifecycle?.outcome, "stopped")
  assert.equal(saysStopped(projection), true)
  const last = projection.messageParts.at(-1)
  assert.equal(last?.title, "Run cancelled")
  assert.equal(last?.status, "failed")
  assert.equal(last?.seq, 2, "the engine's line sits after the last event it read")
})

test("run.cancelled event while the engine still says cancel_requested: Run-OS does not say stopped", () => {
  const events = [started, tool, event(3, "run.cancel.requested", { reason: "person" }), event(4, "run.cancelled", { reason: "safe_boundary_reached" })]
  const projection = project(events, { status: "cancel_requested", cancelRequested: true, finishedAt: null })
  assert.equal(projection.lifecycle?.status, "cancel_requested")
  assert.equal(projection.lifecycle?.outcome, null)
  assert.equal(saysStopped(projection), false)
  assert.deepEqual(projection.messageParts.filter(part => part.relatedId === RUN && part.title !== "Run started").map(part => part.title), ["Cancel requested"])
  assert.deepEqual(projection.droppedEvents, [])
})

test("the run's failure is the engine's: a run.failed event alone raises no run error", () => {
  const failedEvent = [started, tool, event(3, "run.failed", { reason: "fixture_failure" })]
  assert.deepEqual(project(failedEvent, { status: "running", failedReason: null, finishedAt: null }).errors, [])
  const engineFailed = project([started, tool], { status: "failed", failedReason: "engine_failure", finishedAt: "2026-12-06T00:00:05.000Z" })
  assert.equal(engineFailed.lifecycle?.outcome, "failed")
  assert.deepEqual(engineFailed.errors.map(error => [error.source, error.code, error.recoverable]), [["run", "engine_failure", false]])
})

test("an engine at work adds no lifecycle line", () => {
  const projection = project([started, tool, event(3, "run.finished", { reason: "completed" })], { status: "running", finishedAt: null })
  assert.equal(projection.lifecycle?.status, "running")
  assert.equal(projection.lifecycle?.outcome, null)
  assert.deepEqual(projection.messageParts.map(part => part.title), ["Run started", "terminal.exec"])
})

test("Run-OS and historical event titles share native copy without exposing lifecycle decisions to event presentation", async () => {
  const { agentMessageRunLines, agentMessageRunEventLabels } = await import("../../lib/generated/contracts/agent-message/index.ts")
  const { presentCodevalancheAgentStudioTimelineEvents } = await import("../../lib/agent/codevalancheAgentStudioTimelineEvents.ts")
  const pairs = [
    ["cancel_requested", "run.cancel.requested", "Cancel requested", "warning"],
    ["cancelled", "run.cancelled", "Run cancelled", "warning"],
    ["failed", "run.failed", "Run failed", "error"],
    ["finished", "run.finished", "Run finished", "info"],
  ] as const
  for (const [status, kind, title, tone] of pairs) {
    assert.equal(agentMessageRunLines[status].title, title)
    const label = agentMessageRunEventLabels[kind]
    assert.deepEqual(Object.keys(label).sort(), ["detail", "title", "tone"])
    assert.equal(label.title, title)
    const [item] = presentCodevalancheAgentStudioTimelineEvents(event(2, kind, {}), new Map())
    assert.equal(item.label, title)
    assert.equal(item.tone, tone)
  }
})
