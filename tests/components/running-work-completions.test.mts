import assert from "node:assert/strict"
import test from "node:test"
import type { ProjectsOverviewView } from "../../lib/projects/codevalancheProjectsView.ts"
import type { CodevalancheRunningWorkItem } from "../../lib/agent/codevalancheAgentRunningWork.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

function event(conversationId: string, providerTaskId: string, workspaceId = "project") {
  return { workspaceId, conversationId, providerTaskId, workspaceName: "Synthetic" }
}

async function setup(t: test.TestContext) {
  const { notifyCodevalancheDesktopRunCompleted: finish, notifyCodevalancheDesktopRunFailed: fail } =
    await import("../../app/studio/_components/containers/agentChatContainerHelpers.ts")
  const { notifyCodevalancheDesktopEvent: publish } = await import("../../lib/desktop/codevalancheDesktopNotificationsClient.ts")
  const engine = await import("../../app/studio/_components/codevalancheStudioEngineState.ts")
  const session = await import("../../lib/codevalanche/session/codevalancheSessionStore.ts")
  const { notificationSessionScope } = await import("../../lib/desktop/notifications/notificationStateRead.ts")
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const sent: Record<string, string>[] = []
  let changes = 0
  let userId = "user-" + t.name
  const renderer = new EventTarget()
  renderer.addEventListener("codevalanche-conversations-changed", () => changes++)
  for (const [name, value] of Object.entries({
    window: renderer,
    codevalancheDesktop: { notifications: { publish: async (request: Record<string, string>) => { sent.push(request); return { ok: true } } } },
  })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => saved ? void Object.defineProperty(globalThis, name, saved) : void Reflect.deleteProperty(globalThis, name))
  }
  t.mock.method(globalThis, "fetch", async (path: string) => {
    assert.equal(path, "/api/codevalanche/auth/session")
    return Response.json({ ok: true, session: { tenantId: "tenant", userId } })
  })
  await session.refreshCodevalancheSession()
  const { observeRunningWorkResults } = await import("../../app/studio/_components/runningWorkResultNotifications.ts")
  t.after(observeRunningWorkResults())
  const sessionScope = notificationSessionScope()
  assert.ok(sessionScope)
  t.after(() => {
    session.resetCodevalancheSessionStoreForTesting()
    engine.readStudioEngineRunningWork()
  })
  const view = { coordinatorConversationId: "lead", threads: ["a", "b"].map(conversationId => ({ conversationId, group: "idle" })) } as ProjectsOverviewView
  let observe!: () => void, change!: () => void
  engine.ensureStudioEngineProject({ scopeKey: "test", workspaceId: "project", conversationId: "lead" } as Parameters<typeof engine.ensureStudioEngineProject>[0],
    (display, observed, changed) => {
      change = changed
      observe = observed
      display.overview = { phase: "ready", overview: view, library: null }
      return { stop() {} } as ReturnType<typeof engine.ensureStudioEngineProject>
    })
  observe()
  return {
    finish, fail, publish, engine, sent, view, change, changes: () => changes,
    replace: async () => { userId = "second"; await session.refreshCodevalancheSession() },
    runs: (...items: Partial<CodevalancheRunningWorkItem>[]) => engine.publishStudioEngineRunningWork({
      ...engine.EMPTY_STUDIO_RUNNING_WORK, loaded: true, sessionScope, items: items as CodevalancheRunningWorkItem[],
    }),
    flush: (...pending: Promise<void>[]) => { t.mock.timers.tick(1000); return Promise.all(pending) },
  }
}

test("a burst for one mission has one destination, urgent events bypass it with their own ids", async t => {
  const { finish, fail, publish, sent, changes, flush } = await setup(t)
  const pending = [finish(event("a", "one")), finish(event("b", "two")), finish(event("lead", "root"))]
  for (const id of ["q1", "q2"]) await publish({ ...event("other", "ask"), event: "approval", eventId: id, approvalId: id })
  await fail(event("other", "bad"))
  assert.deepEqual(sent.map(row => [row.event, row.conversationId, row.approvalId]),
    [["approval", "other", "q1"], ["approval", "other", "q2"], ["failure", "other", undefined]])
  await flush(...pending)
  assert.equal(changes(), 2)
  assert.deepEqual(sent.slice(3).map(row => [row.event, row.conversationId, row.eventId]),
    [["finished", "lead", "codevalanche-run-completed:root"]])
})

test("a single worker keeps its target, unrelated tasks and projects never merge", async t => {
  const { finish, sent, flush } = await setup(t)
  await flush(finish(event("a", "one")), finish(event("a", "one")), finish(event("other", "two")),
    finish(event("a", "three", "second")), finish(event("solo", "four")), finish(event("solo", "five")))
  t.diagnostic("6 completions -> " + sent.length + " bridge calls")
  assert.deepEqual(sent.map(row => [row.workspaceId, row.conversationId, row.providerTaskId]).sort(),
    [["project", "a", "one"], ["project", "other", "two"], ["project", "solo", "five"], ["second", "a", "three"]])
})

test("the last observed child, queue and live run veto early success, without losing the unread refresh", async t => {
  const { finish, engine, sent, changes, view, runs, flush } = await setup(t)
  const pending = finish(event("lead", "root"))
  view.threads[0]!.group = "working"
  await flush(pending)
  view.threads[0]!.group = "idle"
  runs({ ...event("b", "worker"), runId: "worker", liveness: "live" })
  await flush(finish(event("lead", "next")))
  runs({ ...event("solo", "parent"), runId: "parent", activeChildCount: 1, liveness: "live" })
  await flush(finish(event("solo", "parent")))
  runs()
  const run = engine.ensureStudioEngineRun("with-child")
  run.workspaceId = "project"
  const children = engine.ensureStudioEngineSubagents(run)
  children.summaries.value = [{
    childId: "child", status: "working", parentChildId: null, source: "codex", label: "Helper", role: null,
    startedAt: null, endedAt: null, durationMs: null, tokens: null, tokensEstimated: false, toolUses: 0, model: null,
  }]
  await flush(finish(event("solo", "with-child")))
  assert.equal(changes(), 4)
  assert.equal(sent.length, 0)
  await flush(finish(event("lead", "last")))
  assert.deepEqual(sent.map(row => row.providerTaskId), ["last"])
})

test("a removed parent is not evidence that its background children finished", async t => {
  const { finish, sent, runs, flush } = await setup(t)
  runs({ ...event("lead", "root"), runId: "root", liveness: "live", activeChildCount: 1 })
  const pending = finish(event("lead", "root"))
  runs()
  await flush(pending)
  assert.equal(sent.length, 0)
})

test("queued work blocks a burst and a later pair of workers links to the known coordinator", async t => {
  const { finish, sent, view, flush } = await setup(t)
  view.tasks = [{ conversationId: "queued", state: "queued", activeAssignment: true }] as ProjectsOverviewView["tasks"]
  await flush(finish(event("a", "one")), finish(event("b", "two")))
  assert.equal(sent.length, 0)
  view.tasks = []
  await flush(finish(event("a", "three")), finish(event("b", "four")))
  assert.deepEqual(sent.map(row => [row.workspaceId, row.conversationId]), [["project", "lead"]])
})

test("a new session never receives delayed events from its predecessor", async t => {
  const { finish, sent, replace, flush } = await setup(t)
  const pending = finish(event("a", "first"))
  await replace()
  await flush(pending, finish(event("a", "second")))
  assert.deepEqual(sent.map(row => row.providerTaskId), ["second"])
})

function team(view: ProjectsOverviewView) {
  const workers = Array.from({ length: 10 }, (_, index) => ({
    agentId: "agent" + index, conversationId: "c" + index, runId: "r" + index, title: "Agent " + index,
    attempt: 1, status: "reported", previous: [], proof: null,
  })) as NonNullable<ProjectsOverviewView["missionResult"]>["workers"]
  view.threads = workers.map(worker => ({
    threadId: worker.agentId, conversationId: worker.conversationId, group: "idle", startedByRunId: "root",
  })) as ProjectsOverviewView["threads"]
  view.missionResult = { workers, counts: { working: 0, waiting: 0, stopped: 0, failed: 0, reported: 10, verified: 0 }, conclusion: null }
  return workers
}

test("ten workers separated by seconds, a refusal, a question, one real failure and a delayed result", async t => {
  const { finish, fail, publish, sent, view, change, flush } = await setup(t)
  const workers = team(view)
  workers[9]!.status = "working"
  workers[2]!.status = "failed"
  view.ownerDecisions = { open: 1, items: [
    { decisionId: "no", destination: { runId: "r1", agentId: "agent1", conversationId: "c1" }, outcome: { action: "denied" }, state: "resolved" },
    { decisionId: "ask", destination: { runId: "r6", agentId: "agent6", conversationId: "c6" }, outcome: null, state: "open" },
  ] } as ProjectsOverviewView["ownerDecisions"]
  change()
  await flush(finish(event("lead", "root")))
  for (let i = 0; i < 9; i++) {
    if (i === 6) {
      await publish({ ...event("c6", "r6"), event: "approval", eventId: "ask", approvalId: "ask" })
      assert.ok(sent.some(row => row.approvalId === "ask" && row.conversationId === "c6"))
    }
    await flush((i === 2 ? fail : finish)(event("c" + i, "r" + i)))
  }
  const premature = sent.filter(row => row.event !== "approval").length
  workers[9]!.status = "reported"
  change()
  await flush(finish(event("c9", "r9")))
  const whileWaiting = sent.filter(row => row.event !== "approval").length
  view.ownerDecisions!.items[1]!.state = "resolved"
  view.ownerDecisions!.open = 0
  change()
  await flush(finish(event("lead", "root")))
  await t.waitFor(() => assert.equal(sent.length, 2))
  workers.reverse()
  change()
  await flush(finish(event("c9", "r9")))
  t.diagnostic(JSON.stringify({ premature, whileWaiting, targets: sent.map(row => [row.event, row.conversationId]) }))
  assert.equal(premature, 0)
  assert.equal(whileWaiting, 0)
  assert.deepEqual(sent.map(row => [row.event, row.conversationId]), [["approval", "c6"], ["failure", "lead"]])
})

test("a background child's final receipt wakes the parent once even without another turn", async t => {
  const { finish, engine, sent, flush } = await setup(t)
  const parent = engine.ensureStudioEngineRun("parent")
  parent.workspaceId = "project"
  const entry = engine.ensureStudioEngineSubagents(parent)
  entry.summaries.value = Array.from({ length: 10 }, (_, i) => ({
    childId: String(i), status: i === 9 ? "working" : i === 2 ? "failed" : "finished",
    parentChildId: null, source: "codex", label: "Helper", role: null, startedAt: null, endedAt: null,
    durationMs: null, tokens: null, tokensEstimated: false, toolUses: 0, model: null,
  }))
  await flush(finish(event("solo", "parent")))
  t.mock.timers.tick(60_000)
  assert.equal(sent.length, 0)
  entry.summaries.value = entry.summaries.value.map(child => child.status === "working" ? { ...child, status: "finished" } : child)
  engine.notifyStudioEngineRun(parent)
  engine.notifyStudioEngineRun(parent)
  await t.waitFor(() => assert.equal(sent.length, 1))
  assert.deepEqual(sent.map(row => [row.event, row.conversationId]), [["failure", "solo"]])
  await flush(finish(event("solo", "parent")))
  assert.equal(sent.length, 1)
})

test("an older denied attempt, a replayed failure and an incomplete image cannot decide a new result", async t => {
  const { finish, fail, sent, view, change, flush } = await setup(t)
  const workers = team(view)
  workers[1]!.attempt = 2
  workers[1]!.previous = [{ attempt: 1, runId: "old", status: "failed", proof: null }]
  view.ownerDecisions = { open: 0, items: [
    { decisionId: "old-no", destination: { runId: "old", agentId: "agent1", conversationId: "c1" }, outcome: { action: "denied" }, state: "resolved" },
  ] } as ProjectsOverviewView["ownerDecisions"]
  change()
  await fail(event("c1", "old"))
  assert.equal(sent.length, 0)
  const worker = workers.pop()!
  change()
  await flush(finish(event("c1", "r1")))
  assert.equal(sent.length, 0)
  workers.push(worker)
  change()
  await t.waitFor(() => assert.equal(sent.length, 1))
  assert.equal(sent[0]!.event, "finished")
})

test("a worker receipt ahead of the overview waits for the exact run, never the older image", async t => {
  const { finish, sent, view, change, flush } = await setup(t)
  const workers = team(view)
  change()
  await flush(finish(event("c2", "next")))
  change()
  await flush(finish(event("c1", "r1")))
  assert.equal(sent.length, 0)
  workers[2]!.runId = "next"
  workers[2]!.attempt++
  workers[2]!.status = "failed"
  change()
  await t.waitFor(() => assert.equal(sent.length, 1))
  assert.equal(sent[0]!.event, "failure")
})

test("a terminal mission image still waits for the worker's own active child", async t => {
  const { finish, engine, sent, view, change, flush } = await setup(t)
  team(view)
  const run = engine.ensureStudioEngineRun("r5")
  run.workspaceId = "project"
  const entry = engine.ensureStudioEngineSubagents(run)
  const child = {
    childId: "nested", parentChildId: null, source: "codex" as const, label: "Helper", role: null, startedAt: null, endedAt: null,
    durationMs: null, tokens: null, tokensEstimated: false, toolUses: 0, model: null,
  }
  entry.summaries.value = [{ ...child, status: "working" }]
  change()
  await flush(finish(event("c5", "r5")))
  assert.equal(sent.length, 0)
  entry.summaries.value = [{ ...child, status: "failed" }]
  engine.notifyStudioEngineRun(run)
  await t.waitFor(() => assert.equal(sent.length, 1))
  assert.deepEqual(sent.map(row => [row.event, row.conversationId]), [["failure", "lead"]])
  assert.equal(run.listeners.size, 0)
})

test("failed native checks count once, stale evidence and the agent's own claims do not override the verdict", async t => {
  const { finish, sent, view, change, flush } = await setup(t)
  const workers = team(view)
  Object.assign(workers[4]!, { tests: { status: "failed", source: "app" } })
  Object.assign(workers[7]!, { tests: { status: "stale", source: "app" } })
  Object.assign(workers[8]!, { tests: { status: "reported", source: "agent" } })
  change()
  await flush(finish(event("c4", "r4")))
  assert.deepEqual(sent.map(row => [row.event, row.conversationId]), [["failure", "lead"]])
  const { missionWorkResult } = await import("../../app/studio/_components/runningWorkResult.ts")
  const result = missionWorkResult(view)!
  assert.deepEqual([result.failed, result.done, result.problem], [1, 9, "Agent 4"])
})

test("a refusal alone on the current run is visible without inventing a failed worker", async t => {
  const { finish, sent, view, change, flush } = await setup(t)
  team(view)
  view.ownerDecisions = { open: 0, items: [
    { decisionId: "no", destination: { runId: "r1", agentId: "agent1", conversationId: "c1" }, outcome: { action: "denied" }, state: "resolved" },
  ] } as ProjectsOverviewView["ownerDecisions"]
  change()
  await flush(finish(event("c1", "r1")))
  assert.deepEqual(sent.map(row => [row.event, row.conversationId]), [["failure", "lead"]])
  const { missionWorkResult } = await import("../../app/studio/_components/runningWorkResult.ts")
  const result = missionWorkResult(view)!
  assert.deepEqual([result.failed, result.denied, result.done], [0, 1, 10])
})

test("two distinct results in the same conversation survive concurrent delivery and an older replay", async t => {
  const { finish, sent, view, change, flush } = await setup(t)
  const workers = team(view)
  change()
  const first = finish(event("c2", "r2"))
  workers[2]!.runId = "r2b"
  workers[2]!.attempt = 2
  workers[2]!.status = "failed"
  change()
  await flush(first, finish(event("c2", "r2b")))
  assert.deepEqual(sent.map(row => row.event).sort(), ["failure", "finished"])
  workers[2]!.runId = "r2"
  workers[2]!.attempt = 1
  workers[2]!.status = "reported"
  change()
  await flush(finish(event("c2", "r2")))
  assert.equal(sent.length, 2)
})

test("a disappeared worker row cannot clear known background children before their receipts", async t => {
  const { finish, sent, view, change, flush, runs, engine } = await setup(t)
  team(view)
  runs({ ...event("c5", "r5"), runId: "r5", liveness: "live", activeChildCount: 1, childCount: 2 })
  change()
  await flush(finish(event("c5", "r5")))
  runs()
  change()
  await flush(finish(event("c5", "r5")))
  assert.equal(sent.length, 0)
  const run = engine.ensureStudioEngineRun("r5")
  run.workspaceId = "project"
  const entry = engine.ensureStudioEngineSubagents(run)
  const child = {
    parentChildId: null, source: "codex" as const, label: "Helper", role: null, startedAt: null, endedAt: null,
    durationMs: null, tokens: null, tokensEstimated: false, toolUses: 0, model: null,
  }
  entry.summaries.value = [{ ...child, childId: "first", status: "finished" }]
  engine.notifyStudioEngineRun(run)
  await flush(finish(event("c5", "r5")))
  assert.equal(sent.length, 0)
  entry.summaries.value = [...entry.summaries.value, { ...child, childId: "last", status: "failed" }]
  engine.notifyStudioEngineRun(run)
  await t.waitFor(() => assert.equal(sent.length, 1))
  assert.equal(sent[0]!.event, "failure")
})

// F06 (23 Dec 2026): the end of the work is not announced over a check nobody confirmed.
test("the final alert waits for a check that runs or that the owner still has to settle, then comes once", async t => {
  const { finish, sent, view, change, flush } = await setup(t)
  team(view)
  const task = (over: object) => [{ assignmentId: "agent1", title: "Agent 1", state: "done_not_verified", ...over }] as unknown as ProjectsOverviewView["tasks"]
  const done = () => sent.filter(row => row.event === "finished" || row.event === "failure").length
  view.tasks = task({ check: { outcome: "unable", checking: true } })
  change()
  await flush(finish(event("c1", "r1")))
  assert.equal(done(), 0, "the check runs")
  view.tasks = task({ check: { outcome: "unable" }, ownerStatus: { group: "needs_owner", ownerNeed: "accept_or_send_back" } })
  change()
  await flush()
  assert.equal(done(), 0, "the owner has not settled it")
  view.tasks = task({ check: { outcome: "passed" }, ownerStatus: { group: "can_close", ownerNeed: null } })
  change()
  await t.waitFor(() => assert.equal(done(), 1))
  change()
  await flush()
  assert.equal(done(), 1, "once")
})
