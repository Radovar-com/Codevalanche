/**
 * Regression: recovery must not eat the run it exists to surface.
 *
 * Found by driving the packaged app. After a crash the window reopens, the
 * panel renders the interrupted run, and autosave then writes a fresh snapshot
 * for the session now on screen -- with no run pointer, because the crashed
 * window's run id lived in ITS localStorage. One overwrite later the durable
 * record no longer names the interrupted run, and the next relaunch shows a
 * clean session over a run that never finished.
 *
 * The end-to-end version of this is at the bottom: seed an interrupted session,
 * autosave over it the way the reopened window does, and reload. The run must
 * still be there.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { buildCodevalancheInterruptedRunReport } from "../../lib/codevalanche/recovery/interruptedRunReport.ts"
import { createCodevalancheSessionAutosaveCoordinator } from "../../lib/codevalanche/recovery/sessionAutosaveCoordinator.ts"
import { resolveCodevalancheSessionRunPointer } from "../../lib/codevalanche/recovery/sessionRunPointerCarry.ts"
import {
  buildCodevalancheSessionSnapshot,
  type CodevalancheSessionRunPointer,
} from "../../lib/codevalanche/recovery/sessionSnapshotContract.ts"
import { createCodevalancheSessionSnapshotStore } from "../../lib/codevalanche/recovery/sessionSnapshotStore.ts"
import {
  driveFinishedRun,
  driveRunReconciledAfterRestart,
  tempRunLogRoot,
} from "../fixtures/codevalanche-recovery-interrupted-run-driver.mts"

const LOCAL: CodevalancheSessionRunPointer = {
  runId: "run_local",
  observedStatus: "running",
  correlationId: null,
  workspaceRoot: "/tmp/project",
}
const RECOVERED: CodevalancheSessionRunPointer = {
  runId: "run_recovered",
  observedStatus: "running",
  correlationId: null,
  workspaceRoot: "/tmp/project",
}

test("a live local run always wins, because it is what this window is doing", () => {
  const pointer = resolveCodevalancheSessionRunPointer({
    localRun: LOCAL,
    recoveredRun: RECOVERED,
    recoveryDisposition: "interrupted",
  })
  assert.equal(pointer?.runId, "run_local")
})

test("an interrupted run is carried forward even with nothing local pointing at it", () => {
  const pointer = resolveCodevalancheSessionRunPointer({
    localRun: null,
    recoveredRun: RECOVERED,
    recoveryDisposition: "interrupted",
  })
  assert.equal(pointer?.runId, "run_recovered")
})

test("a still-running run is carried forward", () => {
  const pointer = resolveCodevalancheSessionRunPointer({
    localRun: null,
    recoveredRun: RECOVERED,
    recoveryDisposition: "still_running",
  })
  assert.equal(pointer?.runId, "run_recovered")
})

test("a run of unknown disposition is carried forward, because dropping it is a guess", () => {
  const pointer = resolveCodevalancheSessionRunPointer({
    localRun: null,
    recoveredRun: RECOVERED,
    recoveryDisposition: "unknown",
  })
  assert.equal(pointer?.runId, "run_recovered")
})

test("before the report arrives the pointer is kept, not dropped on a guess", () => {
  const pointer = resolveCodevalancheSessionRunPointer({
    localRun: null,
    recoveredRun: RECOVERED,
    recoveryDisposition: null,
  })
  assert.equal(pointer?.runId, "run_recovered")
})

test("a settled run is finally released", () => {
  const pointer = resolveCodevalancheSessionRunPointer({
    localRun: null,
    recoveredRun: RECOVERED,
    recoveryDisposition: "clean",
  })
  assert.equal(pointer, null)
})

test("no run anywhere stays no run", () => {
  assert.equal(
    resolveCodevalancheSessionRunPointer({ localRun: null, recoveredRun: null, recoveryDisposition: "interrupted" }),
    null,
  )
})

test("the disposition is taken from the report, not from the snapshot's stale status", async () => {
  const { state } = await driveRunReconciledAfterRestart(tempRunLogRoot("carry-truth"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_dead",
    changedFiles: { state: "available", files: [] },
  })
  // The snapshot claims the run finished. The log says otherwise, and the log
  // is what decides whether the pointer may be released.
  const pointer = resolveCodevalancheSessionRunPointer({
    localRun: null,
    recoveredRun: { ...RECOVERED, observedStatus: "finished" },
    recoveryDisposition: report.disposition,
  })
  assert.equal(pointer?.runId, "run_recovered")
})

test("a genuinely finished run is released even if the snapshot still says running", async () => {
  const { state } = await driveFinishedRun(tempRunLogRoot("carry-finished"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_dead",
    changedFiles: { state: "available", files: [] },
  })
  const pointer = resolveCodevalancheSessionRunPointer({
    localRun: null,
    recoveredRun: { ...RECOVERED, observedStatus: "running" },
    recoveryDisposition: report.disposition,
  })
  assert.equal(pointer, null)
})

// --------------------------------------------------------------------------
// The failure as it actually happened
// --------------------------------------------------------------------------

test("autosaving over a recovered session does not strand the interrupted run", async () => {
  const rootDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codevalanche-recovery-carry-"))
  const store = createCodevalancheSessionSnapshotStore({ rootDir })

  // A crashed window's record: a project, a draft, and an unfinished run.
  store.save(buildCodevalancheSessionSnapshot({
    revision: 1,
    savedAt: "2026-08-24T10:00:00.000Z",
    writerId: "window_crashed",
    project: { workspaceId: "ws_1", workspaceRoot: "/tmp/project", label: "Project" },
    conversationId: "conv_1",
    draft: null,
    run: RECOVERED,
  }))

  const loaded = store.load()
  assert.ok(loaded.state === "loaded")
  const recoveredRun = loaded.snapshot.run

  const { state } = await driveRunReconciledAfterRestart(tempRunLogRoot("carry-e2e"))
  const report = buildCodevalancheInterruptedRunReport({
    runState: state,
    liveness: "worker_dead",
    changedFiles: { state: "available", files: [] },
  })

  // The reopened window autosaves the session now on screen. It has no local
  // run id -- that died with the previous window.
  const coordinator = createCodevalancheSessionAutosaveCoordinator({
    store,
    writerId: "window_reopened",
    nowMs: () => Date.parse("2026-08-24T10:05:00.000Z"),
  })
  coordinator.markDirty({
    project: { workspaceId: "ws_1", workspaceRoot: "/tmp/project", label: "Project" },
    conversationId: "conv_1",
    draft: {
      draftId: "ccd_new",
      body: "typed after reopening",
      updatedAt: "2026-08-24T10:05:00.000Z",
      modelId: "m",
      mode: "chat",
      attachmentIds: [],
      references: [],
    },
    run: resolveCodevalancheSessionRunPointer({
      localRun: null,
      recoveredRun,
      recoveryDisposition: report.disposition,
    }),
  })
  const saved = coordinator.flush()
  // A different writer at a higher revision is a deliberate takeover; the
  // reopened window adopts its predecessor's record.
  if (saved.state === "conflict") assert.equal(coordinator.takeOverConflict().state, "saved")

  const afterAutosave = store.load()
  assert.ok(afterAutosave.state === "loaded" || afterAutosave.state === "recovered")
  assert.equal(
    afterAutosave.snapshot.run?.runId,
    "run_recovered",
    "autosave must not strand the interrupted run",
  )
  assert.equal(afterAutosave.snapshot.draft?.body, "typed after reopening")
})
