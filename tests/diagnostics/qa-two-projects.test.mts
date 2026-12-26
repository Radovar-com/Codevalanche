import assert from "node:assert/strict"
import test from "node:test"
import { measureTwoProjects, percentile } from "../../tools/qa-sentinel/two-projects.mjs"

type Body = { action: string } | null

/** The app on a clock of its own: A makes a copy until `busyUntil`; with one lock for all, B's work waits for it. */
function app(oneLock: boolean, busyUntil = 5_000) {
  let clock = 0
  let reopenedAt: number | null = null
  const waits = () => { if (oneLock && clock < busyUntil) clock = busyUntil }
  const call = async (workspace: string, body: Body) => {
    clock += 5
    if (body?.action === "task") { reopenedAt = clock; return true }
    if (body) { waits(); return true }
    if (workspace === "a") return { tasks: [{ activeAssignment: true, nativeWorking: clock >= busyUntil, worktreePath: clock >= busyUntil ? "copy" : null }] }
    const working = reopenedAt !== null && (oneLock ? clock >= busyUntil + 100 : clock >= reopenedAt + 100)
    return { tasks: [{ assignmentId: "agent", assignmentRevision: 3, activeAssignment: working, nativeWorking: working }] }
  }
  return { call, now: () => clock, sleep: async (ms: number) => { clock += ms }, slow: "a", other: "b", agentId: "agent" }
}

test("a project that waits for the other one is told apart from one that does not", async () => {
  const apart = await measureTwoProjects(app(false))
  assert.equal(apart.startedWhileBusy, true)
  assert.ok(apart.actionsWhileBusy > 5 && apart.actionMaxMs! < 50, JSON.stringify(apart))
  const held = await measureTwoProjects(app(true))
  assert.equal(held.startedWhileBusy, false)
  assert.ok(held.startedAfterMs! > 4_500 && held.actionMaxMs! > 4_000, JSON.stringify(held))
})

test("a run in which project A was never busy is refused, not reported as fast", async () => {
  await assert.rejects(measureTwoProjects({ ...app(false, 0), waitForSlowMs: 1_000 }), /nothing was measured/u)
  await assert.rejects(measureTwoProjects({ ...app(false), other: "a" }), /must differ/u)
})

test("percentiles name a measured value", () => {
  assert.equal(percentile([30, 10, 20], 0.5), 20)
  assert.equal(percentile([30, 10, 20], 0.95), 30)
  assert.equal(percentile([], 0.5), null)
})
