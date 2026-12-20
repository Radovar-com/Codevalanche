import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

/**
 * COR-Y round 2 (repetiție 1.1.78.6 r2, Proba Coordonator, worker "Export"): Stop reached the engine
 * (run.cancel.requested -> tool.failed -> run.cancelled), the transcript said "The run was stopped
 * before it produced an answer.", and right under it the live row stayed on "Canceling 0s".
 * The running-work stream dropped the ended run, the composer went idle, and the view stopped
 * reading the run while its last read still said `cancel_requested`. The read must go on until the
 * engine's end of the run is in.
 */
const RUN = "run_missions_export"
const base = { runId: RUN, pendingObservation: false, pendingHandoff: false, ownedRunId: null, opening: false }
const projection = (status: string) => ({ runId: RUN, status, childActivities: [] }) as never

test("a stopped worker is read until its projection is terminal, even after the stream calls it idle", async () => {
  const { shouldAgentChatObserveDesktopRun } = await import("../../app/studio/_components/containers/agentChatRunActivity.ts")
  for (const status of ["cancel_requested", "running", "running_external_agent"]) {
    assert.equal(shouldAgentChatObserveDesktopRun({ ...base, isRunning: false, projection: projection(status) }), true,
      `${status}: the run is not idle until the engine says it ended`)
  }
  for (const status of ["cancelled", "finished", "failed"]) {
    assert.equal(shouldAgentChatObserveDesktopRun({ ...base, isRunning: false, projection: projection(status) }), false,
      `${status}: an ended run is not read again`)
  }
  // Unchanged rules.
  assert.equal(shouldAgentChatObserveDesktopRun({ ...base, isRunning: true, projection: null }), true, "a running conversation is read")
  assert.equal(shouldAgentChatObserveDesktopRun({ ...base, isRunning: true, projection: projection("running"), ownedRunId: RUN }), false,
    "the run this tab drives itself is read by its own request")
  assert.equal(shouldAgentChatObserveDesktopRun({ ...base, isRunning: true, projection: projection("running"), opening: true }), false,
    "a run being opened is read by its opener")
  assert.equal(shouldAgentChatObserveDesktopRun({ ...base, isRunning: true, projection: projection("running"), pendingHandoff: true }), false,
    "a handoff that needs no observation keeps the poll off")
  assert.equal(shouldAgentChatObserveDesktopRun({ ...base, isRunning: false, projection: null, pendingObservation: true }), true,
    "a handoff that needs observation is read")
  assert.equal(shouldAgentChatObserveDesktopRun({ ...base, isRunning: false, projection: { ...projection("running"), runId: "run_other" } as never }), false,
    "a live projection of another run does not keep this run's read")
})

test("the run observation decides its read through that one rule", () => {
  const source = readFileSync(path.join(import.meta.dirname, "..", "..", "app", "studio", "_components", "containers", "useAgentChatRunObservation.ts"), "utf8")
  assert.match(source, /const shouldPoll = shouldAgentChatObserveDesktopRun\(\{/u)
  assert.match(source, /projection: desktopAgentProjection,/u)
})
