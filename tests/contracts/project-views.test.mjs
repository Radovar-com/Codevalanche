import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { fetchCodevalancheStudioProjectsView as fetchView, requestCodevalancheStudioRetainedWorktrees as fetchCopies } from "../../app/studio/_components/codevalancheStudioProjectsSettingsModel.ts"
import { createStudioProjectsViewRead } from "../../app/studio/_components/codevalancheStudioProjectsViewRead.ts"
import { createStudioEngineProjectDisplay } from "../../app/studio/_components/codevalancheStudioEngineState.ts"
import { projectViewsOutput, renderProjectViews } from "../../scripts/contracts/generate-project-views.mjs"

const row = { id: "a".repeat(64), title: null, path: "fixture/copy", bytes: 42, partial: false, createdAtMs: 1, removable: true, kept: null }
const command = { action: "retained_worktrees" }
const target = { workspace: "w", root: "/fixture/w", cwd: "/fixture/w/web", branch: "feature", commit: null,
  command: "fixture", id: "check", approvedBy: "owner", timeoutSec: 60, revision: "a".repeat(32) }
const last = { target, id: "run", startedAtMs: 5, status: "running" }
const file = { name: "Note.md", path: "docs/project-memory/Note.md", updatedAt: "2026-01-02T03:04:05.000Z",
  version: "b".repeat(64), content: "Hi", sizeBytes: 2 }
const memory = { instructions: { text: "", revision: 1, maxChars: 12000 }, limits: { entries: 200, fileBytes: 262144 },
  index: null, topics: [file] }
const thread = { threadId: "a", conversationId: "agent", title: "Test", status: "working", group: "working",
  modelLabel: null, why: null, effort: null, fastMode: false, attentionCount: 0 }
const overview = { coordinatorConversationId: "lead", threads: [thread], tasks: [], lifecycle: "active", stamp: "kept" }
const success = view => ({ ok: true, view })
function serve(t, reply) {
  const calls = []
  t.mock.method(globalThis, "fetch", async (path, init) => {
    calls.push({ path, init })
    const body = typeof reply === "function" ? reply() : reply
    return body instanceof Response ? body : Response.json(body)
  })
  return calls
}
test("copies: a string flag or contradictory reason cannot enable removal", async t => {
  let current
  serve(t, () => ({ ok: true, copies: [current] }))
  for (const change of [{ removable: "false" }, { partial: 1 }, { id: "short" }, { bytes: -1 }, { kept: "busy" }, { workspaceId: "other" }]) {
    current = { ...row, ...change }
    assert.equal(await fetchCopies("w", command), null)
  }
})
test("copies: preserve valid neighboring rows and the exact list request", async t => {
  const kept = { ...row, id: "b".repeat(64), kept: "local", removable: false, title: undefined }
  const calls = serve(t, { ok: true, copies: [null, row, { ...row, id: "c".repeat(64), removable: "false" }, kept] })
  const values = await fetchCopies("w", command)
  assert.deepEqual(values.map(r => [r.id, r.removable]), [[row.id, true], [kept.id, false]])
  assert.deepEqual(JSON.parse(calls[0].init.body), command)
})
test("copies: true emptiness differs from an ambiguous or refused inventory", async t => {
  let result
  serve(t, () => result)
  result = { ok: true, copies: [] }
  assert.deepEqual(await fetchCopies("w", command), [])
  // One id for two rows: neither can be chosen for removal, the others can.
  const other = { ...row, id: "b".repeat(64) }
  result = { ok: true, copies: [row, other, { ...row, path: "fixture/second" }] }
  assert.deepEqual((await fetchCopies("w", command)).map(copy => copy.id), [other.id])
  for (const invalid of [{ copies: [row, row] }, { copies: [row, { ...row, removable: "false" }] }, { copies: [], code: "refused" }, { copies: [row], workspaceId: "other" }]) {
    result = { ok: true, ...invalid }
    assert.equal(await fetchCopies("w", command), null)
  }
})
test("ProjectCommands: preserve every opaque confirmation field and the request address", async t => {
  const expected = { ...target, extra: { key: "unchanged" } }
  const calls = serve(t, success({ commands: [expected], last: null }))
  const value = await fetchView("w", "project_commands")
  assert.deepEqual(value.commands, [expected])
  assert.match(String(calls[0].path), /\/workspaces\/w\/projects\?view=project_commands$/u)
})
test("ProjectCommands: reject a foreign, malformed or ambiguous target before display", async t => {
  let commands
  serve(t, () => success({ commands, last: null }))
  for (const change of [{ workspace: "other" }, { command: [] }, { cwd: 1 }, { approvedBy: "no" },
    { timeoutSec: 0 }, { timeoutSec: 86401 }, { revision: 3 }, { command: "hidden\nline" }, { commit: false }]) {
    commands = [{ ...target, ...change }]
    await assert.rejects(fetchView("w", "project_commands"))
  }
  commands = [target, target]
  await assert.rejects(fetchView("w", "project_commands"))
  // Two commands saved under one id are told apart by their revision, and neither hides the other.
  commands = ["a", "b"].map(tag => ({ ...target, command: "echo " + tag, revision: tag.repeat(32) }))
  assert.deepEqual((await fetchView("w", "project_commands")).commands, commands)
})
test("ProjectCommands: a status-only read cannot offer extra actions or a foreign receipt", async t => {
  let current
  serve(t, () => success(current))
  for (current of [{ commands: [target], last }, { commands: [], last: { ...last, timedOut: "false" } },
    { commands: [], last: { ...last, target: { ...target, workspace: "other" } } },
    { commands: [], last: { ...last, status: "done", timedOut: true } }]) {
    await assert.rejects(fetchView("w", "project_commands", { statusOnly: "1" }))
  }
  current = { commands: [], last }
  assert.deepEqual(await fetchView("w", "project_commands", { statusOnly: "1" }), current)
})
test("ProjectCommands: legacy inconclusive and nonzero outcomes stay visible without extra poll actions", async t => {
  let current
  serve(t, () => success(current))
  for (const [exitCode, expected] of [["0", null], [7, 7], [0, 0]]) {
    current = { commands: [target], last: { ...last, status: "done", exitCode } }
    const result = await fetchView("w", "project_commands", { statusOnly: "1" })
    assert.deepEqual(result.commands, [])
    assert.equal(result.last.exitCode, expected)
  }
})
test("memory_file: keep an absent file and a valid version, reject another name or invalid UTF-8 byte budget", async t => {
  const query = { name: file.name, conversationId: "lead" }
  let current = null
  serve(t, () => success(current))
  assert.equal(await fetchView("w", "memory_file", query), null)
  current = file
  assert.deepEqual(await fetchView("w", "memory_file", query), file)
  for (const change of [{ version: "absent" }, { name: "Other.md", path: "docs/project-memory/Other.md" },
    { path: "Other.md" }, { sizeBytes: 262145 }, { content: "\0" }, { content: "😀".repeat(65537) }, { conversationId: "foreign" }]) {
    current = { ...file, ...change }
    await assert.rejects(fetchView("w", "memory_file", query))
  }
})
test("memory: legacy listing still works but invalid state cannot overwrite the previous view", async t => {
  let current = memory
  serve(t, () => success(current))
  assert.deepEqual(await fetchView("w", "memory"), memory)
  for (const change of [{ topics: [file, file] }, { topics: [null] }, { index: file }, { cliContext: false },
    { limits: { ...memory.limits, entries: 0 } }, { instructions: { ...memory.instructions, revision: 1.5 } },
    { instructions: { ...memory.instructions, text: "😀".repeat(12001) } }]) {
    current = { ...memory, ...change }
    await assert.rejects(fetchView("w", "memory"))
  }
})
test("overview: check coordinator, workspace, thread identity, states and flags in direct reads", async t => {
  let current
  serve(t, () => success(current))
  for (const change of [{ coordinatorConversationId: "other" }, { workspaceId: "other" }, { threads: [null] },
    { threads: [thread, thread] }, { threads: [{ ...thread, fastMode: "false" }] }, { threads: [{ ...thread, group: "bad" }] },
    { threads: [{ ...thread, status: "bad" }] }, { ownerDecisions: { items: "invalid" } }]) {
    current = { ...overview, ...change }
    await assert.rejects(fetchView("w", "overview", { conversationId: "lead" }))
  }
  current = { ...overview, tasks: [null] }
  const partial = await fetchView("w", "overview", { conversationId: "lead" })
  assert.deepEqual(partial.threads, [thread])
  assert.deepEqual(partial.tasks, [])
})
test("overview: subscriptions keep healthy neighbors and retain the last report on a damaged refresh", async t => {
  let current = { ...overview, threads: [null, thread] }
  serve(t, () => success(current))
  const display = createStudioEngineProjectDisplay()
  const session = createStudioProjectsViewRead({ scopeKey: "s", workspaceId: "w", conversationId: "lead" }, display, "overview", () => true)
  const release = session.subscribe(() => {})
  t.after(() => { release(); session.stop() })
  const settle = async () => { await setImmediate(); await setImmediate() }
  await settle()
  assert.equal(display.overview.phase, "ready")
  assert.deepEqual(display.overview.overview.threads, [thread])
  assert.equal(display.overview.refreshFailed, true)
  current = overview
  session.refresh()
  await settle()
  assert.equal(display.overview.refreshFailed, undefined)
  current = { ...overview, stamp: "bad", threads: [null] }
  session.refresh()
  await settle()
  assert.equal(display.overview.overview.stamp, "kept")
  assert.equal(display.overview.refreshFailed, true)
})
test("project reads retain authorization errors, do not accept contradictory bodies or switch views", async t => {
  let response = new Response(null, { status: 403 })
  serve(t, () => response)
  await assert.rejects(fetchView("w", "memory"), { status: 403 })
  response = { ...success(memory), error: "failed" }
  await assert.rejects(fetchView("w", "memory"))
  response = success(memory)
  await assert.rejects(fetchView("w", "memory", { view: "overview" }))
})

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
test("the project readers match the current native projections", () => {
  assert.equal(renderProjectViews(read), read(projectViewsOutput))
})
const mission = "desktop/native/rust/codevalanche-missions/src/"
const host = "desktop/src-tauri/src/native_composition/missions_"
const route = "desktop/src-tauri/src/native_route_extensions/missions.rs"
const refused = [
  [host + "worktrees.rs", '"removable":removable', '"removable":"false"'],
  [host + "worktrees.rs", 'r.value["removable"] == true', 'r.value["removable"] != false'],
  [host + "worktrees.rs", "let removable = review.is_ok()", "let removable = true"],
  [host + "copy_review.rs", 'Err("local")', 'Err("changed")'],
  [route, "id.len()==64", "id.len()==63"],
  [mission + "project_commands.rs", '"approvedBy":entry["approvedBy"]', '"approvedBy":"mode"'],
  [mission + "project_commands.rs", 'Some("owner" | "mode")', 'Some("owner" | "other")'],
  [mission + "project_commands.rs", '"target":target', '"target":null'],
  [mission + "project_commands.rs", 't == expected', 'true'],
  [mission + "memory.rs", '"version": version_of(content.as_bytes())', '"version": null'],
  [mission + "memory.rs", '"sizeBytes": size', '"size": size'],
  [mission + "memory.rs", 'stem.chars().count()', 'stem.len()'],
  [mission + "memory.rs", 'value.len() == 64', 'value.len() == 63'],
  [mission + "views.rs", '"threadId": a.agent_id, "conversationId": a.conversation_id, "title": a.title, "status": a.shown_state().thread_status()', '"threadId": null'],
  [mission + "views.rs", 'AgentState::Waiting => "needs_user"', 'AgentState::Waiting => "other"'],
  [mission + "model.rs", 'AgentState::Idle => "completed"', 'AgentState::Idle => "other"'],
]
for (const [file, before, after] of refused) {
  test("refuse drift in " + before, () => {
    const source = read(file)
    assert.ok(source.includes(before), "stale fixture " + before)
    assert.throws(() => renderProjectViews(p => p === file ? source.replace(before, after) : read(p)), /Project views/u)
  })
}
for (const [file, before, after, generated] of [
  ["memory.rs", "262_144", "262_143", '"fileBytes": 262143'],
  ["project_commands.rs", "1..=86400", "1..=7200", '"maxTimeoutSec": 7200'],
]) {
  test("native change regenerates " + generated, () => {
    const path = mission + file
    const output = renderProjectViews(p => p === path ? read(p).replace(before, after) : read(p))
    assert.ok(output.includes(generated))
  })
}
