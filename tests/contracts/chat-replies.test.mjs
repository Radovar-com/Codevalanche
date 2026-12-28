import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { isDraftWorkspaceConversationId } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"

registerRepositoryImportResolution()
const { fetchAgentChatConversationGoals: getGoals, postAgentChatConversationGoalAction: post } =
  await import("../../app/studio/_components/containers/agentChatGoals.ts")
const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const ui = file => read("app/studio/_components/containers/" + file)
const readers = ui("agentChatGoals.ts").includes("readGoalReply")
  ? await import("../../lib/generated/contracts/workspace-routes/chat-replies.ts") : {}
const callback = (source, scope) => runInNewContext(stripTypeScriptTypes("(" + source + ")"), {
  ...readers, studioT: key => key, createCodevalancheStudioRequestError: () => Error("refused"),
  Error, Response, isDraftWorkspaceConversationId, ...scope,
})
const target = { workspaceId: "w", conversationId: "c" }
const row = { id: "new", workspaceId: "w", title: "Test" }
const receipt = { ok: true, conversation: row }
const reply = value => async () => Response.json(value)

test("goal creation accepts historical receipts but rejects foreign, draft and invalid ids", async () => {
  const create = callback(ui("agentChatGoalConversation.ts").split("export async function createAgentChatGoalConversation")[1]
    .replace("(", "async function("), {
    createCodevalancheStudioMessage: key => key, buildGoalConversationTitle: text => text,
    codevalancheCreateWorkspaceConversationRequest: () => ({ path: "/conversation", method: "POST" }),
  })
  const run = value => create({ workspaceId: "w", objective: "Plan", fetchImpl: reply(value) })
  assert.equal((await run({ conversation: { id: "legacy" } })).conversationId, "legacy")
  assert.equal((await run({ ...receipt, conversation: { ...row, id: "😀".repeat(96) } })).ok, true)
  for (const bad of [{ ...receipt, ok: false }, { ...receipt, error: "busy" }, { ...receipt, conversationId: "other" },
    ...[{ workspaceId: "other" }, { id: "draft-new" }, { id: 1 }, { id: "\ud800" }, { id: "😀".repeat(97) },
      { id: "a\0b" }, { sideChat: true }].map(change => ({ ...receipt, conversation: { ...row, ...change } }))]) {
    assert.equal((await run(bad)).ok, false)
  }
})

test("first send and handoff cannot use a rejected or previous conversation", async () => {
  const materializer = ui("agentChatDraftConversationMaterialization.ts")
  const readReceipt = materializer.slice(materializer.indexOf("    const payload"), materializer.indexOf("    browserMaterialization?."))
  const accept = callback("async (response, input) => {\n" + readReceipt + "\nreturn conversationId\n}", {})
  assert.equal(await accept(Response.json(receipt), target), "new")
  await assert.rejects(accept(Response.json({ ...receipt, ok: false }), target), /refused/u)
  const writes = []
  let body
  const handoff = callback(ui("useAgentChatHandoffControl.tsx").split("openInNewThread: ")[1].split(",\n    buildId:")[0], {
    input: { selectedWorkspace: { id: "w" }, conversationId: "c" }, withoutCodevalancheStudioProjectFolders: () => null,
    requestCodevalancheRoute: async () => Response.json(body), codevalancheRoutePath: () => "/create",
    writeStoredComposerRunDraftState: (_subject, _workspace, id) => writes.push(id),
    buildStudioChatComposerRunDraft: draft => draft, buildStudioChatAttachmentBatchId: () => "batch",
    workspaceRevisionRef: { current: "v" }, router: { push() {}, refresh() {} }, buildStudioConversationHref: () => "/",
  })
  for (const conversation of [{ ...row, id: "c" }, { ...row, workspaceId: "other" }]) {
    body = { ok: true, conversation }
    assert.equal(await handoff({ body: "Draft", target: {} }), false)
  }
  assert.deepEqual(writes, [])
  body = receipt
  assert.equal(await handoff({ body: "Draft", target: {} }), true)
  assert.deepEqual(writes, ["new"])
})

test("fork receipts stay bound to the exact source and respect body timeouts", async () => {
  let response
  const fork = callback(ui("agentChatConversationActions.ts").split("forkConversation: ")[1].split(",\n      buildBranchTitle:")[0], {
    requestCodevalancheRoute: async () => response, modelAuthorityTicket: {}, isModelAuthorityTicketCurrent: () => true,
    codevalancheForkWorkspaceConversationRequest: () => ({ path: "/fork", method: "POST" }),
  })
  for (const change of [{ id: "c" }, { workspaceId: "other" }, { forkedFromConversationId: "other" }, { id: [] }]) {
    response = Response.json({ ...receipt, conversation: { ...row, ...change } })
    await assert.rejects(fork(target), /refused/u)
  }
  response = Response.json({ conversation: { id: "new", forkedFromConversationId: "c" } })
  assert.equal((await fork(target)).conversationId, "new")
  const timeout = Object.assign(Error("slow"), { code: "native_request_timeout" })
  response = { ok: true, json: async () => { throw timeout } }
  await assert.rejects(fork(target), error => error === timeout)
})

test("side chat refuses conflicting forks and distinguishes header and body failures", async () => {
  const source = ui("useCodevalancheStudioSideChat.ts")
  const start = source.search(/(?:async )?function readSideChatCreation\(/u)
  const readSide = callback(source.slice(start, source.indexOf("\ntype CodevalancheStudioSideChatActivationState")), {})
  for (const change of [{ id: "c" }, { sideChat: false }, { workspaceId: "other" }, { forkedFromConversationId: "other" }]) {
    const value = await readSide(Response.json({ ...receipt, conversation: { ...row, ...change } }), "w", "c")
    assert.equal(value.conversation, undefined)
  }
  assert.equal((await readSide(Response.json({ conversation: { id: "old" } }), "w")).conversation.id, "old")
  const bad = { ok: true, json: async () => { throw Error("slow") } }
  await assert.rejects(readSide(bad, "w"), /slow/u)
  assert.equal((await readSide({ ...bad, ok: false }, "w")).conversation, undefined)
})

const active = { ...target, id: "a", objective: "Plan", status: "active", controlState: "running",
  controlRevision: 1, updatedAt: "2026-10-01T04:05:06Z" }
const done = { ...active, id: "b", status: "complete", controlState: undefined }
const good = { ok: true, goals: [active], activeGoal: active }
const readGoals = value => getGoals({ ...target, fetchImpl: reply(value) })

test("damaged goal reads retain unambiguous rows in the current visit and signal failure", async () => {
  const source = ui("useAgentChatGoalRegistry.ts")
  const refresh = source.slice(source.indexOf("  async function refreshConversationGoals("), source.indexOf("  async function postGoalActionForConversation("))
  const visible = [], errors = []
  const read = callback(refresh, {
    captureGoalScope: () => target, input: { ...target, setError: error => errors.push(error) },
    fetchAgentChatConversationGoals: async () => readGoals({ ...good, goals: [null, done, active, { ...done, id: "x", workspaceId: "other" }] }),
    apply: (_, result) => visible.push(...result.goals), isGoalScopeCurrent: () => true,
  })
  const result = await read()
  assert.equal(result.ok, false)
  assert.equal(result.partial, true)
  assert.deepEqual(visible.map(goal => goal.id), ["b", "a"])
  assert.equal(errors.length, 1)
  assert.equal((await readGoals({ ok: true, goals: [], activeGoal: null })).ok, true)
})

test("unknown lists and contradictory active goals never become a valid empty result", async () => {
  for (const body of [null, {}, { ok: true }, { ...good, goals: {} }, { ...good, goals: [active, active] },
    { ...good, activeGoal: { ...active, objective: "Changed" } }, { ...good, error: "busy" },
    ...[{ controlState: "future" }, { status: "future" }, { controlRevision: -1 }, { evidenceRefs: [5] },
      { conversationId: "other" }, { id: "x".repeat(121) }].map(change => ({ ...good, goals: [{ ...active, ...change }] }))]) {
    const result = await readGoals(body)
    assert.equal(result.ok, false)
    assert.equal(result.activeGoal, null)
  }
  assert.equal((await readGoals(good)).activeGoal.id, "a")
})

test("goal writes never accept foreign identities or incomplete receipts", async () => {
  const action = { action: "set_goal", objective: active.objective }
  const send = (payload, intent = action) => post({ ...target, action: intent, fetchImpl: reply(payload) })
  const created = { ...good, goal: active }
  assert.equal((await send(created)).ok, true)
  for (const value of [{ ...created, goals: [active, null] }, { ...created, goal: { ...active, conversationId: "x" } }]) {
    const result = await send(value)
    assert.equal(result.ok, false)
    assert.equal(result.ambiguous, true)
    assert.equal(result.partial, false)
  }
  assert.equal((await send(good, { action: "pause_goal", goalId: "other" })).ok, false)
  assert.equal((await send(good, { action: "complete_goal", goalId: "a" })).ok, false)
  const { mergeAgentChatGoalSnapshots } = await import("../../app/studio/_components/containers/agentChatGoalSnapshots.ts")
  const legacy = { ...active, updatedAt: undefined }
  const old = await send({ ...good, goals: [legacy], activeGoal: legacy, goal: legacy })
  assert.equal(old.ok, true)
  const merged = mergeAgentChatGoalSnapshots({ current: [active, done], incoming: old.goals, conversationId: "c" })
  assert.equal(merged.find(row => row.id === "a").updatedAt, active.updatedAt)
  const pause = { action: "pause_goal", goalId: "a", intentId: "one", expectedControlRevision: 1 }
  const paused = { ...active, controlRevision: 2, controlState: "paused" }
  const respond = goal => send({ ...good, activeGoal: goal, goals: [goal] }, pause)
  assert.equal((await respond(active)).ok, false)
  assert.equal((await respond({ ...active, controlRevision: 2 })).ok, false)
  assert.equal((await respond(paused)).ok, true)
  const receipt = { intentId: "one", controlState: "paused", expectedControlRevision: 1, resultControlRevision: 2,
    reason: null, runId: null }
  const newer = { ...active, controlRevision: 3, controlReceipts: [receipt] }
  assert.equal((await respond(newer)).ok, true)
  assert.equal((await respond({ ...newer, controlReceipts: [{ ...receipt, intentId: "other" }] })).ok, false)
  for (const status of [400, 409, 503]) {
    const result = await post({ ...target, action, fetchImpl: async () => Response.json({ ok: false, error: "busy" }, { status }) })
    assert.equal(result.conflict, status === 409)
    assert.equal(result.ambiguous, status >= 500)
  }
})


test("control receipts identify the requested transition even on a later replay", async () => {
  for (const [action, state] of Object.entries({ pause_goal: "paused", resume_goal: "running", stop_goal: "stopped" })) {
    const intent = { action, goalId: active.id, expectedControlRevision: 1, intentId: "this" }
    const proof = { intentId: intent.intentId, expectedControlRevision: 1, resultControlRevision: 2,
      actorId: "user", controlState: state, reason: null, runId: null }
    const other = state === "running" ? "paused" : "running"
    const confirm = async (controlRevision, controlState, controlReceipts) => {
      const row = { ...active, controlRevision, controlState, controlReceipts }
      const result = await post({ ...target, action: intent,
        fetchImpl: reply({ ok: true, goals: [row], goal: row, activeGoal: row }) })
      return result.ok
    }
    assert.equal(await confirm(2, state, undefined), true)
    assert.equal(await confirm(2, state, [proof]), true)
    assert.equal(await confirm(3, other, [proof]), true)
    assert.equal(await confirm(2, other, [proof]), false)
    for (const invalid of [[], [proof, proof], [{ ...proof, intentId: "foreign" }],
      [{ ...proof, resultControlRevision: 3 }], [{ ...proof, expectedControlRevision: 0 }],
      [{ ...proof, reason: "different" }], [proof, { ...proof, intentId: "other" }]]) {
      assert.equal(await confirm(2, state, invalid), false)
      assert.equal(await confirm(3, state, invalid), false)
    }
  }
})

test("chat projection catches native receipt, identity and goal policy drift", async t => {
  const { renderChatReplies, chatOutput } = await import("../../scripts/contracts/generate-chat-replies.mjs")
  const expected = read(chatOutput)
  assert.equal(renderChatReplies(read), expected)
  const cases = [
    ["goals/mod", 'valid_date(&goal["updatedAt"])', 'valid_date(&goal["otherAt"])'],
    ["goals/mod", 'a["objectiveAchieved"] != true', 'a["objectiveAchieved"] != false'],
    ["goals/mod", 'a["evidenceRefs"] != goal["evidenceRefs"]', 'a["evidenceRefs"] == goal["evidenceRefs"]'],
    ["goals/mod", '"sourceUpdatedAt":body["expectedUpdatedAt"]', '"sourceUpdatedAt":now'],
    ["goals/mod", 'g["completionAttestation"]["sourceUpdatedAt"] != body', 'g["completionAttestation"]["reviewedAt"] != body'],
    ["goals/mod", 'text(body, "reason").trim()', 'text(body, "reason").trim_end()'],
    ["goals/mod", 'text(body, "summary").trim()', 'text(body, "summary").trim_end()'],
    ["goals/mod", 'bounded("summary", 1000, true)', 'bounded("summary", 999, true)', true],
    ["goals/mod", '"consecutiveBlockedTurnsRequired":3', '"consecutiveBlockedTurnsRequired":4', true],

    ["goals/mod", '"resultControlRevision":revision', '"resultControlRevision":0'],
    ["goals/mod", ".map(|v| v + 1)", ".map(|v| v + 2)"],
    ["goals/mod", 'r["runId"] != run', 'r["runId"] == run'],
    ["conversation_http/wire", ' => "conversation"', ' => "different"'],
    ["conversation_http", "wire::created(&row)", "wire::forked(&row)"],
    ["conversation_http", 'goals::list(ctx, wid, &cid, true)', 'goals::list(ctx, wid, &cid, false)'],
    ["conversation_http/wire", 'member(&mut map, "ok",', 'member(&mut map, "changed",'],
    ["conversations/summary_serde", 'serialize_entry("workspaceId"', 'serialize_entry("wrong"'],
    ["goals/mod", '"pause_goal" => "paused"', '"pause_goal" => "other"', true],
    ["goals/mod", '"activeGoal":active', '"wrong":active'],
    ["imports/wire/operations", "CHAT_UTF16: usize = 96", "CHAT_UTF16: usize = 95", true],
    ["conversations/mod", "row.id.encode_utf16().count() >", "row.id.chars().count() >"],
    ["conversations/mod", "row.title.code_points() > 120", "row.title.code_points() > 119", true],
    ["goals/mod", '("id", 120)', '("id", 121)', true],
    ["goals/mod", '("actorId", 120)', '("actorId", 121)', true],
    ["goals/mod", '("relatedRunIds", 64, 160)', '("relatedRunIds", 63, 160)', true],
    ["goals/mod", '("evidenceRefs", 256, 500)', '("evidenceRefs", 255, 500)', true],
    ["goals/mod", 'a.len() > 32', 'a.len() > 31', true],
    ["goals/mod", '9_007_199_254_740_991', '9_007_199_254_740_990', true],
    ["goals/mod", '"active", "complete", "blocked"', '"active", "complete", "other"', true],
    ["goals/mod", '"running" | "paused" | "stopped"', '"running" | "paused" | "other"', true],
  ]
  for (const [file, before, after, generated] of cases) {
    const path = "desktop/native/rust/codevalanche-conversations/src/" + file + ".rs"
    assert.ok(read(path).includes(before), before)
    const changed = () => renderChatReplies(f => f === path ? read(f).replaceAll(before, after) : read(f))
    if (generated) assert.notEqual(changed(), expected, before)
    else assert.throws(changed, /Chat reply contract:/u, before)
  }
  assert.equal(renderChatReplies(read), expected)
  t.diagnostic("Chat mutations: " + cases.length)
})

test("completion proof binds the reviewed version, objective and ordered references", async () => {
  const request = { action: "complete_goal", goalId: done.id, expectedUpdatedAt: active.updatedAt,
    objectiveAchieved: true, noRequiredWorkRemaining: true, evidenceReviewed: true, summary: "Done" }
  const time = "2026-10-01T04:06:07.456789+00:00"
  const proof = { kind: "authenticated_principal_attestation", actorId: "user", sourceUpdatedAt: active.updatedAt,
    reviewedAt: time, objectiveSnapshot: done.objective, objectiveAchieved: true, noRequiredWorkRemaining: true,
    evidenceReviewed: true, evidenceRefs: ["a", "b"], summary: "Done" }
  const completed = { ...done, completedAt: time, updatedAt: time, evidenceRefs: proof.evidenceRefs, completionAttestation: proof }
  const response = goal => ({ ok: true, activeGoal: null, goals: [goal] })
  const send = goal => post({ ...target, action: request, fetchImpl: reply(response(goal)) })
  assert.equal((await send(completed)).ok, true)
  const stale = { ...completed, completionAttestation: { ...proof, sourceUpdatedAt: time } }
  assert.equal((await send(stale)).ok, false)
  assert.equal((await readGoals(response(done))).ok, true)
  assert.equal((await send(done)).ok, false)
  const { confirmsGoalCompletion } = readers
  assert.equal(confirmsGoalCompletion(completed, request), true)
  assert.equal(confirmsGoalCompletion(completed, { ...request, summary: "A retry" }), true)
  assert.equal(confirmsGoalCompletion(completed, { ...request, goalId: "x" }), false)
  assert.equal(confirmsGoalCompletion(completed, { ...request, expectedUpdatedAt: time }), false)
  assert.equal(confirmsGoalCompletion(done, request), false)
  for (const change of [{ kind: "other" }, { actorId: 7 }, { sourceUpdatedAt: "yesterday" }, { reviewedAt: active.updatedAt },
    { objectiveSnapshot: "Other" }, { objectiveAchieved: false }, { noRequiredWorkRemaining: false }, { evidenceReviewed: false },
    { evidenceRefs: ["b", "a"] }, { evidenceRefs: ["a", "b", "b"] }, { summary: "\u0085" }, { summary: "a".repeat(1001) }]) {
    const bad = { ...completed, completionAttestation: { ...proof, ...change } }
    const result = await send(bad)
    assert.equal(result.ok, false)
    assert.equal(result.ambiguous, true)
    assert.equal(confirmsGoalCompletion(bad, request), false)
    const mixed = await readGoals({ ...good, goals: [active, bad] })
    assert.deepEqual(mixed.goals, [active])
    assert.equal(mixed.partial, true)
  }
  assert.equal((await send({ ...completed, evidenceRefs: [] })).ok, false)
  const alternate = { ...completed, completionAttestation: { ...proof, sourceUpdatedAt: time } }
  assert.equal((await readGoals({ ...response(completed), goal: alternate })).ok, false)
})

test("goal receipts preserve native trim and reject contradictory copies or refusals", async () => {
  const receipt = { intentId: "one", actorId: "user", expectedControlRevision: 1, resultControlRevision: 2,
    controlState: "paused", reason: "reason", runId: null }
  const message = proof => ({ ...active, controlState: "paused", controlRevision: 2, controlReceipts: [proof] })
  const row = message(receipt)
  const body = { ok: true, goals: [row], activeGoal: row }
  const send = (payload, reason = "reason") => post({ ...target, fetchImpl: reply(payload),
    action: { action: "pause_goal", goalId: active.id, expectedControlRevision: 1, intentId: "one", reason } })
  assert.equal((await send(body, "\u0085reason\u0085")).ok, true)
  assert.equal((await send(body, "\ufeffreason")).ok, false)
  const newer = message({ ...receipt, reason: "\ufeffreason" })
  assert.equal((await send({ ...body, activeGoal: newer, goals: [newer] }, "\ufeffreason")).ok, true)
  assert.equal((await send({ ...body, activeGoal: message({ ...receipt, intentId: "other" }) })).ok, false)
  for (const error of [{ reason: "action-failed" }, { code: "operation_failed" }, { errorInfo: {} }]) {
    assert.equal((await send({ ...body, ...error })).ok, false)
    assert.equal(readers.readCreatedConversation(true, { ok: true, conversation: { id: "created" }, ...error }, target).conversation, undefined)
  }
  for (const proof of [{}, { ...receipt, actorId: 7 }, { ...receipt, reason: {} }, { ...receipt, runId: 1 }]) {
    const broken = message(proof)
    assert.equal((await send({ ...body, activeGoal: broken, goals: [broken] })).ok, false)
  }
})

test("goal reads check dates and rules when present without losing older neighbors", async () => {
  const { completionRule, blockedRule } = readers.chatReplyPolicy
  const known = { ...active, completionRule, blockedRule, createdAt: "2024-02-29T23:59:60Z" }
  assert.equal((await readGoals({ ...good, activeGoal: known, goals: [known] })).ok, true)
  for (const change of [{ createdAt: "2026-02-29T00:00:00Z" }, { updatedAt: "now" }, { latestProgressSummary: 5 },
    { completionRule: { ...completionRule, requiresEvidenceAudit: false } }, { blockedRule: { ...blockedRule, status: "active" } }]) {
    const bad = { ...known, ...change }
    const result = await readGoals({ ...good, activeGoal: bad, goals: [bad, done] })
    assert.equal(result.ok, false)
    assert.deepEqual(result.goals.map(goal => goal.id), [done.id])
  }
})
