import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { collapseCodevalanchePlanSteps } = await import("../../app/studio/_components/codevalancheResponseTimelineModel.ts")

/**
 * Plan in chat 2.12 (Maintainer, 7 Dec 2026, variant A): a plan longer than 7
 * steps shows the current step and the next two; the done ones and the rest
 * fold into "Done: 4" and "Remaining: 3".
 */
test("2.12 a long plan shows the current step and the next two", () => {
  const steps = Array.from({ length: 10 }, (_, index) => ({ id: `s${index}`, title: `Step ${index}`, state: index < 4 ? "done" as const : index === 4 ? "in_progress" as const : "pending" as const }))
  const view = collapseCodevalanchePlanSteps(steps, "s4")
  assert.deepEqual(view.shown.map((step) => step.id), ["s4", "s5", "s6"])
  assert.equal(view.doneLabel, "Done: 4")
  assert.equal(view.restLabel, "Remaining: 3")
  const short = collapseCodevalanchePlanSteps(steps.slice(0, 7), "s4")
  assert.equal(short.shown.length, 7, "seven steps or fewer stand whole")
  assert.equal(short.doneLabel, null)
  assert.equal(short.restLabel, null)
})
