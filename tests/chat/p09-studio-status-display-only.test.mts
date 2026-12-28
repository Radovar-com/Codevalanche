import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { readCodevalancheAgentRunStatusCapabilities } from "../../lib/agent/codevalancheAgentRunStatusTable.ts"
import { projectStudioStatus } from "../../lib/agent/codevalancheAgentStudioRunHistory.ts"
import { buildCodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import { presentCodevalancheAgentStudioSendDecisions } from "../../lib/agent/codevalancheChatStudioPresentation.ts"

/**
 * P09 P7: the Studio status (`projectStudioStatus`) and the Stop card's state
 * are display only. Their `state` is always the engine's, and the lifecycle of
 * the status they show -- how the turn ended (`outcome`), whether the run's end
 * is recorded (`terminal`), whether a new Stop is taken (`acceptsStop`) -- is
 * the row of the engine's own status. A Studio sub-status (remote approval,
 * external agent, diff ready, diff decided) only names a moment the engine's
 * status already allows; it never moves the run's lifecycle.
 */

const NATIVE_STATUSES: CodevalancheAgentRunState["status"][] = [
  "idle", "running", "waiting_approval", "waiting_user_input", "cancel_requested", "interrupted", "finished", "failed", "cancelled",
]

const remoteApproval = { approvalId: "ap_1" } as never
const externalDiff = { toolCallId: "tc_external" } as never
const decidedDiff = { result: "applied" } as never

const SUB_STATUSES = [
  { name: "none", pendingRemoteApproval: null, runningExternalToolCallId: null, externalDiff: null, externalDiffDecision: null },
  { name: "remote approval", pendingRemoteApproval: remoteApproval, runningExternalToolCallId: null, externalDiff: null, externalDiffDecision: null },
  { name: "external agent", pendingRemoteApproval: null, runningExternalToolCallId: "tc_external", externalDiff: null, externalDiffDecision: null },
  { name: "diff ready", pendingRemoteApproval: null, runningExternalToolCallId: null, externalDiff, externalDiffDecision: null },
  { name: "diff decided", pendingRemoteApproval: null, runningExternalToolCallId: null, externalDiff, externalDiffDecision: decidedDiff },
  { name: "all", pendingRemoteApproval: remoteApproval, runningExternalToolCallId: "tc_external", externalDiff, externalDiffDecision: decidedDiff },
]

function lifecycle(status: string) {
  const row = readCodevalancheAgentRunStatusCapabilities(status)
  assert.ok(row, `the table has a row for ${status}`)
  return { outcome: row.outcome, terminal: row.terminal, acceptsStop: row.acceptsStop }
}

test("the shown Studio status keeps the engine status's outcome, terminal and acceptsStop, for every native status and sub-status", () => {
  const broken: string[] = []
  for (const native of NATIVE_STATUSES) {
    for (const sub of SUB_STATUSES) {
      const { name, ...facts } = sub
      const shown = projectStudioStatus({ state: { runId: "run_p7", status: native }, ...facts })
      const expected = lifecycle(native)
      const actual = lifecycle(shown)
      if (JSON.stringify(actual) !== JSON.stringify(expected)) broken.push(`${native} + ${name} -> ${shown}`)
    }
  }
  assert.deepEqual(broken, [])
})

test("a sub-status still names the moment while the engine's status allows it", () => {
  assert.equal(projectStudioStatus({ ...SUB_STATUSES[1]!, state: { runId: "run_p7", status: "running" } }), "waiting_remote_approval")
  assert.equal(projectStudioStatus({ ...SUB_STATUSES[2]!, state: { runId: "run_p7", status: "running" } }), "running_external_agent")
  assert.equal(projectStudioStatus({ ...SUB_STATUSES[4]!, state: { runId: "run_p7", status: "finished" } }), "external_diff_decided")
  assert.equal(projectStudioStatus({ ...SUB_STATUSES[0]!, state: { runId: "run_p7", status: "waiting_approval" } }), "running")
})

function runState(status: CodevalancheAgentRunState["status"], cancelRequested: boolean): CodevalancheAgentRunState {
  return { ...createEmptyCodevalancheAgentRunState(), runId: "run_p7", status, cancelRequested }
}

test("the Stop card says a Stop is under way only while the engine's run has not ended", () => {
  for (const status of ["finished", "failed", "interrupted"] as const) {
    const projection = buildCodevalancheAgentStudioProjection({ state: runState(status, true) })
    assert.equal(projection.cancellation.phase, "none", `${status} with cancelRequested`)
    assert.equal(projection.cancellation.requested, false, `${status} with cancelRequested`)
  }
  assert.equal(buildCodevalancheAgentStudioProjection({ state: runState("cancelled", true) }).cancellation.phase, "cancelled")
  assert.equal(buildCodevalancheAgentStudioProjection({ state: runState("cancel_requested", true) }).cancellation.requested, true)
  assert.equal(buildCodevalancheAgentStudioProjection({ state: runState("running", true) }).cancellation.requested, true)
  assert.equal(buildCodevalancheAgentStudioProjection({ state: runState("running", false) }).cancellation.phase, "none")
})

test("the Send stream's decision frame presents the Stop card from the engine's status the same way", () => {
  const previous = buildCodevalancheAgentStudioProjection({ state: runState("running", false) })
  const decisions = (status: CodevalancheAgentRunState["status"]) => ({
    status, cancelRequested: true, pendingApprovalIds: [], requestedApprovalToolIds: [], question: null,
    planId: null, runningExternalToolCallId: null, activeTool: null,
  })
  assert.equal(presentCodevalancheAgentStudioSendDecisions(previous, decisions("finished"), []).cancellation.phase, "none")
  assert.equal(presentCodevalancheAgentStudioSendDecisions(previous, decisions("failed"), []).cancellation.phase, "none")
  assert.equal(presentCodevalancheAgentStudioSendDecisions(previous, decisions("running"), []).cancellation.phase, "requested")
  assert.equal(presentCodevalancheAgentStudioSendDecisions(previous, decisions("cancelled"), []).cancellation.phase, "cancelled")
})

test("the admitted turn keeps its engine selector across reconnect and an explicit unbound result clears stale choices", () => {
  const turnModel = {
    selectedModelId: "turn-selector",
    modelChoice: { harnessId: "claude-code" as const, driverId: "claude-code", connectionId: "connected", modelId: "haiku" },
  }
  const state = {
    ...createEmptyCodevalancheAgentRunState(), runId: "run_model", status: "running" as const,
    engine: { ...turnModel, source: "manual" as const, selectedModelId: "stale-selector" },
    turnModel,
  }
  assert.deepEqual(buildCodevalancheAgentStudioProjection({ state }).runModelBinding, turnModel)
  const unbound = buildCodevalancheAgentStudioProjection({ state: { ...state, turnModel: null } })
  assert.equal(unbound.runModelBinding, undefined)
  assert.equal(unbound.runProviderDriverId, undefined)
})

test("only the engine distinguishes an app closure from an ordinary Stop, even on a partial event page", () => {
  const state = runState("cancelled", false)
  const closed = { phase: "cancelled" as const, whenClosed: true }
  const summary = "Stopped when Codevalanche closed."
  const snapshot = buildCodevalancheAgentStudioProjection({ state: { ...state, stopBoundary: closed }, events: [] })
  assert.equal(snapshot.summary, summary)
  const ordinary = { phase: "cancelled" as const }
  const events = [{ seq: 1, runId: state.runId, kind: "run.cancel.requested", payloadV: 1, payload: { reason: "stopped_when_codevalanche_closed" } }] as never
  assert.notEqual(buildCodevalancheAgentStudioProjection({ state: { ...state, stopBoundary: ordinary }, events }).summary, summary)
  const decisions = {
    status: "cancelled" as const, cancelRequested: false, pendingApprovalIds: [], requestedApprovalToolIds: [], question: null,
    planId: null, runningExternalToolCallId: null, activeTool: null,
  }
  assert.equal(presentCodevalancheAgentStudioSendDecisions(snapshot, decisions, [], closed).summary, summary)
  assert.notEqual(presentCodevalancheAgentStudioSendDecisions(snapshot, decisions, events, ordinary).summary, summary)
})
