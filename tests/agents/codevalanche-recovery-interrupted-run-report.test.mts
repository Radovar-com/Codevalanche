/**
 * The interrupted-session report: what finished, what changed on disk, what was
 * in flight.
 *
 * The whole value of this surface is that it does not round unknowns up. A tool
 * call that was running when the process died has an unknown outcome, and every
 * test here exists to stop it from being presented as done. Likewise a diff that
 * could not be read is reported as unreadable, never as "no files changed" --
 * an empty list where the truth is "we could not look" is the exact false
 * status this feature is supposed to eliminate.
 *
 * Every run state fed in was produced by the shipped run owner writing to the
 * shipped durable JSONL log, then replayed off the disk.
 */
import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheInterruptedRunReport,
  type CodevalancheRecoveryChangedFilesReading,
} from "../../lib/codevalanche/recovery/interruptedRunReport.ts"
import {
  driveFinishedRun,
  driveRunKilledMidTool,
  driveRunReconciledAfterRestart,
  driveRunWithOneDoneOneInFlight,
  tempRunLogRoot,
} from "../fixtures/codevalanche-recovery-interrupted-run-driver.mts"

const NO_FILES: CodevalancheRecoveryChangedFilesReading = { state: "available", files: [] }

function idsOf(entries: readonly { toolCallId: string }[]): string[] {
  return entries.map((entry) => entry.toolCallId).sort()
}

// --------------------------------------------------------------------------
// Buckets: the honesty core
// --------------------------------------------------------------------------

test("a tool call that was running at crash time is in flight, never finished", async () => {
  const { state } = await driveRunKilledMidTool(tempRunLogRoot("in-flight"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_dead",
    changedFiles: NO_FILES,
  })

  assert.deepEqual(idsOf(report.inFlight), ["tool_hung"])
  assert.deepEqual(report.finished, [])
  assert.deepEqual(report.failed, [])
  assert.deepEqual(report.unverified, [])
})

test("a reconciled interruption is reported as unverified, not as finished and not as failed", async () => {
  const { state } = await driveRunReconciledAfterRestart(tempRunLogRoot("reconciled"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_dead",
    changedFiles: NO_FILES,
  })

  assert.deepEqual(idsOf(report.unverified), ["tool_hung"])
  assert.deepEqual(report.finished, [])
  assert.deepEqual(report.failed, [])
  assert.equal(report.interruptedAt, "2026-08-24T12:00:00.000Z")
})

test("a run with one completed and one interrupted step reports them separately", async () => {
  const { state } = await driveRunWithOneDoneOneInFlight(tempRunLogRoot("mixed"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_dead",
    changedFiles: NO_FILES,
  })

  assert.deepEqual(idsOf(report.finished), ["tool_first"])
  assert.deepEqual(idsOf(report.inFlight), ["tool_second"])
  // The counts the surface renders must add up to the run's whole tool set, so
  // no step can quietly go missing from the summary.
  const accounted = report.finished.length + report.failed.length + report.inFlight.length + report.unverified.length
  assert.equal(accounted, state.toolCalls.length)
})

test("a cleanly finished run has nothing in flight and nothing to recover", async () => {
  const { state } = await driveFinishedRun(tempRunLogRoot("clean"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_dead",
    changedFiles: NO_FILES,
  })

  assert.equal(report.disposition, "clean")
  assert.deepEqual(idsOf(report.finished), ["tool_done"])
  assert.deepEqual(report.inFlight, [])
  assert.deepEqual(report.availableActions, [])
})

// --------------------------------------------------------------------------
// Disposition: status from the log, liveness from the process
// --------------------------------------------------------------------------

test("a running run whose worker is dead is interrupted even before the log says so", async () => {
  const { state } = await driveRunKilledMidTool(tempRunLogRoot("dead-worker"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_dead",
    changedFiles: NO_FILES,
  })
  // The log still says "running" and the report does not rewrite it...
  assert.equal(report.status, "running")
  // ...but what the user is shown accounts for the process being gone.
  assert.equal(report.disposition, "interrupted")
})

test("a running run whose worker is alive is still running and must not offer Continue", async () => {
  const { state } = await driveRunKilledMidTool(tempRunLogRoot("live-worker"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_live",
    changedFiles: NO_FILES,
  })
  assert.equal(report.disposition, "still_running")
  assert.equal(report.availableActions.includes("continue_safely"), false)
  assert.deepEqual([...report.availableActions].sort(), ["end_run", "review_changes"])
})

test("a run this app is working on is nothing to recover, so no card appears on a project switch", async () => {
  const { state } = await driveRunKilledMidTool(tempRunLogRoot("this-app"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_in_this_app",
    changedFiles: NO_FILES,
  })
  assert.equal(report.disposition, "clean")
  assert.deepEqual(report.availableActions, [])
})

// ui-1141 (9 Nov 2026): no live worker and no mark that a restart cut the run
// is a stopped run. It was "unknown" and opened a large panel with End run on
// every start over runs that had long finished.
test("unknown liveness on a run nothing marked as cut offers nothing", async () => {
  const { state } = await driveRunKilledMidTool(tempRunLogRoot("unknown-worker"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "unknown",
    changedFiles: NO_FILES,
  })
  assert.equal(report.disposition, "clean")
  assert.deepEqual(report.availableActions, [])
})

test("a reconciled interruption offers all three actions", async () => {
  const { state } = await driveRunReconciledAfterRestart(tempRunLogRoot("three-actions"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_dead",
    changedFiles: NO_FILES,
  })
  assert.deepEqual([...report.availableActions].sort(), ["continue_safely", "end_run", "review_changes"])
})

test("a live worker on an already-interrupted run still withholds Continue", async () => {
  // The log said interrupted, but something is running under that run id. Two
  // sources disagreeing is precisely when Continue is unsafe.
  const { state } = await driveRunReconciledAfterRestart(tempRunLogRoot("disagree"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_live",
    changedFiles: NO_FILES,
  })
  assert.equal(report.disposition, "still_running")
  assert.equal(report.availableActions.includes("continue_safely"), false)
})

// --------------------------------------------------------------------------
// Changed files
// --------------------------------------------------------------------------

test("an unreadable diff is reported unreadable, never as no files changed", async () => {
  const { state } = await driveRunKilledMidTool(tempRunLogRoot("diff-unavailable"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_dead",
    changedFiles: { state: "unavailable", reason: "not_a_git_repository" },
  })
  assert.equal(report.changedFiles.state, "unavailable")
  assert.ok(report.changedFiles.state === "unavailable")
  assert.equal(report.changedFiles.reason, "not_a_git_repository")
  assert.equal(report.hasReviewableChanges, false)
  // Review stays offered: "we could not read your changes" is itself the thing
  // the user most needs to see.
  assert.equal(report.availableActions.includes("review_changes"), true)
})

test("changed files are surfaced with their change kind and a stable order", async () => {
  const { state } = await driveRunKilledMidTool(tempRunLogRoot("diff-available"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_dead",
    changedFiles: {
      state: "available",
      files: [
        { path: "src/b.ts", change: "modified" },
        { path: "src/a.ts", change: "added" },
        { path: "src/c.ts", change: "deleted" },
      ],
    },
  })
  assert.ok(report.changedFiles.state === "available")
  assert.deepEqual(report.changedFiles.files.map((file) => file.path), ["src/a.ts", "src/b.ts", "src/c.ts"])
  assert.equal(report.changedFiles.files[0]?.change, "added")
  assert.equal(report.hasReviewableChanges, true)
})

test("an empty available diff says zero changes and is distinguishable from unreadable", async () => {
  const { state } = await driveRunKilledMidTool(tempRunLogRoot("diff-empty"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_dead",
    changedFiles: NO_FILES,
  })
  assert.equal(report.changedFiles.state, "available")
  assert.equal(report.hasReviewableChanges, false)
})

// --------------------------------------------------------------------------
// Shape
// --------------------------------------------------------------------------

test("the report carries the run id and workspace the durable log recorded", async () => {
  const { runId, state } = await driveRunKilledMidTool(tempRunLogRoot("identity"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_dead",
    changedFiles: NO_FILES,
  })
  assert.equal(report.runId, runId)
  assert.equal(report.conversationId, "conversation_1")
  assert.equal(report.workspaceRootRef, "local:/tmp/project")
})

test("an empty run state yields a clean report rather than throwing at launch", () => {
  const report = buildCodevalancheInterruptedRunReport({
    runState: null,
    liveness: "unknown",
    changedFiles: { state: "unavailable", reason: "no_run" },
  })
  assert.equal(report.disposition, "clean")
  assert.equal(report.runId, null)
  assert.deepEqual(report.availableActions, [])
})

test("operations carry the identity a user needs to recognise them", async () => {
  const { state } = await driveRunWithOneDoneOneInFlight(tempRunLogRoot("op-identity"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_dead",
    changedFiles: NO_FILES,
  })
  const inFlight = report.inFlight[0]
  assert.equal(inFlight?.toolCallId, "tool_second")
  assert.equal(inFlight?.capabilityId, "external_agent.run")
  assert.equal(inFlight?.providerId, "external-agent")
  assert.equal(inFlight?.startedAt, "2026-08-24T12:00:00.000Z")
})
