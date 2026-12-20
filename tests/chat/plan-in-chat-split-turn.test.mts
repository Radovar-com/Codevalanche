import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { describeCodevalancheFinishedTurnPiece } = await import("../../app/studio/_components/codevalancheAgentTurnActivityModel.ts")
type Item = import("../../app/studio/_components/codevalancheAgentTurnActivityModel.ts").CodevalancheAgentTurnActivityItem

/**
 * Plan in chat 4.4 (Maintainer, 7 Dec 2026, variant A): a message the person sent
 * while the agent worked splits the turn in pieces, each folding on its own:
 * "Worked for 2m 10s ›", the words before the message, the message,
 * "Continued for 4m 30s · 6 of 6 steps ›", the answer.
 */
const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 11, 7, 10, minute, second)).toISOString()
const group = (id: string, startedAt: string): Item => ({ type: "group", id, family: "command", steps: [{ id, kind: "command", label: id, status: "done", startedAt }] }) as never
const whole = { items: [group("g1", at(0)), group("g2", at(1)), group("g3", at(3)), group("g4", at(5))], omittedStepCount: 0, omittedNarrationCount: 0 }
const steer = { id: "m1", createdAt: at(2, 10) }
const plan = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id, title: id, state: "done" as const }))

test("4.4 a turn split by the person's message folds each piece under its own line", () => {
  const first = describeCodevalancheFinishedTurnPiece({
    timeline: whole, window: { afterSteer: null, beforeSteer: steer }, durationMs: 6 * 60_000 + 40_000, outcome: "succeeded", steps: plan,
    formatDuration: (ms) => `${Math.floor(ms / 60_000)}m ${String(Math.round((ms % 60_000) / 1000)).padStart(2, "0")}s`,
  })
  assert.equal(first.line, "Worked for 2m 10s", "the first piece: until the message, no plan count")
  assert.deepEqual(first.steps, [])
  const last = describeCodevalancheFinishedTurnPiece({
    timeline: whole, window: { afterSteer: steer, beforeSteer: null }, durationMs: 6 * 60_000 + 40_000, outcome: "succeeded", steps: plan,
    formatDuration: (ms) => `${Math.floor(ms / 60_000)}m ${String(Math.round((ms % 60_000) / 1000)).padStart(2, "0")}s`,
  })
  assert.equal(last.line, "Continued for 4m 30s · 6 of 6 steps", "the last piece continues, and carries the plan")
  assert.equal(last.steps.length, 6)
})
