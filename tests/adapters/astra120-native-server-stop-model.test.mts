import assert from "node:assert/strict"
import test from "node:test"
import {
  createInitialCodevalanchePreviewProblemsState,
  reduceCodevalanchePreviewProblems,
  selectActiveCodevalanchePreviewProblems,
} from "../../lib/codevalanche/workspace/workspacePreviewProblems.ts"

const now = "2026-10-26T00:00:00.000Z"
const session = { workspaceId: "ws", status: "running" as const, url: "http://127.0.0.1:43210/", port: 43210, pid: null,
  logPath: "local-browser", startedAt: now, updatedAt: now, error: null, launchId: "native-tab-1" }
const initial = () => reduceCodevalanchePreviewProblems(createInitialCodevalanchePreviewProblemsState(), { type: "session_snapshot", session, now })
const reachability = (state: ReturnType<typeof initial>, reachable: boolean, launchKey = state.activeLaunchKey!) =>
  reduceCodevalanchePreviewProblems(state, { type: "native_reachability", reachable, launchKey, now })

test("a closed native listener is shown as unreachable without claiming an owned process exit", () => {
  const state = reachability(initial(), false)
  const problems = selectActiveCodevalanchePreviewProblems(state)
  assert.equal(problems.length, 1)
  assert.equal(problems[0].kind, "connectivity_failure")
  assert.match(problems[0].evidence, /Local server is unreachable/)
  assert.match(problems[0].evidence, /127\.0\.0\.1:43210/)
  assert.doesNotMatch(problems[0].evidence, /process exited|stopped|crashed/i)
})

test("listener recovery resolves only its own problem on the same native launch", () => {
  let state = reachability(initial(), false)
  state = reduceCodevalanchePreviewProblems(state, { type: "page_diagnostic", launchKey: state.activeLaunchKey!, level: "error", message: "An unrelated rendering error", source: "console.error", now })
  const launchKey = state.activeLaunchKey
  state = reachability(state, true)
  assert.equal(state.activeLaunchKey, launchKey)
  assert.deepEqual(selectActiveCodevalanchePreviewProblems(state).map(problem => problem.evidence), ["An unrelated rendering error"])
  assert.equal(state.problems.find(problem => problem.kind === "connectivity_failure")?.status, "resolved")
})

test("a native listener can become unreachable again after same-launch recovery", () => {
  const state = reachability(reachability(reachability(initial(), false), true), false)
  assert.equal(selectActiveCodevalanchePreviewProblems(state).length, 1)
  assert.equal(selectActiveCodevalanchePreviewProblems(state)[0].kind, "connectivity_failure")
})

test("a late native reachability result cannot change the destination launch", () => {
  const previous = initial()
  const next = reduceCodevalanchePreviewProblems(previous, { type: "session_snapshot", session: { ...session, url: "http://127.0.0.1:43211/", launchId: "native-tab-2" }, now })
  assert.deepEqual(reachability(next, false, previous.activeLaunchKey!), next)
})
