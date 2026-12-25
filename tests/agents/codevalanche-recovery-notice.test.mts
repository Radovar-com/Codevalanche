/**
 * ui-1141 (9 Nov 2026), regression from 1.1.41: every start opened a large
 * panel above the conversation -- "We could not tell whether this run is still
 * going", the raw task label, "No files changed", Review changes and an orange
 * End run -- over a run that had finished the evening before. A liveness that
 * could not be read yet became "unknown", and "unknown" became that panel.
 *
 * Now: a run that is not known yet shows nothing while it is asked again; a
 * definite answer decides; and only a run really cut by a crash gets one line,
 * with Continue and Dismiss.
 */
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import test from "node:test"

import type { CodevalancheInterruptedRunReport } from "../../lib/codevalanche/recovery/interruptedRunReport.ts"
import {
  createCodevalancheSessionRecoveryState,
  reduceCodevalancheSessionRecovery,
  type CodevalancheRecoveryPhase,
  type CodevalancheSessionRecoveryState,
} from "../../lib/codevalanche/recovery/sessionRecoveryStateMachine.ts"
import { buildCodevalancheSessionRecoveryNotice } from "../../lib/codevalanche/recovery/sessionRecoveryViewModel.ts"

function report(disposition: string, status = "running"): CodevalancheInterruptedRunReport {
  return {
    runId: "run_old",
    conversationId: "conversation_old",
    workspaceRootRef: null,
    status,
    liveness: "unknown",
    disposition,
    interruptedAt: null,
    finished: [],
    failed: [],
    inFlight: [],
    unverified: [],
    changedFiles: { state: "available", files: [] },
    hasReviewableChanges: false,
    availableActions: disposition === "interrupted" ? ["continue_safely", "review_changes", "end_run"] : disposition === "still_running" ? ["review_changes", "end_run"] : [],
  } as unknown as CodevalancheInterruptedRunReport
}

function after(...dispositions: string[]): CodevalancheSessionRecoveryState[] {
  let state = reduceCodevalancheSessionRecovery(createCodevalancheSessionRecoveryState(), {
    type: "snapshot_loaded",
    load: {
      state: "loaded",
      source: "current",
      degraded: [],
      snapshot: {
        schemaVersion: 1,
        revision: 3,
        savedAt: "2026-11-08T19:33:00.000Z",
        writerId: "w",
        project: { workspaceId: "ws", workspaceRoot: "C:/p", label: "New task (task)" },
        conversationId: "conversation_old",
        draft: null,
        run: { runId: "run_old", observedStatus: "running", correlationId: null, workspaceRoot: "C:/p" },
      },
    } as never,
  })
  const seen = [state]
  for (const disposition of dispositions) {
    state = reduceCodevalancheSessionRecovery(state, { type: "report_ready", report: report(disposition) })
    seen.push(state)
  }
  return seen
}

test("a run that ended, or one with nothing left to recover, shows nothing", () => {
  const [, clean] = after("clean")
  assert.equal(clean.phase, "clean")
  assert.equal(buildCodevalancheSessionRecoveryNotice(clean).visible, false)
})

test("a liveness not known yet shows nothing, then settles without a flash", () => {
  // pending (the lifecycle host is composed late), asked again, then stopped.
  const toStopped = after("pending", "pending", "clean")
  assert.deepEqual(toStopped.map((state) => buildCodevalancheSessionRecoveryNotice(state).visible), [false, false, false, false])
  assert.deepEqual(toStopped.map((state) => state.availableActions.length), [0, 0, 0, 0])
  // pending, then a live worker: its own conversation shows it running.
  const toRunning = after("pending", "still_running")
  assert.deepEqual(toRunning.map((state) => buildCodevalancheSessionRecoveryNotice(state).visible), [false, false, false])
  // A build before ui-1141 answered "unknown" for the same run: nothing either.
  const older = after("unknown")
  assert.equal(older[1].phase, "inspecting")
  assert.equal(buildCodevalancheSessionRecoveryNotice(older[1]).visible, false)
})

test("a run really cut by a crash gets one line with Continue, never End run", () => {
  const [, pending, cut] = after("pending", "interrupted")
  assert.equal(buildCodevalancheSessionRecoveryNotice(pending).visible, false, "no flash before the answer")
  const notice = buildCodevalancheSessionRecoveryNotice(cut)
  assert.equal(notice.visible, true)
  if (!notice.visible) return
  assert.equal(notice.messageKey, "studio.session.recovery.interrupted")
  assert.equal(notice.canContinue, true)
  assert.notEqual(notice.tone, "danger", "not an alarm")
  assert.equal(notice.busy, false)
})

test("continuing shows its progress and its outcome on the same line", () => {
  const [, cut] = after("interrupted")
  const resuming = reduceCodevalancheSessionRecovery(cut, { type: "action_requested", action: "continue_safely" })
  const busy = buildCodevalancheSessionRecoveryNotice(resuming)
  assert.ok(busy.visible && busy.busy && busy.messageKey === "studio.session.recovery.resuming" && !busy.canContinue)
  const done = reduceCodevalancheSessionRecovery(resuming, { type: "resume_settled", result: { state: "performed" } })
  const resumed = buildCodevalancheSessionRecoveryNotice(done)
  assert.ok(resumed.visible && resumed.tone === "success" && resumed.messageKey === "studio.session.recovery.resumed")
  const failed = reduceCodevalancheSessionRecovery(resuming, { type: "resume_settled", result: { state: "failed", reason: "resume_refused" } })
  const failure = buildCodevalancheSessionRecoveryNotice(failed)
  assert.ok(failure.visible && failure.messageKey === "studio.session.recovery.resumeFailed", "no raw error code on screen")
  const dismissed = reduceCodevalancheSessionRecovery(cut, { type: "dismissed" })
  assert.equal(buildCodevalancheSessionRecoveryNotice(dismissed).visible, false)
})

test("every notice is one localized line in all 18 locales", () => {
  const [, cut] = after("interrupted")
  const phases: CodevalancheRecoveryPhase[] = [
    "inspecting", "clean", "interrupted", "still_running", "reviewing", "resuming", "resumed",
    "resume_uncertain", "resume_failed", "stopping", "stopped", "stop_failed", "stop_unverified",
    "unrecoverable", "dismissed",
  ]
  const keys = new Set<string>(["studio.session.recovery.continue"])
  for (const phase of phases) {
    const notice = buildCodevalancheSessionRecoveryNotice({ ...cut, phase })
    if (notice.visible) keys.add(notice.messageKey)
  }
  const bundles = readdirSync(new URL("../../lib/localization/bundles/", import.meta.url)).filter((name) => name.endsWith("Studio.ts"))
  assert.equal(bundles.length, 18)
  for (const bundle of bundles) {
    const source = readFileSync(new URL(`../../lib/localization/bundles/${bundle}`, import.meta.url), "utf8")
    for (const key of keys) {
      const line = source.split("\n").find((row) => row.includes(`"${key}":`))
      assert.ok(line, `${bundle} has ${key}`)
      assert.ok(!/\btask\b \(task\)|run_|_id\b/u.test(line ?? ""), `${bundle} ${key} carries no raw label or id`)
    }
  }
})
