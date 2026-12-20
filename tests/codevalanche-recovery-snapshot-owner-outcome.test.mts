import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheSessionSnapshot } from "../lib/codevalanche/recovery/sessionSnapshotContract.ts"
import {
  createCodevalancheSessionRecoveryState,
  reduceCodevalancheSessionRecovery,
  type CodevalancheSessionRecoveryEvent,
  type CodevalancheSessionRecoveryState,
} from "../lib/codevalanche/recovery/sessionRecoveryStateMachine.ts"
import type { CodevalancheInterruptedRunReport } from "../lib/codevalanche/recovery/interruptedRunReport.ts"

function snapshot(runId: string, revision = 1) {
  return buildCodevalancheSessionSnapshot({
    revision,
    savedAt: "2026-10-24T08:00:00.000Z",
    writerId: "window-a",
    project: { workspaceId: "workspace-a", workspaceRoot: "C:/synthetic/project", label: "Project" },
    conversationId: `conversation-${runId}`,
    draft: null,
    run: { runId, observedStatus: "interrupted", correlationId: null, workspaceRoot: "C:/synthetic/project" },
  })
}

function report(runId: string): CodevalancheInterruptedRunReport {
  return {
    runId,
    conversationId: `conversation-${runId}`,
    workspaceRootRef: "local:C:/synthetic/project",
    status: "interrupted",
    liveness: "worker_dead",
    disposition: "interrupted",
    interruptedAt: "2026-10-24T08:00:00.000Z",
    finished: [], failed: [], inFlight: [], unverified: [],
    changedFiles: { state: "available", files: [] },
    hasReviewableChanges: false,
    availableActions: ["continue_safely", "review_changes", "end_run"],
  }
}

function loadRun(state: CodevalancheSessionRecoveryState, runId: string, revision = 1) {
  const loaded = reduceCodevalancheSessionRecovery(state, {
    type: "snapshot_loaded",
    load: { state: "loaded", source: "current", snapshot: snapshot(runId, revision), degraded: [] },
  })
  return reduceCodevalancheSessionRecovery(loaded, { type: "report_ready", report: report(runId) })
}

const settledCases: { label: string; action: "end_run" | "continue_safely"; outcome: CodevalancheSessionRecoveryEvent; phase: string }[] = [
  { label: "verified stop", action: "end_run", outcome: { type: "stop_settled", outcome: { state: "stopped", escalatedToKill: false } }, phase: "stopped" },
  { label: "failed stop", action: "end_run", outcome: { type: "stop_settled", outcome: { state: "stop_failed", reason: "old_run_stop_failed", survivors: [] } }, phase: "stop_failed" },
  { label: "completed resume", action: "continue_safely", outcome: { type: "resume_settled", result: { state: "performed" } }, phase: "resumed" },
]

for (const scenario of settledCases) {
  test(`a ${scenario.label} cannot become the outcome of a newly loaded run`, () => {
    let state = loadRun(createCodevalancheSessionRecoveryState(), "run-a")
    state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: scenario.action })
    // While the action request was pending, autosave moved the durable session
    // to run B. The active hook settles A and then refreshes the durable record.
    state = reduceCodevalancheSessionRecovery(state, scenario.outcome)
    assert.equal(state.phase, scenario.phase)
    state = loadRun(state, "run-b", 2)

    assert.equal(state.snapshot?.run?.runId, "run-b")
    assert.equal(state.report?.runId, "run-b")
    assert.equal(state.phase, "interrupted", "run B has no verified result from run A")
    assert.deepEqual(state.availableActions, ["continue_safely", "review_changes", "end_run"])
    assert.equal(state.error, null, "run A's failure must not be attributed to run B")
  })

  test(`a same-run refresh still preserves its ${scenario.label} for the user`, () => {
    let state = loadRun(createCodevalancheSessionRecoveryState(), "run-a")
    state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: scenario.action })
    state = reduceCodevalancheSessionRecovery(state, scenario.outcome)
    const before = state
    state = loadRun(state, "run-a", 2)

    assert.equal(state.phase, scenario.phase)
    assert.equal(state.error, before.error)
    assert.deepEqual(state.availableActions, before.availableActions)
  })
}

test("dismissing run A does not dismiss a newly recovered run B", () => {
  let state = loadRun(createCodevalancheSessionRecoveryState(), "run-a")
  state = reduceCodevalancheSessionRecovery(state, { type: "dismissed" })
  state = loadRun(state, "run-b", 2)
  assert.equal(state.phase, "interrupted")
  assert.deepEqual(state.availableActions, ["continue_safely", "review_changes", "end_run"])
})

function failedOldRun() {
  let state = loadRun(createCodevalancheSessionRecoveryState(), "run-a")
  state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "end_run" })
  return reduceCodevalancheSessionRecovery(state, {
    type: "stop_settled",
    outcome: { state: "stop_failed", reason: "old_run_stop_failed", survivors: [{ pid: 1234, startFingerprint: "a".repeat(64) }] },
  })
}

test("loading a session without a run drops the previous run's outcome and survivors", () => {
  let state = reduceCodevalancheSessionRecovery(failedOldRun(), {
    type: "snapshot_loaded",
    load: { state: "loaded", source: "current", snapshot: { ...snapshot("run-b", 2), run: null }, degraded: [] },
  })
  const clean: CodevalancheInterruptedRunReport = {
    ...report("run-b"), runId: null, status: "idle", disposition: "clean", availableActions: [],
  }
  state = reduceCodevalancheSessionRecovery(state, { type: "report_ready", report: clean })
  assert.equal(state.phase, "clean")
  assert.equal(state.error, null)
  assert.deepEqual(state.stopSurvivors, [])
  assert.deepEqual(state.availableActions, [])
})

test("an absent snapshot does not retain a previous run's error or report", () => {
  const state = reduceCodevalancheSessionRecovery(failedOldRun(), {
    type: "snapshot_loaded", load: { state: "empty" },
  })
  assert.equal(state.phase, "clean")
  assert.equal(state.snapshot, null)
  assert.equal(state.report, null)
  assert.equal(state.error, null)
  assert.deepEqual(state.stopSurvivors, [])
})

test("an unreadable replacement snapshot reports corruption without a previous run's outcome", () => {
  const state = reduceCodevalancheSessionRecovery(failedOldRun(), {
    type: "snapshot_loaded",
    load: { state: "corrupt", reason: "current_unreadable", previousReason: "previous_checksum_mismatch" },
  })
  assert.equal(state.phase, "unrecoverable")
  assert.equal(state.snapshotNotice, "current_unreadable;previous_checksum_mismatch")
  assert.equal(state.snapshot, null)
  assert.equal(state.report, null)
  assert.equal(state.error, null)
  assert.deepEqual(state.stopSurvivors, [])
})
