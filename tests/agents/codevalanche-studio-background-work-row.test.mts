import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheHarnessBackgroundWorkEnvelope, readCodevalancheHarnessBackgroundWork } from "../../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import {
  buildCodevalancheStudioBackgroundWorkRow,
  type CodevalancheStudioBackgroundWorkActionKind,
} from "../../app/studio/_components/codevalancheStudioBackgroundWorkActions.ts"
import { buildCodevalancheResponseTimelineParts } from "../../app/studio/_components/codevalancheResponseTimelineModel.ts"
import {
  applyAgentChatHarnessTelemetryEvent,
  createAgentChatHarnessTelemetry,
  decorateDesktopProtocolRunningStatusLabel,
} from "../../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"

/**
 * W2-A04 — the row offers the three things a person wants when a command is
 * holding a turn, and does none of them by itself.
 *
 * Measured live on the product server at this SHA (run_3_e6785228): a
 * foreground `npm run dev` held the turn for 75 s before the run said so, and
 * the only thing the user could do about it was the generic Stop. Naming the
 * situation without offering a way out is a better spinner, not a fix.
 */

const work = (state: "foreground_command" | "held" | "released", taskCount = 1) =>
  readCodevalancheHarnessBackgroundWork(buildCodevalancheHarnessBackgroundWorkEnvelope({
    source: "claude_cli",
    state,
    taskCount,
    tasks: [{ id: "bj1lf84xc", description: "Start the development app on port 3100" }],
  }))

const kinds = (actions: readonly { kind: CodevalancheStudioBackgroundWorkActionKind }[]) =>
  actions.map((action) => action.kind)

// Owner, 9 Oct 2026 ("exactly like Claude"): the three pills are gone. "Stop
// the command" was the composer's Stop under another name (it ended the run)
// and "Keep waiting" only hid the card; what is left is one quiet line with a
// "Move to preview" text link. This test pinned the three-pill card before.
test("a command holding the turn offers only move-to-preview: the composer's Stop is the one way to end it", () => {
  const row = buildCodevalancheStudioBackgroundWorkRow({
    backgroundWork: work("foreground_command"),
    runActive: true,
    previewAvailable: true,
  })
  assert.ok(row)
  assert.equal(row.state, "foreground_command")
  assert.match(row.label, /Start the development app on port 3100/)
  assert.deepEqual(kinds(row.actions), ["move_to_preview"])
})

test("nothing on the row ends anything, so nothing on it asks first", () => {
  const row = buildCodevalancheStudioBackgroundWorkRow({
    backgroundWork: work("held"),
    runActive: true,
    previewAvailable: true,
  })
  assert.ok(row)
  assert.deepEqual(kinds(row.actions), ["move_to_preview"])
  for (const action of row.actions) {
    // Starting the preview goes through the preview's own start approval.
    assert.equal(action.confirmation, null, `${action.kind} needs no confirmation`)
    assert.ok(action.label.trim().length > 0)
  }
})

test("a released hold is a finished run: it says what is live and offers nothing to stop", () => {
  const row = buildCodevalancheStudioBackgroundWorkRow({
    backgroundWork: work("released", 2),
    runActive: false,
    previewAvailable: true,
  })
  assert.ok(row)
  assert.match(row.label, /2/)
  assert.deepEqual(row.actions, [], "there is no run left to stop")
})

test("an action that cannot run is not offered", () => {
  const withoutPreview = buildCodevalancheStudioBackgroundWorkRow({
    backgroundWork: work("held"),
    runActive: true,
    previewAvailable: false,
  })
  assert.ok(withoutPreview)
  // 9 Oct 2026: stop/keep-waiting are gone (see above), so without a project
  // to preview the line only says what holds the turn.
  assert.deepEqual(kinds(withoutPreview.actions), [])

  const finished = buildCodevalancheStudioBackgroundWorkRow({
    backgroundWork: work("held"),
    runActive: false,
    previewAvailable: true,
  })
  // BUGURI-LIVE-20261009 #2: this used to return the "held" row with no
  // actions — a claim about a turn that had already ended. Only `released`
  // speaks after the run (see the released case above).
  assert.equal(finished, null, "a finished run holds nothing, so it says nothing about holding")

  assert.equal(buildCodevalancheStudioBackgroundWorkRow({
    backgroundWork: null,
    runActive: true,
    previewAvailable: true,
  }), null, "no background work, no row")
})

test("the row lands in the timeline above the live status it explains", () => {
  const row = buildCodevalancheStudioBackgroundWorkRow({
    backgroundWork: work("foreground_command"),
    runActive: true,
    previewAvailable: true,
  })
  const parts = buildCodevalancheResponseTimelineParts({
    projection: null,
    runHistory: [],
    isRunningAgent: true,
    runningMode: "write",
    runningStatusLabel: "Running desktop agent...",
    runningElapsedMs: 1_000,
    showLiveStatus: true,
    runningReviewCompare: null,
    workspaceRevisionNotice: null,
    backgroundWorkRow: row,
  })
  // 9 Oct 2026: the live line is the LAST line (Claude-style); the line that
  // names what holds the turn sits right above it (subagents, when there are
  // any, come before both -- see codevalanche-live-working-area-claude-style).
  assert.equal(parts[0]?.kind, "background_work", "what holds the turn sits right above the live line")
  assert.equal(parts[1]?.kind, "live", "and the live line is the last one")
  assert.equal(parts.length, 2)

  // Without the row the timeline is exactly what it was.
  const unchanged = buildCodevalancheResponseTimelineParts({
    projection: null,
    runHistory: [],
    isRunningAgent: true,
    runningMode: "write",
    runningStatusLabel: "Running desktop agent...",
    runningElapsedMs: 1_000,
    showLiveStatus: true,
    runningReviewCompare: null,
    workspaceRevisionNotice: null,
  })
  assert.equal(unchanged[0]?.kind, "live")
  assert.equal(unchanged.some((part) => part.kind === "background_work"), false)
})

/**
 * BUGURI-LIVE-20261009 #2 (run-trace 05:30:05Z): the command went to the
 * background and was stopped ~40 s after the notice, and the row kept saying
 * "a long-running command holds the turn" — with "Stop the command" offered
 * against a command that no longer existed — for 2.5 more minutes.
 */
test("the row goes when the command it names stops holding the turn, and only then", () => {
  const telemetry = createAgentChatHarnessTelemetry()
  const line = (state: "foreground_command" | "foreground_command_ended", id: string) => ({
    kind: "tool.stdout",
    runId: "run_be3c3974",
    payload: { chunk: `${buildCodevalancheHarnessBackgroundWorkEnvelope({
      source: "claude_cli",
      state,
      taskCount: state === "foreground_command" ? 1 : 0,
      tasks: [{ id, description: state === "foreground_command" ? "Run the full suite" : null }],
    })}\n` },
  }) as unknown as CodevalancheAgentEvent
  assert.equal(applyAgentChatHarnessTelemetryEvent(telemetry, line("foreground_command", "bdpyejs9s")), true)
  const row = () => buildCodevalancheStudioBackgroundWorkRow({ backgroundWork: telemetry.backgroundWork, runActive: true, previewAvailable: true })
  assert.equal(row()?.state, "foreground_command")

  assert.equal(applyAgentChatHarnessTelemetryEvent(telemetry, line("foreground_command_ended", "b-other")), false)
  assert.equal(row()?.state, "foreground_command", "the end of ANOTHER task leaves this row alone")

  assert.equal(applyAgentChatHarnessTelemetryEvent(telemetry, line("foreground_command_ended", "bdpyejs9s")), true)
  assert.equal(telemetry.backgroundWork, null)
  assert.equal(row(), null, "backgrounded, stopped or finished: the claim is over, so is the row")
  assert.equal(decorateDesktopProtocolRunningStatusLabel("Running desktop agent...", telemetry), "Running desktop agent...")
})

test("the reporters say the end on the run's own stream, in the envelope the row reads", async () => {
  const { createClaudeCliBackgroundWorkReporters } = await import("../../compat/motor-node/retained-claude/lib/desktop/claudeCliBackgroundWorkLifecycle.ts")
  const lines: string[] = []
  const steps: string[] = []
  const reporters = createClaudeCliBackgroundWorkReporters({
    runId: "run_1",
    sessionId: "session-row",
    child: { on() {} },
    emitStdout: (text) => { lines.push(text) },
    trace: (_runId, step) => { steps.push(step) },
  })
  reporters.onForegroundCommandEnded({ taskId: "bdpyejs9s" })
  const parsed = readCodevalancheHarnessBackgroundWork(lines[0] ?? "")
  assert.equal(parsed?.state, "foreground_command_ended")
  assert.deepEqual(parsed?.tasks.map((task) => task.id), ["bdpyejs9s"])
  assert.deepEqual(steps, ["turn.foreground_command_ended"])
  assert.equal(buildCodevalancheStudioBackgroundWorkRow({ backgroundWork: parsed, runActive: true, previewAvailable: true }), null,
    "an end is never a row of its own")
})

test("a command row does not outlive its run", () => {
  assert.equal(buildCodevalancheStudioBackgroundWorkRow({
    backgroundWork: work("foreground_command"),
    runActive: false,
    previewAvailable: true,
  }), null)
})

// 9 Oct 2026: the words the line still says. The Stop/Keep waiting keys stay
// in the bundles, unused, until a cleanup pass removes them.
test("every offered locale spells the line's words", async () => {
  const keys = [
    "studio.core.agentBackgroundWorkMoveToPreview",
    "studio.core.agentForegroundCommandHolding",
    "studio.core.agentBackgroundWorkHeld",
    "studio.core.agentBackgroundWorkReleased",
  ] as const
  for (const tag of CODEVALANCHE_UI_LOCALE_TAGS) {
    const bundle = await loadCodevalancheLocaleBundle(tag)
    for (const key of keys) {
      const message = bundle?.messages[key]
      assert.equal(typeof message, "string", `${tag} owes ${key}`)
      assert.ok(String(message).trim().length > 0, `${tag}:${key} is blank`)
    }
  }
})
