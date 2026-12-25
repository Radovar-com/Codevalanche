import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const finished = await import("../../app/studio/_components/codevalancheAgentTurnActivityModel.ts")
const { foldCodevalancheAgentTurnActivity } = finished
const { buildCodevalancheResponseTimelineParts } = await import("../../app/studio/_components/codevalancheResponseTimelineModel.ts")
type CodevalancheAgentTurnActivityItem = import("../../app/studio/_components/codevalancheAgentTurnActivityModel.ts").CodevalancheAgentTurnActivityItem
type CodevalancheAgentTurnActivityTimeline = import("../../app/studio/_components/codevalancheAgentTurnActivityModel.ts").CodevalancheAgentTurnActivityTimeline

/**
 * Plan in chat 2.2-2.6 (Maintainer, 7 Dec 2026, variant A): what of a turn stands
 * in the conversation and what waits one click away, while it works and once
 * it has ended.
 */

const step = (id: string, kind: string, extra: Record<string, unknown> = {}) =>
  ({ id, kind, label: id, status: "done", startedAt: null, ...extra }) as never
const text = (id: string, words: string, start = 0): CodevalancheAgentTurnActivityItem => ({ type: "text", id, text: words, start })
const group = (id: string, family: string, steps = [step(id, "command")]): CodevalancheAgentTurnActivityItem =>
  ({ type: "group", id, family, steps }) as CodevalancheAgentTurnActivityItem
const timeline = (items: CodevalancheAgentTurnActivityItem[]): CodevalancheAgentTurnActivityTimeline =>
  ({ items, omittedStepCount: 0, omittedNarrationCount: 0 })
const ids = (items: readonly CodevalancheAgentTurnActivityItem[]) => items.map((item) => item.id)

test("2.2 while the agent works its words stay and the step rows wait behind the status line", () => {
  const turn = timeline([
    text("t1", "I will read the screens first."),
    group("g1", "explore"),
    text("t2", "Now the tests."),
    group("g2", "command"),
    group("q1", "question", [step("q1", "question")]),
  ])
  const fold = foldCodevalancheAgentTurnActivity(turn, { running: true })
  assert.deepEqual(ids(fold.shown), ["t1", "t2", "q1"])
  assert.deepEqual(ids(fold.folded), ["g1", "g2"])
})

test("2.3 once the turn ends one line folds the work and the final answer stands", () => {
  const { describeCodevalancheFinishedTurn } = finished
  const turn = timeline([
    text("t1", "I will read the screens first."),
    group("g1", "explore"),
    text("t2", "Now the tests."),
    group("g2", "command"),
    text("t3", "Done: the rules are wired and all 12 tests pass."),
  ])
  const fold = foldCodevalancheAgentTurnActivity(turn, { running: false })
  assert.deepEqual(ids(fold.shown), ["t3"], "the final answer stays")
  assert.deepEqual(ids(fold.folded), ["t1", "g1", "t2", "g2"], "the words in between and the rows fold under the line")
  const plan = ["a", "b", "c", "d", "e"].map((id) => ({ id, title: id, state: "done" as const }))
  const withPlan = describeCodevalancheFinishedTurn({ durationLabel: "6m 40s", outcome: "succeeded", steps: plan })
  assert.equal(withPlan.line, "Worked for 6m 40s · 5 of 5 steps")
  assert.equal(withPlan.planOpen, false, "a complete plan folds under the line")
  assert.equal(describeCodevalancheFinishedTurn({ durationLabel: "6m 40s", outcome: "succeeded", steps: null }).line, "Worked for 6m 40s")
})

test("2.4 a question, an approval and the words right before a question never fold", () => {
  const turn = timeline([
    text("t1", "I will read the screens first."),
    group("g1", "explore"),
    text("t2", "Which database should we use?"),
    group("q1", "question", [step("q1", "question")]),
    group("g2", "command"),
    group("a1", "approval", [step("a1", "approval")]),
    text("t3", "Done."),
  ])
  const fold = foldCodevalancheAgentTurnActivity(turn, { running: false })
  assert.deepEqual(ids(fold.shown), ["t2", "q1", "a1", "t3"])
  assert.deepEqual(ids(fold.folded), ["t1", "g1", "g2"])
})

test("2.5 a plan left unfinished stays open under the line", () => {
  const { describeCodevalancheFinishedTurn } = finished
  const steps = [
    { id: "a", title: "Read", state: "done" as const },
    { id: "b", title: "Wire", state: "done" as const },
    { id: "c", title: "Test", state: "pending" as const },
  ]
  const turn = describeCodevalancheFinishedTurn({ durationLabel: "3m", outcome: "succeeded", steps })
  assert.equal(turn.line, "Worked for 3m · 2 of 3 steps")
  assert.equal(turn.planOpen, true)
})

test("2.6 a turn stopped by the person says so, and the step it was on is marked stopped", () => {
  const { describeCodevalancheFinishedTurn } = finished
  const steps = [
    { id: "a", title: "Read", state: "done" as const },
    { id: "b", title: "Wire", state: "in_progress" as const },
    { id: "c", title: "Test", state: "pending" as const },
  ]
  const turn = describeCodevalancheFinishedTurn({ durationLabel: "4m 02s", outcome: "stopped", steps })
  assert.equal(turn.line, "Stopped by you after 4m 02s")
  assert.deepEqual(turn.steps.map((s) => s.mark), [null, "stopped", null])
  assert.equal(turn.planOpen, true)
})

test("2.7 a failed turn says it failed and marks the step it failed on", () => {
  const { describeCodevalancheFinishedTurn } = finished
  const steps = [
    { id: "a", title: "Read", state: "done" as const },
    { id: "b", title: "Test", state: "in_progress" as const },
  ]
  const turn = describeCodevalancheFinishedTurn({ durationLabel: "1m 10s", outcome: "failed", steps })
  assert.equal(turn.line, "Failed after 1m 10s")
  assert.deepEqual(turn.steps.map((s) => s.mark), [null, "failed"])
  assert.equal(turn.planOpen, true)
})

test("2.8 thinking is a plain line while the agent works, never a row that stays", () => {
  const parts = buildCodevalancheResponseTimelineParts({
    runHistory: [], isRunningAgent: true, runningMode: "chat", runningStatusLabel: "Running desktop agent", runningElapsedMs: 5000,
    showLiveStatus: true, runningReviewCompare: null, workspaceRevisionNotice: null,
    projection: { runId: "r", status: "running_external_agent", agentPlan: { planId: "p", steps: [], currentStepId: null, activity: { kind: "thinking" } }, childActivities: [] } as never,
  })
  assert.deepEqual(parts.map((part) => part.kind), ["plan"])
  const line = parts[0]!
  assert.ok(line.kind === "plan")
  assert.equal(line.lineActivity, "Thinking")
})

test("2.9 a turn with no tools and no plan has no line", () => {
  const turn = timeline([text("t1", "Hello."), { type: "narration", id: "n1", narration: { id: "n1", kind: "message", text: "Hello.", beforeStepId: null } } as never, text("t2", "All done.")])
  const fold = foldCodevalancheAgentTurnActivity(turn, { running: false, hasPlan: false })
  assert.deepEqual(ids(fold.folded), [], "nothing folds, so no line is drawn")
  assert.deepEqual(ids(fold.shown), ["t1", "n1", "t2"])
  assert.equal(foldCodevalancheAgentTurnActivity(turn, { running: false, hasPlan: true }).folded.length, 2, "with a plan the line holds it and the words before the answer")
})

test("a compact turn preserves warnings, steers, reviews and unresolved work even within one group", () => {
  const warning = (kind: "warning" | "steer"): CodevalancheAgentTurnActivityItem => ({
    type: "narration", id: kind, narration: { id: kind, kind, text: kind, beforeStepId: null },
  })
  const turn = timeline([
    warning("warning"), warning("steer"),
    group("commands", "command", [
      step("ok", "command"), step("failed", "command", { status: "failed" }),
      step("denied", "command", { review: { reviewer: "codex_auto_review", status: "denied", rationale: null } }),
      step("unknown", "command", { status: "stopped" }), step("active", "command", { status: "running" }),
      step("bg", "command", { background: "running" }), step("last", "command"),
    ]),
    group("files", "edit", [step("created", "file_edit"), step("deleted", "file_edit")]),
    text("answer", "Done."),
  ])
  const { shown, folded } = foldCodevalancheAgentTurnActivity(turn, { running: false })
  const entries = (items: typeof shown) => items.flatMap((item) => item.type === "group" ? item.steps.map((step) => step.id) : [item.id])
  assert.deepEqual(entries(shown), ["warning", "steer", "failed", "denied", "unknown", "active", "bg", "created", "deleted", "answer"])
  assert.deepEqual(entries(folded), ["ok", "last"])
  assert.equal(entries(turn.items).length, 12)
})

test("the turn toggle is localized in all Studio languages", async () => {
  const { CODEVALANCHE_STUDIO_PLAN_IN_CHAT_MESSAGES: messages } = await import("../../lib/localization/bundles/planInChat.ts")
  const { CODEVALANCHE_STUDIO_PLAN_IN_CHAT_LOCALE_KEYS: keys } = await import("../../lib/localization/codevalancheStudioPlanInChatLocaleKeys.ts")
  assert.equal(Object.keys(messages).length, 18)
  for (const key of ["studio.planInChat.compact", "studio.planInChat.detailed"] as const) {
    assert.ok(keys.includes(key))
    for (const bundle of Object.values(messages)) assert.ok(bundle[key].trim())
  }
  assert.equal(messages.ro["studio.planInChat.compact"], "Compact")
  assert.equal(messages.ro["studio.planInChat.detailed"], "Detaliat")
})
