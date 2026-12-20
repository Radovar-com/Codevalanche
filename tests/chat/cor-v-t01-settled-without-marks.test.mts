/**
 * Execuție 36, COR-V (1.1.78.6 pre-rehearsal, T01 with real Claude): the
 * agent's interim message "ALFA. KAPPA is still on for my replies." stood
 * twice in the piece above the intervention -- small, as a narrated row above
 * the command, and large, as the answer's words after it.
 *
 * The run's settled steps reached the answer without `answerMarks` (the
 * "finished turn with no mark" path). That path kept every narrated message as
 * a row and put the whole answer at the end, while the answer the transcript
 * cuts holds the streamed lead (`steerSegmentLead`) -- the same words. A
 * narrated message whose words the answer holds is a mark of the answer, with
 * or without the snapshot's own marks; only words it does not hold stay rows.
 * Data shape taken from run_1a33a692… of the probe 05162753.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { buildCodevalancheAgentTurnActivityTimeline, sliceCodevalancheAgentTurnActivityTimeline } = await import("../../app/studio/_components/codevalancheAgentTurnActivityModel.ts")
type Snapshot = Parameters<typeof buildCodevalancheAgentTurnActivityTimeline>[0]["snapshot"]
type Item = import("../../app/studio/_components/codevalancheAgentTurnActivityModel.ts").CodevalancheAgentTurnActivityItem

const ALFA = "ALFA. KAPPA is still on for my replies."
const FINAL = "Am căutat PDF-uri în directorul proiectului și nu am găsit niciunul. KAPPA.\n\nBETA"
const LEAD = `${ALFA}\n\n`
const BODY = LEAD + FINAL
const STEER = "desktop-run-steer:run_t01:cq_1"
const CMD = "claude:toolu_cmd"
const GLOB = "claude:toolu_glob"
const step = (id: string, kind: "command" | "search", startedAt: string) =>
  ({ id, kind, fileAction: null, label: id, toolName: null, status: "done" as const, startedAt, durationMs: null, exitCode: null, output: null, outputHidden: false })

function snapshot(marks: boolean): Snapshot {
  return {
    settled: true, omittedStepCount: 0, omittedNarrationCount: 0,
    narration: [
      { id: "message:claude:m1:0", kind: "message", text: ALFA, beforeStepId: CMD },
      { id: "steer:cq_1", kind: "steer", text: "", beforeStepId: GLOB, messageId: "cq_1" },
    ],
    ...(marks ? { answerMarks: [{ head: FINAL.slice(0, 80), tail: FINAL.slice(-80), beforeStepId: null, afterNarrationId: "steer:cq_1" }] } : {}),
    steps: [step(CMD, "command", "2026-12-05T16:29:05.338Z"), step(GLOB, "search", "2026-12-05T16:29:27.960Z")],
  }
}

const describe = (items: readonly Item[]) => items.map((item) => item.type === "text" ? `text:${item.text.trim()}` : item.type === "group" ? `steps:${item.steps.map((s) => s.id).join("+")}` : `row:${item.narration.text}`)
const above = { start: 0, end: LEAD.length, afterSteer: null, beforeSteer: { id: STEER, createdAt: "2026-12-05T16:29:10.000Z" } }
const below = { start: LEAD.length, end: BODY.length, afterSteer: { id: STEER, createdAt: "2026-12-05T16:29:10.000Z" }, beforeSteer: null }

for (const marks of [true, false]) {
  test(`T01: the interim message is shown once, before its command (settled steps ${marks ? "with" : "without"} answer marks)`, () => {
    const timeline = buildCodevalancheAgentTurnActivityTimeline({ snapshot: snapshot(marks), body: BODY })
    const top = sliceCodevalancheAgentTurnActivityTimeline(timeline, above)
    const bottom = sliceCodevalancheAgentTurnActivityTimeline(timeline, below)
    assert.deepEqual(describe(top.items), [`text:${ALFA}`, `steps:${CMD}`], "ALFA once, as the answer's words, above the command")
    assert.deepEqual(describe(bottom.items), [`steps:${GLOB}`, `text:${FINAL}`])
  })
}

test("T01 control: a narrated message the answer does not hold stays a row", () => {
  const timeline = buildCodevalancheAgentTurnActivityTimeline({ snapshot: snapshot(false), body: FINAL })
  assert.deepEqual(describe(timeline.items), [`row:${ALFA}`, `steps:${CMD}`, `steps:${GLOB}`, `text:${FINAL}`])
})
