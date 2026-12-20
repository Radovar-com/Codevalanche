/**
 * Lot G — G1 (CT-01 🟠): AN INTERRUPTED RUN'S STEPS STOP WITH IT.
 *
 * `_build/audit-cod-20260926/CT/FINDINGS.md` CT-01. When the app restarted
 * under a run, the run owner recorded the interruption -- the harness turn's
 * `tool.failed` with code `external_agent_interrupted_by_runtime_restart`, which
 * the run state reads as `interrupted` (`codevalancheAgentRunStateReducer.ts`) --
 * and the run waited for Continue, Verify, Repeat or Stop. But the step fold
 * (`lib/agent/codevalancheAgentRunSteps.ts`) stopped its open rows only on
 * `run.finished`, `run.failed` or `run.cancelled`, and the harness turn's own
 * `tool.failed` is not a step: every row that was open when the app went down
 * kept "Running…" / "Waiting…" with a timer that grew for as long as the
 * conversation stayed open, in the Studio's live fold and in the steps route
 * alike.
 *
 * THE RULE NOW. The fold follows the run's own status: the interruption stops
 * every open row and settles the turn, as a run's end does. A Repeat carried by
 * the same run (the run state goes back to running) opens it again; the run's
 * later end names how it ended.
 */
import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  createCodevalancheAgentRunStepFold,
  foldCodevalancheAgentRunSteps,
} from "../../lib/agent/codevalancheAgentRunSteps.ts"
import { presentCodevalancheAgentStudioTimelineEvents } from "../../lib/agent/codevalancheAgentStudioTimelineEvents.ts"
import { replayCodevalancheAgentRun } from "../../lib/agent/codevalancheAgentRunReplay.ts"
import { projectCodevalancheHarnessSemanticEvent } from "../../lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts"

const RUN_ID = "run_ct01"
const ROOT = "C:\\Users\\me\\projects\\app"
const BASE_MS = Date.parse("2026-09-26T03:00:00.000Z")
const EXTERNAL = { toolCallId: "external_run_ct01", capabilityId: "external_agent.run", providerId: "external-agent" }
const INTERRUPTION = {
  ...EXTERNAL,
  error: { code: "external_agent_interrupted_by_runtime_restart", message: "Codevalanche restarted while this turn was running." },
}

function journal() {
  let seq = 0
  const events: CodevalancheAgentEvent[] = []
  const push = (kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent => {
    seq += 1
    const event: CodevalancheAgentEvent = { v: 1, runId: RUN_ID, seq, ts: new Date(BASE_MS + seq * 1000).toISOString(), kind, payloadV: 1, payload }
    events.push(event)
    return event
  }
  const codex = (method: string, params: Record<string, unknown>) => push("evidence.added", {
    ...EXTERNAL,
    kind: "stream_json",
    content: JSON.stringify(projectCodevalancheHarnessSemanticEvent({ harnessId: "codex", raw: { type: method, ...params } })),
  })
  push("run.started", {
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "w1", rootRef: `local:${ROOT}`, conversationId: "c1" },
    engine: { selectedModelId: "codex:gpt-5", source: "manual" },
    permissionMode: "ask",
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  push("tool.requested", { ...EXTERNAL, input: { prompt: "Run the tests." }, cancelPolicy: "reversible" })
  push("tool.started", { ...EXTERNAL, startedAt: new Date(BASE_MS + 2_500).toISOString() })
  // Open when the app went down: a command, and an approval nobody answered.
  codex("item/started", {
    item: { type: "commandExecution", id: "call_test", command: "npm test", cwd: ROOT, status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null },
    threadId: "t", turnId: "u",
  })
  push("approval.requested", {
    approvalId: "approval_write", scope: "fs.write", grant: "ask", boundary: "workspace",
    nativeRequest: { harnessId: "codex", method: "item/fileChange/requestApproval" },
  })
  return { events, push }
}

test("the interruption stops every open step and settles the turn, like a run's end", () => {
  const run = journal()
  const fold = createCodevalancheAgentRunStepFold()
  for (const event of run.events) fold.accept(event)
  assert.deepEqual(fold.snapshot().steps.map((step) => [step.kind, step.status]), [["command", "running"], ["approval", "running"]])

  const interruption = run.push("tool.failed", INTERRUPTION)
  assert.equal(replayCodevalancheAgentRun(run.events).status, "interrupted", "the run state reads the same event as interrupted")
  assert.equal(fold.accept(interruption), true, "the interruption changes the rows")
  const snapshot = fold.snapshot()
  assert.deepEqual(snapshot.steps.map((step) => [step.kind, step.status]), [["command", "stopped"], ["approval", "stopped"]],
    "no row keeps running with a growing timer")
  assert.equal(snapshot.settled, true, "the turn is settled: nothing is running any more")
  assert.equal(fold.settled, true)
  for (const step of snapshot.steps) {
    assert.equal(step.durationMs, 1_000 * (6 - (step.kind === "command" ? 4 : 5)), "each row's time ends at the interruption")
  }

  // The steps route folds the whole log the same way.
  const whole = foldCodevalancheAgentRunSteps(run.events)
  assert.deepEqual(whole.steps.map((step) => step.status), ["stopped", "stopped"])
  assert.equal(whole.settled, true)
})

test("a plain failure of the harness turn is not an interruption: the rows wait for the run's end, as before", () => {
  const run = journal()
  run.push("tool.failed", { ...EXTERNAL, error: { code: "codex_cli_external_agent_failed", message: "The CLI failed." } })
  const snapshot = foldCodevalancheAgentRunSteps(run.events)
  assert.deepEqual(snapshot.steps.map((step) => step.status), ["running", "running"])
  assert.equal(snapshot.settled, false)
})

test("a stale recovery for another tool stays in history but cannot reopen this interruption", () => {
  const run = journal()
  run.push("tool.failed", INTERRUPTION)
  const stale = run.push("run.recovery.decision", { decision: "continue", uncertainToolCallId: "earlier-call", verification: "required" })
  const fold = createCodevalancheAgentRunStepFold()
  for (const event of run.events) fold.accept(event)
  assert.equal(replayCodevalancheAgentRun(run.events).status, "interrupted")
  assert.equal(fold.settled, true, "the current interrupted call owns the decision")
  assert.deepEqual(presentCodevalancheAgentStudioTimelineEvents(stale, new Map()), [
    { label: "Recovery: continue", detail: null, tone: "info" },
  ])
  const decide = (decision: string, extra = {}) => run.push("run.recovery.decision", {
    decision, uncertainToolCallId: EXTERNAL.toolCallId, verification: "required", ...extra,
  })
  const verify = decide("verify")
  assert.equal(fold.accept(verify), false)
  assert.deepEqual(presentCodevalancheAgentStudioTimelineEvents(verify, new Map()), [
    { label: "Recovery: verify", detail: null, tone: "warning" },
  ])
  assert.equal(fold.accept(decide("repeat", { handoffRunId: "successor" })), false)
  assert.equal(fold.settled, true)
  assert.equal(fold.accept(decide("continue")), true)
  assert.equal(fold.settled, false)
  assert.deepEqual(fold.snapshot().steps.map(step => step.status), ["stopped", "stopped"])
})

test("the Stop after an interruption keeps the rows stopped; a Repeat the run carries itself opens the turn again", () => {
  const stopped = journal()
  stopped.push("tool.failed", INTERRUPTION)
  stopped.push("run.recovery.decision", { decision: "stop", uncertainToolCallId: EXTERNAL.toolCallId, verification: "required" })
  stopped.push("run.cancel.requested", { reason: "user_stopped_after_recovery" })
  stopped.push("run.cancelled", { reason: "user_stopped_after_recovery" })
  const afterStop = foldCodevalancheAgentRunSteps(stopped.events)
  assert.deepEqual(afterStop.steps.map((step) => step.status), ["stopped", "stopped"])
  assert.equal(afterStop.settled, true)

  const repeated = journal()
  repeated.push("tool.failed", INTERRUPTION)
  repeated.push("run.recovery.decision", { decision: "repeat", uncertainToolCallId: EXTERNAL.toolCallId, verification: "required" })
  repeated.push("tool.requested", { toolCallId: "tc_again", capabilityId: "terminal.exec", providerId: "local-terminal", input: { command: "npm test", cwd: ROOT }, cancelPolicy: "reversible" })
  assert.equal(replayCodevalancheAgentRun(repeated.events).status, "running", "the run state is running again")
  const afterRepeat = foldCodevalancheAgentRunSteps(repeated.events)
  assert.deepEqual(afterRepeat.steps.map((step) => [step.id, step.status]), [
    ["codex:call_test", "stopped"],
    ["approval:approval_write", "stopped"],
    ["tool:tc_again", "running"],
  ], "the interrupted rows stay stopped; the repeated step runs")
  assert.equal(afterRepeat.settled, false)
})
