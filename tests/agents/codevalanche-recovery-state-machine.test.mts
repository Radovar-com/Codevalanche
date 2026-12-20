/**
 * The recovery state machine: every state the user can be shown, and the only
 * transitions that reach them.
 *
 * Two properties carry the whole feature:
 *
 *   An action that is not currently available is REFUSED. Continue is withheld
 *   whenever something might still be running, and the machine is where that
 *   is enforced -- a surface that renders a stale button cannot talk its way in.
 *
 *   A terminal state is only entered on the corresponding real outcome.
 *   `stopped` requires a verified stop, `resumed` requires a performed resume.
 *   There is no transition from "we asked" to "it happened".
 */
import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheSessionSnapshot } from "../../lib/codevalanche/recovery/sessionSnapshotContract.ts"
import { buildCodevalancheInterruptedRunReport } from "../../lib/codevalanche/recovery/interruptedRunReport.ts"
import {
  createCodevalancheSessionRecoveryState,
  reduceCodevalancheSessionRecovery,
} from "../../lib/codevalanche/recovery/sessionRecoveryStateMachine.ts"
import {
  driveFinishedRun,
  driveRunKilledMidTool,
  driveRunReconciledAfterRestart,
  tempRunLogRoot,
} from "../fixtures/codevalanche-recovery-interrupted-run-driver.mts"

const SNAPSHOT = buildCodevalancheSessionSnapshot({
  revision: 12,
  savedAt: "2026-08-24T10:00:00.000Z",
  writerId: "window-a",
  project: { workspaceId: "ws_1", workspaceRoot: "/tmp/project", label: "Project" },
  conversationId: "conversation_1",
  draft: {
    draftId: "ccd_1",
    body: "the sentence I had not sent yet",
    updatedAt: "2026-08-24T10:00:00.000Z",
    modelId: "m",
    mode: "chat",
    attachmentIds: [],
    references: [],
  },
  run: { runId: "run_killed_mid_tool", observedStatus: "running", correlationId: null, workspaceRoot: "/tmp/project" },
})

async function interruptedReport(label: string) {
  const { state } = await driveRunReconciledAfterRestart(tempRunLogRoot(label))
  return buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_dead",
    changedFiles: { state: "available", files: [{ path: "src/a.ts", change: "modified" }] },
  })
}

async function stillRunningReport(label: string) {
  const { state } = await driveRunKilledMidTool(tempRunLogRoot(label))
  return buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_live",
    changedFiles: { state: "available", files: [] },
  })
}

function loadedSnapshot() {
  return {
    type: "snapshot_loaded" as const,
    load: { state: "loaded" as const, source: "current" as const, snapshot: SNAPSHOT, degraded: [] },
  }
}

async function atInterrupted(label: string) {
  let state = reduceCodevalancheSessionRecovery(createCodevalancheSessionRecoveryState(), loadedSnapshot())
  state = reduceCodevalancheSessionRecovery(state, { type: "report_ready", report: await interruptedReport(label) })
  assert.equal(state.phase, "interrupted")
  return state
}

// --------------------------------------------------------------------------
// Entry
// --------------------------------------------------------------------------

test("a fresh machine is inspecting and offers nothing until it has looked", () => {
  const state = createCodevalancheSessionRecoveryState()
  assert.equal(state.phase, "inspecting")
  assert.deepEqual(state.availableActions, [])
  assert.equal(state.snapshot, null)
})

test("an empty session settles clean with nothing to recover", () => {
  const state = reduceCodevalancheSessionRecovery(createCodevalancheSessionRecoveryState(), {
    type: "snapshot_loaded",
    load: { state: "empty" },
  })
  assert.equal(state.phase, "clean")
  assert.deepEqual(state.availableActions, [])
})

test("a recovered-from-previous snapshot still restores the session and says it degraded", () => {
  const state = reduceCodevalancheSessionRecovery(createCodevalancheSessionRecoveryState(), {
    type: "snapshot_loaded",
    load: {
      state: "recovered",
      source: "previous",
      snapshot: SNAPSHOT,
      degraded: [],
      reason: "current_checksum_mismatch",
    },
  })
  assert.equal(state.snapshot?.draft?.body, "the sentence I had not sent yet")
  assert.equal(state.snapshotSource, "previous")
  assert.equal(state.snapshotNotice, "current_checksum_mismatch")
})

test("a corrupt session is unrecoverable and says so instead of pretending it was empty", () => {
  const state = reduceCodevalancheSessionRecovery(createCodevalancheSessionRecoveryState(), {
    type: "snapshot_loaded",
    load: { state: "corrupt", reason: "current_unreadable", previousReason: "previous_unreadable" },
  })
  assert.equal(state.phase, "unrecoverable")
  assert.equal(state.snapshot, null)
  assert.match(state.snapshotNotice ?? "", /current_unreadable/u)
})

test("a degraded draft is named so the surface can say what it could not read", () => {
  const state = reduceCodevalancheSessionRecovery(createCodevalancheSessionRecoveryState(), {
    type: "snapshot_loaded",
    load: { state: "loaded", source: "current", snapshot: SNAPSHOT, degraded: ["draft_unreadable"] },
  })
  assert.deepEqual(state.degraded, ["draft_unreadable"])
})

// --------------------------------------------------------------------------
// Disposition drives what is offered
// --------------------------------------------------------------------------

test("an interrupted run offers all three actions", async () => {
  const state = await atInterrupted("sm-interrupted")
  assert.deepEqual([...state.availableActions].sort(), ["continue_safely", "end_run", "review_changes"])
})

test("a still-running run offers review and end, never continue", async () => {
  let state = reduceCodevalancheSessionRecovery(createCodevalancheSessionRecoveryState(), loadedSnapshot())
  state = reduceCodevalancheSessionRecovery(state, { type: "report_ready", report: await stillRunningReport("sm-running") })
  assert.equal(state.phase, "still_running")
  assert.deepEqual([...state.availableActions].sort(), ["end_run", "review_changes"])
})

test("a finished run leaves the phase clean with no recovery prompt", async () => {
  const { state: runState } = await driveFinishedRun(tempRunLogRoot("sm-clean"))
  let state = reduceCodevalancheSessionRecovery(createCodevalancheSessionRecoveryState(), loadedSnapshot())
  state = reduceCodevalancheSessionRecovery(state, {
    type: "report_ready",
    report: buildCodevalancheInterruptedRunReport({
      runState,
      liveness: "worker_dead",
      changedFiles: { state: "available", files: [] },
    }),
  })
  assert.equal(state.phase, "clean")
  // The session is still restored even though there is nothing to recover.
  assert.equal(state.snapshot?.conversationId, "conversation_1")
})

// --------------------------------------------------------------------------
// Actions are refused when unavailable
// --------------------------------------------------------------------------

test("continuing a still-running run is refused and changes nothing", async () => {
  let state = reduceCodevalancheSessionRecovery(createCodevalancheSessionRecoveryState(), loadedSnapshot())
  state = reduceCodevalancheSessionRecovery(state, { type: "report_ready", report: await stillRunningReport("sm-refuse") })

  const attempted = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "continue_safely" })
  assert.equal(attempted.phase, "still_running")
  assert.equal(attempted.error, "action_not_available:continue_safely")
  assert.deepEqual({ ...attempted, error: null }, { ...state, error: null })
})

test("an action requested before the report has arrived is refused", () => {
  const state = reduceCodevalancheSessionRecovery(createCodevalancheSessionRecoveryState(), loadedSnapshot())
  const attempted = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "continue_safely" })
  assert.equal(attempted.error, "action_not_available:continue_safely")
  assert.equal(attempted.phase, "inspecting")
})

test("a stale error is cleared once a real action is accepted", async () => {
  let state = await atInterrupted("sm-clear-error")
  state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "continue_safely" })
  assert.equal(state.error, null)
})

// --------------------------------------------------------------------------
// Resume
// --------------------------------------------------------------------------

test("continue moves to resuming and only reaches resumed on a performed result", async () => {
  let state = await atInterrupted("sm-resume")
  state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "continue_safely" })
  assert.equal(state.phase, "resuming")
  assert.deepEqual(state.availableActions, [], "no second action while a resume is in flight")

  state = reduceCodevalancheSessionRecovery(state, { type: "resume_settled", result: { state: "performed" } })
  assert.equal(state.phase, "resumed")
})

test("a resume that was already performed is resumed, not an error", async () => {
  let state = await atInterrupted("sm-resume-dup")
  state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "continue_safely" })
  state = reduceCodevalancheSessionRecovery(state, { type: "resume_settled", result: { state: "already_performed" } })
  assert.equal(state.phase, "resumed")
})

test("an uncertain resume does not become resumed and keeps the decision with the user", async () => {
  let state = await atInterrupted("sm-resume-uncertain")
  state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "continue_safely" })
  state = reduceCodevalancheSessionRecovery(state, {
    type: "resume_settled",
    result: { state: "uncertain", claimedAt: "2026-08-24T10:00:00.000Z" },
  })
  assert.equal(state.phase, "resume_uncertain")
  assert.notEqual(state.phase, "resumed")
  // Review and End stay reachable; only blind Continue is gone.
  assert.deepEqual([...state.availableActions].sort(), ["end_run", "review_changes"])
})

test("a failed resume reports failure and does not claim the run continued", async () => {
  let state = await atInterrupted("sm-resume-failed")
  state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "continue_safely" })
  state = reduceCodevalancheSessionRecovery(state, {
    type: "resume_settled",
    result: { state: "failed", reason: "event_log_read_only" },
  })
  assert.equal(state.phase, "resume_failed")
  assert.equal(state.error, "event_log_read_only")
})

// --------------------------------------------------------------------------
// Stop
// --------------------------------------------------------------------------

test("end run reaches stopped only on a verified stop", async () => {
  let state = await atInterrupted("sm-stop")
  state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "end_run" })
  assert.equal(state.phase, "stopping")

  state = reduceCodevalancheSessionRecovery(state, {
    type: "stop_settled",
    outcome: { state: "stopped", escalatedToKill: true },
  })
  assert.equal(state.phase, "stopped")
  assert.equal(state.stopEscalatedToKill, true)
})

test("a stop that failed lands in stop_failed with the survivors, never in stopped", async () => {
  let state = await atInterrupted("sm-stop-failed")
  state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "end_run" })
  state = reduceCodevalancheSessionRecovery(state, {
    type: "stop_settled",
    outcome: {
      state: "stop_failed",
      reason: "still_running_after_kill",
      survivors: [{ pid: 4242, startFingerprint: "a".repeat(64), label: "agent" }],
    },
  })
  assert.equal(state.phase, "stop_failed")
  assert.notEqual(state.phase, "stopped")
  assert.deepEqual(state.stopSurvivors.map((ref) => ref.pid), [4242])
  assert.equal(state.error, "still_running_after_kill")
})

test("an unverifiable stop is its own state, distinct from both stopped and failed", async () => {
  let state = await atInterrupted("sm-stop-unverified")
  state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "end_run" })
  state = reduceCodevalancheSessionRecovery(state, {
    type: "stop_settled",
    outcome: {
      state: "stop_unverified",
      reason: "liveness_probe_failed",
      undetermined: [{ pid: 4242, startFingerprint: null }],
    },
  })
  assert.equal(state.phase, "stop_unverified")
  assert.equal(state.error, "liveness_probe_failed")
})

test("end run stays available after a failed stop so the user can try again", async () => {
  let state = await atInterrupted("sm-stop-retry")
  state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "end_run" })
  state = reduceCodevalancheSessionRecovery(state, {
    type: "stop_settled",
    outcome: { state: "stop_failed", reason: "still_running_after_kill", survivors: [] },
  })
  assert.equal(state.availableActions.includes("end_run"), true)
})

test("a settled stop ignores a late duplicate outcome instead of flapping", async () => {
  let state = await atInterrupted("sm-stop-late")
  state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "end_run" })
  state = reduceCodevalancheSessionRecovery(state, {
    type: "stop_settled",
    outcome: { state: "stopped", escalatedToKill: false },
  })
  const afterLate = reduceCodevalancheSessionRecovery(state, {
    type: "stop_settled",
    outcome: { state: "stop_failed", reason: "still_running_after_kill", survivors: [] },
  })
  assert.equal(afterLate.phase, "stopped", "a stop already verified cannot be un-verified by a stale message")
})

// --------------------------------------------------------------------------
// Review
// --------------------------------------------------------------------------

test("review is read-only: it never leaves the run in a resuming or stopping state", async () => {
  let state = await atInterrupted("sm-review")
  state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "review_changes" })
  assert.equal(state.phase, "reviewing")
  assert.equal(state.availableActions.includes("continue_safely"), true)
  assert.equal(state.availableActions.includes("end_run"), true)
})

test("leaving review returns to the disposition the report described", async () => {
  let state = await atInterrupted("sm-review-back")
  state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "review_changes" })
  state = reduceCodevalancheSessionRecovery(state, { type: "review_closed" })
  assert.equal(state.phase, "interrupted")
})

// --------------------------------------------------------------------------
// The session survives every recovery outcome
// --------------------------------------------------------------------------

test("the draft and conversation survive every terminal recovery phase", async () => {
  const outcomes = [
    { type: "resume_settled", result: { state: "performed" } },
    { type: "resume_settled", result: { state: "failed", reason: "nope" } },
    { type: "stop_settled", outcome: { state: "stopped", escalatedToKill: false } },
    {
      type: "stop_settled",
      outcome: { state: "stop_failed", reason: "still_running_after_kill", survivors: [] },
    },
  ] as const

  for (const [index, settle] of outcomes.entries()) {
    let state = await atInterrupted(`sm-survives-${index}`)
    state = reduceCodevalancheSessionRecovery(state, {
      type: "action_requested",
      action: settle.type === "resume_settled" ? "continue_safely" : "end_run",
    })
    state = reduceCodevalancheSessionRecovery(state, settle)
    assert.equal(
      state.snapshot?.draft?.body,
      "the sentence I had not sent yet",
      `phase ${state.phase} dropped the unsent draft`,
    )
    assert.equal(state.snapshot?.conversationId, "conversation_1")
  }
})

test("dismissing the prompt keeps the restored session and only clears the recovery UI", async () => {
  let state = await atInterrupted("sm-dismiss")
  state = reduceCodevalancheSessionRecovery(state, { type: "dismissed" })
  assert.equal(state.phase, "dismissed")
  assert.equal(state.snapshot?.draft?.body, "the sentence I had not sent yet")
  assert.deepEqual(state.availableActions, [])
})

test("an unknown event leaves the state untouched rather than resetting it", async () => {
  const state = await atInterrupted("sm-unknown-event")
  const after = reduceCodevalancheSessionRecovery(state, { type: "nonsense" } as never)
  assert.deepEqual(after, state)
})

// --------------------------------------------------------------------------
// A refresh must not erase what the user just did
// --------------------------------------------------------------------------

/**
 * Regression from the packaged app. Every action re-reads the report, and the
 * refresh was overwriting the phase with the run's current disposition -- so a
 * failed stop flashed and then reverted to "interrupted", hiding the reason it
 * failed, which is the one thing the user needed to read.
 */
test("a refresh after a failed stop does not revert the panel to interrupted", async () => {
  let state = await atInterrupted("sm-refresh-stop-failed")
  state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "end_run" })
  state = reduceCodevalancheSessionRecovery(state, {
    type: "stop_settled",
    outcome: {
      state: "stop_failed",
      reason: "still_running_after_kill",
      survivors: [{ pid: 4242, startFingerprint: "a".repeat(64) }],
    },
  })

  const refreshed = reduceCodevalancheSessionRecovery(state, {
    type: "report_ready",
    report: await interruptedReport("sm-refresh-stop-failed-2"),
  })
  assert.equal(refreshed.phase, "stop_failed")
  assert.equal(refreshed.error, "still_running_after_kill")
  assert.deepEqual(refreshed.stopSurvivors.map((ref) => ref.pid), [4242])
})

test("an outcome refresh keeps the recovered draft when autosave publishes an empty live composer", async () => {
  let state = await atInterrupted("sm-refresh-preserves-recovered-draft")
  state = reduceCodevalancheSessionRecovery(state, { type: "action_requested", action: "end_run" })
  state = reduceCodevalancheSessionRecovery(state, {
    type: "stop_settled",
    outcome: { state: "stop_failed", reason: "run_lease_held", survivors: [] },
  })

  const autosaved = buildCodevalancheSessionSnapshot({
    ...SNAPSHOT,
    revision: SNAPSHOT.revision + 1,
    savedAt: "2026-08-24T10:01:00.000Z",
    draft: { ...SNAPSHOT.draft!, body: "" },
  })
  const refreshed = reduceCodevalancheSessionRecovery(state, {
    type: "snapshot_loaded",
    load: { state: "loaded", source: "current", snapshot: autosaved, degraded: [] },
  })

  assert.equal(refreshed.phase, "stop_failed")
  assert.equal(refreshed.snapshot?.draft?.body, "the sentence I had not sent yet")
})

test("a refresh keeps every outcome phase, so no action silently disappears", async () => {
  const base = await atInterrupted("sm-refresh-all")
  const outcomes = [
    { action: "end_run", event: { type: "stop_settled", outcome: { state: "stopped", escalatedToKill: false } }, phase: "stopped" },
    {
      action: "end_run",
      event: { type: "stop_settled", outcome: { state: "stop_unverified", reason: "liveness_probe_failed", undetermined: [] } },
      phase: "stop_unverified",
    },
    { action: "continue_safely", event: { type: "resume_settled", result: { state: "performed" } }, phase: "resumed" },
    {
      action: "continue_safely",
      event: { type: "resume_settled", result: { state: "failed", reason: "nope" } },
      phase: "resume_failed",
    },
    {
      action: "continue_safely",
      event: { type: "resume_settled", result: { state: "uncertain", claimedAt: "2026-08-24T10:00:00.000Z" } },
      phase: "resume_uncertain",
    },
  ] as const

  const report = await interruptedReport("sm-refresh-all-report")
  for (const outcome of outcomes) {
    let state = reduceCodevalancheSessionRecovery(base, { type: "action_requested", action: outcome.action })
    state = reduceCodevalancheSessionRecovery(state, outcome.event)
    assert.equal(state.phase, outcome.phase)
    const refreshed = reduceCodevalancheSessionRecovery(state, { type: "report_ready", report })
    assert.equal(refreshed.phase, outcome.phase, `a refresh erased the ${outcome.phase} outcome`)
    // The report itself still updates behind the held phase.
    assert.equal(refreshed.report, report)
  }
})

test("a refresh still updates the phase while the user has not acted", async () => {
  const state = await atInterrupted("sm-refresh-live")
  const refreshed = reduceCodevalancheSessionRecovery(state, {
    type: "report_ready",
    report: await stillRunningReport("sm-refresh-live-2"),
  })
  assert.equal(refreshed.phase, "still_running")
})
