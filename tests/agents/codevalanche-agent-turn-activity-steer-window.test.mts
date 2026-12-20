/**
 * Maintainer, 5 Dec 2026 (1.1.78.2, bug 1, "the order is messed up"): a message
 * he sent while the agent worked stood above the run's step list (or after the
 * running command, with "Working in" under it). Each piece of a steered answer
 * now draws its own stretch of the run: the steps before the message above it,
 * the ones after it below it; every word of the answer exactly once.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const {
  buildCodevalancheAgentTurnActivityTimeline,
  sliceCodevalancheAgentTurnActivityTimeline,
} = await import("../../app/studio/_components/codevalancheAgentTurnActivityModel.ts")
type Snapshot = Parameters<typeof buildCodevalancheAgentTurnActivityTimeline>[0]["snapshot"]
type Step = Snapshot["steps"][number]
type Item = import("../../app/studio/_components/codevalancheAgentTurnActivityModel.ts").CodevalancheAgentTurnActivityItem

const WORDS = "Before that: the server on 4002 stopped. Now I look at why Back goes to the default account."
const STEER_ID = "desktop-run-steer:run_live:m1"
const SENT_AT = "2026-12-05T10:01:00.000Z"

function step(id: string, kind: Step["kind"], startedAt: string, status: Step["status"] = "done"): Step {
  return { id, kind, fileAction: kind === "file_edit" ? "edit" : null, label: id, toolName: null, status, startedAt, durationMs: null, exitCode: null, output: null, outputHidden: false }
}

function snapshot(narratedSteer: boolean): Snapshot {
  return {
    settled: false, omittedStepCount: 0, omittedNarrationCount: 0, answerMarks: [],
    narration: [
      { id: "n1", kind: "message", text: WORDS, beforeStepId: "s1" },
      ...(narratedSteer ? [{ id: "n2", kind: "steer" as const, text: "say why the server stopped", beforeStepId: "s4", messageId: "m1" }] : []),
    ],
    steps: [
      step("s1", "file_read", "2026-12-05T10:00:10.000Z"),
      step("s2", "file_edit", "2026-12-05T10:00:20.000Z"),
      step("s3", "command", "2026-12-05T10:00:50.000Z", narratedSteer ? "done" : "running"),
      step("s4", "command", "2026-12-05T10:01:10.000Z", "running"),
    ],
  }
}

const describe = (items: readonly Item[]) => items.map((item) => item.type === "text" ? `text:${item.text.slice(0, 12)}` : item.type === "group" ? `${item.family}:${item.steps.map((s) => s.id).join("+")}` : `narration:${item.id}`)

const above = { start: 0, end: WORDS.length, afterSteer: null, beforeSteer: { id: STEER_ID, createdAt: SENT_AT } }
const below = { start: WORDS.length, end: WORDS.length, afterSteer: { id: STEER_ID, createdAt: SENT_AT }, beforeSteer: null }

for (const narrated of [true, false]) {
  test(`the steps before the message stay above it, the ones after it go under it (${narrated ? "the run named the message" : "placed by the time it was sent"})`, () => {
    const timeline = buildCodevalancheAgentTurnActivityTimeline({ snapshot: snapshot(narrated), body: WORDS })
    const top = sliceCodevalancheAgentTurnActivityTimeline(timeline, above)
    const bottom = sliceCodevalancheAgentTurnActivityTimeline(timeline, below)
    assert.deepEqual(describe(top.items), ["text:Before that:", "explore:s1", "edit:s2", "command:s3"])
    assert.deepEqual(describe(bottom.items), ["command:s4"])
    // Every step exactly once across the two pieces; every word in the top one.
    const stepIds = [...top.items, ...bottom.items].flatMap((item) => item.type === "group" ? item.steps.map((s) => s.id) : [])
    assert.deepEqual(stepIds, ["s1", "s2", "s3", "s4"])
    assert.equal(top.items.filter((item) => item.type === "text").map((item) => item.text).join(""), WORDS)
  })
}

test("a piece's words are cut by its own offsets and start at 0 in the piece", () => {
  const timeline = buildCodevalancheAgentTurnActivityTimeline({ snapshot: snapshot(true), body: WORDS })
  const cut = 13
  const first = sliceCodevalancheAgentTurnActivityTimeline(timeline, { ...above, end: cut })
  const second = sliceCodevalancheAgentTurnActivityTimeline(timeline, { ...below, start: cut, end: WORDS.length })
  const text = (items: readonly Item[]) => items.filter((item) => item.type === "text")
  assert.equal(text(first.items).map((item) => item.text).join(""), WORDS.slice(0, cut))
  assert.equal(text(second.items).map((item) => item.text).join(""), WORDS.slice(cut))
  assert.equal(text(second.items)[0]!.start, 0)
})
