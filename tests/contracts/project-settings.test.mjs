import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  changeCodevalancheStudioProjectsConfiguration as save,
  changeCodevalancheStudioProjectsDataPolicy as policy,
  changeCodevalancheStudioProjectsSettings as change,
  fetchCodevalancheStudioProjectsSettings as get,
  readCodevalancheStudioProjectsSettings as read,
  requestCodevalancheStudioProjectsAction as post,
} from "../../app/studio/_components/codevalancheStudioProjectsSettingsModel.ts"
import {
  fetchCodevalancheStudioOwnerCards as list,
  retryCodevalancheStudioOwnerCard as retry,
} from "../../app/studio/_components/codevalancheStudioWakeGaveUpCardModel.ts"

const { state, card } = JSON.parse(readFileSync(new URL("./fixtures/project-settings.json", import.meta.url), "utf8"))
const { project } = state
const workspaceId = "shop"
const url = "/api/codevalanche/workspaces/shop/projects"
const reply = (fields = {}) => ({ ok: true, state: { ...state, project: { ...project, ...fields } } })
const screen = (fields = {}) => ({
  ...reply(fields), availability: {}, presentation: {
    settings: { ...project.settings, capabilities: { actions: ["restart", "archive"], worktreesSupported: true } },
    effectiveModelLabel: "m", threadModelLabel: "m",
    autonomy: { requestedRevision: 2, effectiveRevision: 2, pending: false, supportedModes: ["controlled", "automatic", "autonomous"] },
  },
})
function transport(t) {
  const calls = []
  const answer = { body: screen(), status: 200, next: null }
  t.mock.method(globalThis, "fetch", async (input, init) => {
    calls.push({ url: String(input), method: init?.method ?? "GET", body: init?.body && JSON.parse(init.body) })
    const { body, status } = answer
    if (answer.next) Object.assign(answer, { body: answer.next, next: null })
    return typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status })
  })
  return { calls, answer }
}

test("Project settings project the native state without copying unverified historical fields", async t => {
  const { calls, answer } = transport(t)
  const checks = [{ id: "c", command: "test", approvedAt: 1 }, { id: "x", command: "build", timeoutSec: "5" }]
  answer.body = screen({ settings: { ...project.settings, agentEnv: { DEMO: "hidden" }, ignored: 1, checks } })
  const view = await get(workspaceId)
  const { unreadable, ...fields } = project.settings
  assert.deepEqual(view.configuration, { ...fields, checks: [checks[0]] })
  assert.deepEqual(view.dataPolicy, project.dataPolicy)
  assert.deepEqual(view.offeredActions, ["restart", "archive"])
  assert.deepEqual(calls, [{ url, method: "GET", body: undefined }])
  assert.equal(read(screen({ settings: { ...fields, unreadable: true } })).configuration.unreadable, true)
  for (const bad of [{ minFreeGb: -1 }, { heavyCommands: [12] }, { agentEnvNames: [{}] }]) {
    assert.equal(read(screen({ settings: { ...fields, ...bad } })).configuration, undefined)
  }
})

test("a data policy this version does not know leaves out only that policy", async t => {
  const { answer } = transport(t)
  for (const dataPolicy of [{ boundary: "retired", revision: 3 }, { boundary: null, revision: 1 }, { boundary: ["inherit"], revision: 3 }, null]) {
    answer.body = screen({ dataPolicy })
    const view = await get(workspaceId)
    assert.equal(view.dataPolicy, undefined)
    assert.deepEqual(view.configuration, read(screen()).configuration)
    assert.deepEqual(view.offeredActions, ["restart", "archive"])
  }
})

test("a damaged saved agent model leaves the other settings readable", () => {
  const { configuration } = read(screen())
  for (const agentModel of [{ modelId: null, effort: null }, { modelId: 7 }, { modelId: "m", effort: 3 }, "m"]) {
    assert.deepEqual(read(screen({ settings: { ...project.settings, agentModel } })).configuration, { ...configuration, agentModel: null })
  }
})

test("Project settings preserve historical states, archived reads and the empty project seed", async t => {
  const { answer } = transport(t)
  const seed = { sourceRunId: "run", conversationId: "coord", effectiveModelId: "m" }
  answer.body = { ok: true, availability: {}, presentation: {}, state: { controllerTerm: 0, revision: 0, threads: {} } }
  assert.equal(await get(workspaceId), null)
  assert.deepEqual(await get(workspaceId, undefined, seed), {
    configured: false, configure: { sourceRunId: "run", conversationId: "coord" }, effectiveModelId: "m",
  })
  const legacy = { revision: 1, project: { mode: "coordinator", lifecycle: "archived", coordinatorThreadId: "c", target: project.target },
    threads: { c: { role: "coordinator", conversationId: "coord" } } }
  const settings = { revision: 3, goal: "", localAccess: true, useWorktrees: false, preapprovedFolderPaths: [] }
  answer.body = { ok: true, state: legacy, presentation: { settings, actions: ["delete"] } }
  const view = await get(workspaceId)
  assert.equal(view.lifecycle, "archived")
  assert.deepEqual(view.configuration, settings)
  assert.deepEqual(view.offeredActions, ["delete"])
  answer.body = { ok: true, state: { ...legacy, project: { ...legacy.project, settings: { ...settings, revision: 4 } } } }
  await post(workspaceId, { action: "settings", expectedSettingsRevision: 3, patch: { goal: "x" } })
})

test("Project settings reject mismatched identity coercion duplicate members and interrupted replies", async t => {
  const { answer } = transport(t)
  for (const fields of [{ lifecycle: ["active"] }, { workspaceIds: ["elsewhere"] }, { workspaceIds: undefined },
    { coordinatorThreadId: "another" }]) {
    answer.body = screen(fields)
    assert.equal(await get(workspaceId), null)
  }
  answer.body = screen()
  answer.body.presentation.settings.capabilities.actions.push(["archive"])
  assert.deepEqual((await get(workspaceId)).offeredActions, ["restart", "archive"])
  for (const status of [202, 206, 401, 403, 500]) {
    answer.status = status
    await assert.rejects(get(workspaceId), status === 401 || status === 403 ? { status } : { code: "projects_settings_unavailable" })
  }
  answer.status = 200
  for (const body of [JSON.stringify(screen()).replace('"ok":true', '"ok":false,"ok":true'), { ...screen(), error: "bad" }, "{"]) {
    answer.body = body
    await assert.rejects(get(workspaceId), { code: "projects_settings_unavailable" })
  }
})

test("Project settings verify six native receipts and reread once after each successful change", async t => {
  const { calls, answer } = transport(t)
  const view = read(screen())
  const ctx = { view, workspaceId }
  const requestId = "request"
  const patch = { goal: "Țintă 🌟", agentModel: null }
  const configure = { sourceRunId: "run", conversationId: "coord" }
  const saved = { settings: { ...project.settings, ...patch, revision: 5 } }
  for (const [run, request, fields] of [
    [() => save({ ...ctx, patch, resetUnreadable: true }), { action: "settings", expectedSettingsRevision: 4, patch: { ...patch, resetUnreadableSettings: true } }, saved],
    [() => policy({ ...ctx, boundary: "inherit" }), { action: "data_policy", expectedPolicyRevision: 3, boundary: "inherit" }, { dataPolicy: { revision: 4, boundary: "inherit" } }],
    [() => post(workspaceId, { action: "autonomy", expectedAutonomyRevision: 2, mode: "automatic" }).then(() => get(workspaceId)), { action: "autonomy", expectedAutonomyRevision: 2, mode: "automatic" }, { autonomy: { revision: 3, mode: "automatic" } }],
    [() => change({ ...ctx, action: "archive", requestId }), { action: "archive" }, { lifecycle: "archived" }],
    [() => change({ ...ctx, action: "restart", requestId }), { action: "restart", requestId, reason: "User requested coordinator restart." }, {}],
    [() => change({ workspaceId, view: { configured: false, configure }, action: "configure", requestId }), { action: "configure", ...configure, requestId }, { target: { selectedModelId: "" } }],
  ]) {
    answer.body = reply(fields)
    answer.next = screen({ ...fields, target: { selectedModelId: "fresh" } })
    assert.equal((await run()).effectiveModelId, "fresh")
    assert.deepEqual(calls.splice(0), [{ url, method: "POST", body: request }, { url, method: "GET", body: undefined }])
  }
})

test("Project settings refuse stale unrelated or ambiguous acknowledgements without another write", async t => {
  const { calls, answer } = transport(t)
  const view = read(screen())
  const run = () => save({ view, workspaceId, patch: { goal: "new" } })
  for (const body of [{ ok: true }, reply(), reply({ settings: { ...project.settings, revision: 6 } }),
    reply({ workspaceIds: ["other"], settings: { ...project.settings, revision: 5 } }), { ...reply(), error: "error" }]) {
    answer.body = body
    await assert.rejects(run(), { code: "projects_settings_update_failed" })
    assert.deepEqual(calls.splice(0).map(call => call.method), ["POST"])
  }
  answer.body = reply()
  for (const command of [
    { action: "archive" }, { action: "configure", sourceRunId: "r", conversationId: "wrong", requestId: "id" },
    { action: "data_policy", expectedPolicyRevision: 2, boundary: "inherit" },
    { action: "autonomy", expectedAutonomyRevision: 1, mode: "automatic" },
  ]) await assert.rejects(post(workspaceId, command), { code: "projects_settings_update_failed" })
  answer.status = 409
  answer.body = { ok: false, error: "projects_settings_revision_stale", message: "stale" }
  await assert.rejects(run(), { code: "projects_settings_revision_stale" })
  assert.deepEqual(calls.map(call => call.method), Array(5).fill("POST"))
})

test("Project settings apply native scalar list and timing limits before the write", async t => {
  const { calls, answer } = transport(t)
  const view = read(screen())
  for (const patch of [{}, { goal: "🧰".repeat(8001) }, { preapprovedFolderPaths: Array(33).fill("/tmp") },
    { restartAfterSeconds: 59 }, { nudgeAfterSeconds: 86401 }, { minFreeGb: 1.2 }, { checks: [] }]) {
    await assert.rejects(save({ workspaceId, view, patch }), { code: "projects_settings_invalid" })
  }
  assert.equal(calls.length, 0)
  const patch = { goal: "🧰".repeat(8000), nudgeAfterSeconds: 60, giveUpAfterSeconds: 86400, minFreeGb: 0 }
  answer.body = reply({ settings: { ...project.settings, ...patch, revision: 5 } })
  answer.next = screen({ settings: answer.body.state.project.settings })
  assert.equal((await save({ workspaceId, view, patch })).configuration.goal, patch.goal)
  assert.equal(calls.length, 2)
})

test("Owner card list and retry consume the native receipt but never a mixed envelope", async t => {
  const { calls, answer } = transport(t)
  answer.body = { ok: true, cards: [{ ...card, updates: [] }] }
  assert.equal((await list(workspaceId))[0].id, String(card.id))
  answer.body = { ok: true, card }
  assert.equal(await retry(workspaceId, String(card.id)), "closed")
  assert.deepEqual(calls.splice(0), [
    { url: url + "/owner-cards", method: "GET", body: undefined },
    { url: url + "/owner-cards/31/retry", method: "POST", body: undefined },
  ])
  answer.body = { ok: true, cards: [card], card }
  assert.equal(await list(workspaceId), null)
  assert.equal(await retry(workspaceId, "31"), "failed")
  answer.body = { ok: false, cards: [], error: "owner_card_resolved" }
  answer.status = 409
  assert.equal(await retry(workspaceId, "31"), "failed")
})

test("The shared project transport preserves acknowledged bodies and rejects conflicting or partial success", async t => {
  const { calls, answer } = transport(t)
  const archived = reply({ lifecycle: "archived" })
  answer.body = archived
  assert.deepEqual(await post(workspaceId, { action: "archive" }), archived)
  const command = { action: "external_action_settle", actionId: "a", verdict: "done" }
  answer.body = { ok: true, settled: true }
  assert.deepEqual(await post(workspaceId, command), answer.body)
  answer.status = 206
  await assert.rejects(post(workspaceId, command), { code: "projects_settings_update_failed" })
  answer.status = 200
  answer.body = '{"ok":false,"ok":true,"settled":true}'
  await assert.rejects(post(workspaceId, command), { code: "projects_settings_update_failed" })
  assert.equal(calls.length, 4)
})
