import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { requestCodevalancheStudioProjectsAction as post } from "../../app/studio/_components/codevalancheStudioProjectsSettingsModel.ts"
import { tellCoordinatorOwnerAction as tell } from "../../app/studio/_components/codevalancheStudioTellCoordinator.ts"

const lead = "thread_coordinator"
const project = { mode: "coordinator", lifecycle: "active", coordinatorThreadId: lead, workspaceIds: ["p"] }
const control = { threadId: lead, conversationId: "co", role: "coordinator", status: "idle", title: "Coordinator" }
const agent = { threadId: "a", parentThreadId: lead, role: "worker", conversationId: "chat", status: "working", title: "Job" }
const state = { revision: 12, controllerTerm: 0, project, threads: { [lead]: control, a: agent },
  operations: {}, assignments: {}, attentionItems: {}, targetSnapshots: {} }
const answer = { ok: true, state }
const repeat = { ok: true, started: true }
const task = { action: "task", taskAction: "reopen", assignmentId: "a", expectedTaskRevision: 3, requestId: "one" }
const intent = { workspaceId: "p", agent: { assignmentId: "a", revision: 3 } }

function mock(t: test.TestContext) {
  const calls: { url: string; method: string | undefined; body: unknown }[] = []
  const reply: { body: unknown; status: number } = { body: answer, status: 200 }
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    assert.equal(typeof init?.body, "string")
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : null
    calls.push({ url: String(input), method: init?.method, body })
    return typeof reply.body === "string" ? new Response(reply.body, { status: reply.status }) : Response.json(reply.body, { status: reply.status })
  })
  return { calls, reply }
}

test("Project task requests reject invalid identities revisions verbs and lost intent keys before sending", async t => {
  const { calls } = mock(t)
  for (const change of [
    { assignmentId: lead }, { assignmentId: "" }, { assignmentId: null }, { assignmentId: 99 },
    { taskAction: "owner_wrote" }, { taskAction: "owner_renamed" }, { taskAction: "none" },
    { taskAction: "owner_renamed", note: "   " }, { taskAction: "owner_renamed", note: "😀".repeat(121) },
    { taskAction: "repeat_check", expectedTaskRevision: undefined }, { expectedTaskRevision: "3" },
    { expectedTaskRevision: -1 }, { expectedTaskRevision: 0.1 }, { expectedTaskRevision: 2 ** 53 },
    { requestId: "" }, { requestId: "😀".repeat(32) + "a" }, { requestId: false }, { note: 12 },
    { requestId: "\ud800" }, { note: null }, { unexpected: true },
  ]) await assert.rejects(post("p", { ...task, ...change }), { code: "projects_settings_update_failed" })
  assert.equal(calls.length, 0)
})

test("The task client sends each native verb once with its fields and projects only the acknowledgement", async t => {
  const { calls, reply } = mock(t)
  const verbs = ["stop", "skip", "mark_read", "mark_unread", "accept", "accept_as_is", "verify_again", "reopen",
    "repeat_check", "owner_closed", "owner_reopened", "owner_deleted", "owner_renamed"]
  for (const taskAction of verbs) {
    const body = { ...task, taskAction, note: "  " + "😀".repeat(120) + "  ", expectedTaskRevision: 0, requestId: "😀".repeat(32) }
    reply.body = taskAction === "repeat_check" ? repeat : answer
    assert.deepEqual(await post("p", body), { ok: true })
    assert.deepEqual(calls.at(-1), { url: "/api/codevalanche/workspaces/p/projects", method: "POST", body })
  }
  assert.equal(calls.length, 13)
  reply.body = { ok: true, state: { ...state, threads: { ...state.threads, unrelated: null } } }
  assert.deepEqual(await post("p", { ...task, note: undefined, requestId: undefined }, { background: true }), { ok: true })
})

test("A wrong workspace task or coordinator cannot complete a Studio side bar decision", async t => {
  const { reply } = mock(t)
  for (const bad of [
    null, {}, { ...state, revision: -1 }, { ...state, controllerTerm: 1 }, { ...state, operations: [] },
    { ...state, project: { ...project, workspaceIds: ["q"] } }, { ...state, project: { ...project, workspaceIds: ["p", "q"] } },
    { ...state, project: { ...project, lifecycle: "likely" } }, { ...state, project: { ...project, coordinatorThreadId: "other" } },
    { ...state, threads: { a: agent } }, { ...state, threads: { [lead]: control, b: agent } },
    ...[{ threadId: "b" }, { status: "unknown" }, { role: "coordinator" }, { conversationId: "co" }, { parentThreadId: "x" }]
      .map(change => ({ ...state, threads: { ...state.threads, a: { ...agent, ...change } } })),
  ]) {
    reply.body = { ok: true, state: bad }
    await assert.rejects(post("p", task))
  }
  for (const body of [repeat, { ...answer, started: true }, { ...answer, error: "projects_task_revision_stale" },
    { ...answer, code: "failed" }, { ...answer, status: 409 }, { ...answer, errorCode: "changed" }]) {
    reply.body = body
    await assert.rejects(post("p", task))
  }
  const raw = JSON.stringify(answer)
  for (const bad of [raw.replace('"ok":true', '"ok":false,"ok":true'),
    raw.replace('"workspaceIds":', '"workspace\\u0049ds":["q"],"workspaceIds":'),
    raw.replace('"role":"worker"', '"role":"coordinator","role":"worker"')]) {
    reply.body = bad
    await assert.rejects(post("p", task))
  }
  reply.body = raw.replace('"Job"', JSON.stringify('C:\\data: "quoted" \\\\'))
  assert.deepEqual(await post("p", task), { ok: true })
  reply.body = answer
  reply.status = 202
  await assert.rejects(post("p", task))
})

test("Repeat check and the four owner notices consume distinct native receipts", async t => {
  const { calls, reply } = mock(t)
  for (const what of ["closed", "reopened", "renamed", "deleted"] as const) {
    assert.equal(await tell({ ...intent, what, note: "New" }), true)
    assert.deepEqual(calls.at(-1)?.body, { ...task, taskAction: "owner_" + what, note: "New", requestId: assertRequestId(calls.at(-1)?.body) })
  }
  reply.body = repeat
  assert.equal(await tell({ ...intent, what: "closed" }), false)
  const again = { ...task, taskAction: "repeat_check" }
  for (const bad of [answer, { ok: true }, { ok: true, data: { started: true } }, { ok: true, started: false },
    { ...repeat, state }, { ...repeat, error: "failed" }, { ...repeat, code: "failed" }]) {
    reply.body = bad
    await assert.rejects(post("p", again))
  }
  function assertRequestId(value: unknown) {
    assert.ok(value && typeof value === "object" && "requestId" in value && typeof value.requestId === "string")
    assert.equal(value.requestId.length, 36)
    return value.requestId
  }
})

test("Project task conflicts keep matching revision details and discard unrelated current rows", async t => {
  const { reply } = mock(t)
  const code = "projects_task_revision_stale"
  const current = { assignmentId: "a", assignmentRevision: 6, readRevision: 3, state: "working", changed: ["revision", "state"] }
  reply.status = 409
  reply.body = { ok: false, error: code, message: "Changed", current }
  await assert.rejects(post("p", task), { code, current })
  for (const change of [{ assignmentId: "b" }, { readRevision: 1 }, { assignmentRevision: 3 }, { state: "unknown" },
    { changed: ["state"] }, { assignmentRevision: "6" }]) {
    reply.body = { ok: false, error: code, current: { ...current, ...change } }
    await assert.rejects(post("p", task), { code, current: null })
  }
  reply.status = 403
  await assert.rejects(post("p", task), { status: 403 })
})

const first = "a".repeat(32)
const next = "b".repeat(32)
const target = { workspace: "p", id: "check", root: "/p", cwd: "/p/web", command: "fixture", timeoutSec: 60,
  revision: "c".repeat(32), branch: "topic", commit: null, approvedBy: "owner" }
const start = { action: "run_project_command", confirmed: true, expected: target, previousId: first }
const stop = { action: "stop_project_command", confirmed: true, runId: next }
const running = { id: next, target, status: "running", startedAtMs: 42 }

test("Project command consent requires the native target and previous run before posting", async t => {
  const { calls, reply } = mock(t)
  reply.body = { ok: true, last: running }
  for (const bad of [{ ...start, previousId: "invalid" }, { ...stop, runId: "invalid" }, { ...stop, confirmed: false },
    { ...start, confirmed: 1 }, { ...stop, expected: target }, { ...start, runId: first },
    ...[{ workspace: "another" }, { approvedBy: "other" }, { root: undefined }, { commit: undefined },
      { timeoutSec: 0 }, { timeoutSec: 86401 }, { revision: undefined }, { unexpected: "text" }]
      .map(change => ({ ...start, expected: { ...target, ...change } })),
  ]) await assert.rejects(post("p", bad))
  assert.equal(calls.length, 0)
  for (const request of [start, stop]) {
    assert.deepEqual(await post("p", request), { ok: true, commandId: next })
    assert.deepEqual(calls.at(-1), { url: "/api/codevalanche/workspaces/p/projects", method: "POST", body: request })
  }
  assert.equal(calls.length, 2)
  assert.deepEqual(await post("p", { ...start, previousId: undefined }), { ok: true, commandId: next })
})

test("Project command acknowledgement binds the entire target and the running id before polling", async t => {
  const { reply } = mock(t)
  for (const last of [
    { ...running, id: first }, { ...running, id: "invalid" }, { ...running, startedAtMs: -1 },
    { ...running, status: "done" }, { ...running, target: { ...target, workspace: "other" } },
    { ...running, status: "stopped" }, { ...running, endedAtMs: 88 },
  ]) {
    reply.body = { ok: true, last }
    await assert.rejects(post("p", start))
    await assert.rejects(post("p", stop))
  }
  for (const change of [{ id: "other" }, { branch: "other" }, { command: "different" }, { timeoutSec: 61 },
    { cwd: "/p/other" }, { revision: first }, { approvedBy: "mode" }, { commit: first }, { root: "/other" }]) {
    reply.body = { ok: true, last: { ...running, target: { ...target, ...change } } }
    await assert.rejects(post("p", start))
  }
  reply.body = JSON.stringify({ ok: true, last: running }).replace('"command":"fixture"', '"command":"other","command":"fixture"')
  await assert.rejects(post("p", start))
  reply.body = { ok: true, last: running, error: "project_command_changed" }
  await assert.rejects(post("p", start))
  reply.status = 202
  reply.body = { ok: true, last: running }
  await assert.rejects(post("p", stop))
})

test("Native task projection detects drift in request bounds verbs state receipts and refusal details", async () => {
  const { renderProjectCommands, projectCommandsOutput } = await import("../../scripts/contracts/generate-project-commands.mjs")
  const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
  const expected = read(projectCommandsOutput)
  assert.equal(renderProjectCommands(read), expected)
  // Rename each wire key or verb in its Rust owner, including dynamically prefixed actions.
  const rename = (file: string, names: string) => names.split(" ").map(key =>
    [file, JSON.stringify(key), JSON.stringify(key + "_changed")])
  const mutations = [
    ...rename("missions", "projects POST action task taskAction assignmentId expectedTaskRevision note requestId repeat_check started ok state error message stillRunning current last"),
    ...rename("engine/owner_task", "assignmentId assignmentRevision readRevision state changed revision projects_task_revision_stale accept accept_as_is stop skip mark_read mark_unread reopen verify_again"),
    ...rename("owner_actions", "closed reopened renamed deleted"),
    ...rename("project_commands", "action previousId confirmed expected runId id status target startedAtMs running"),
    ...rename("views", "threadId conversationId role status title parentThreadId mode lifecycle coordinatorThreadId workspaceIds revision controllerTerm project threads operations assignments attentionItems targetSnapshots"),
    ...rename("model", "active stopped archived pending working needs_user completed resolved failed cancelled queued waiting_on_you done_not_verified accepted_by_you"),
    ["missions", '{"last": last}', '{"receipt": last}'],
    ["project_commands", 'body["confirmed"] != true', 'body["confirmed"] != false'],
    ["project_commands", 'previous["id"] != body["previousId"]', 'previous["id"] == body["previousId"]'],
    ["project_commands", 't == expected', 'true'],
    ["project_commands", 'receipt["id"] != body["runId"]', 'receipt["id"] != body["other"]'],
    ["project_commands", 'to_string_lossy(), 32', 'to_string_lossy(), 24'],
    ["project_commands", '"status":"running","startedAtMs":now', '"status":"queued","startedAtMs":now'],
    ["missions", 'body["taskAction"].as_str()', 'body["intent"].as_str()'],
    ["missions", 'number("expectedTaskRevision")', 'number("rev")'],
    ["missions", 'id.len() <= 128', 'id.len() <= 127'],
    ["missions", '{"started": true}', '{"running": true}'],
    ["missions", 'answer(200, body)', 'answer(201, body)'],
    ["missions", 'Ok(match outcome.and_then(|p| state_body(&p))', 'Ok(match outcome.and_then(|p| settings(&p))'],
    ["engine", 'TITLE_MAX: usize = 120', 'TITLE_MAX: usize = 121'],
    ["engine/owner_task", '"mark_read" =>', '"already_read" =>'],
    ["engine/owner_task", '"accept" | "accept_as_is"', '"accept" | "accept_anyway"'],
    ["engine/owner_task", '"readRevision": read', '"received": read'],
    ["owner_actions", 'action.strip_prefix("owner_")', 'action.strip_prefix("left_")'],
    ["owner_actions", '*w != OwnerAction::Wrote', '*w != OwnerAction::Deleted'],
    ["views", 'COORDINATOR_THREAD: &str = "thread_coordinator"', 'COORDINATOR_THREAD: &str = "lead"'],
    ["views", '"workspaceIds": [project.workspace_id]', '"workspaceIds": []'],
    ["views", '"parentThreadId": COORDINATOR_THREAD', '"parentThreadId": "other"'],
    ["model", 'AgentState::Queued => "pending"', 'AgentState::Queued => "queued"'],
    ["model", 'Lifecycle::Archived => "archived"', 'Lifecycle::Archived => "removed"'],
  ]
  assert.ok(mutations.length >= 100)
  for (const [file, before, after] of mutations) {
    const target = file === "missions" ? "desktop/src-tauri/src/native_route_extensions/missions.rs"
      : "desktop/native/rust/codevalanche-missions/src/" + file + ".rs"
    const original = read(target)
    assert.ok(original.includes(before), before)
    const mutate = (name: string) => name === target ? original.replaceAll(before, after) : read(name)
    let rendered: string
    try { rendered = renderProjectCommands(mutate) } catch (error) {
      assert.match(String(error), /Project task commands:/u)
      continue
    }
    assert.notEqual(rendered, expected, before)
  }
})
