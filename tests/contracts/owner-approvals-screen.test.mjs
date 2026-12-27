import assert from "node:assert/strict"
import test from "node:test"
import {
  codevalancheStudioCheckRequestCards, codevalancheStudioOwnerUnknownActionCards,
  fetchCodevalancheStudioOwnerApprovals as fetchApprovals, mergeCodevalancheStudioOwnerCopy as merge,
  readCodevalancheStudioOwnerApprovals as read,
} from "../../app/studio/_components/codevalancheStudioOwnerApprovalsModel.ts"

const action = { actionId: "a1", kind: "harness_command", state: "unknown", from: null,
  action: { kind: "harness_command", command: "print target" } }
const question = { requestId: "q", question: "Which?", state: "open", recommended: 1,
  options: [{ label: "A", consequence: "First" }, { label: "B", consequence: "Second" }] }
const check = { id: "c", command: "check one", cwd: "here" }
const routine = { requestId: "r", state: "open", title: "Routine", prompt: "Read",
  schedule: { preset: "weekly", time: "15:31", weekday: 2 } }
const part = { title: "Part", instructions: "Read", result: "Done", check: "Review", model: null, effort: null, after: [] }
const plan = { state: "open", planId: "p", atMs: 1, parts: [part] }
const page = { ok: true, openActions: [action], ownerQuestions: [question], checkRequests: [check], routineProposals: [routine], startPlan: plan }
const source = (t, answer) => t.mock.method(globalThis, "fetch", answer)

test("owner approvals read the exact project once and carry validated rows into cards", async t => {
  const timers = t.mock.method(AbortSignal, "timeout", () => new AbortController().signal)
  const calls = source(t, async () => Response.json(page))
  const result = await fetchApprovals("w 1")
  assert.equal(calls.mock.calls.length, 1)
  const [path, init] = calls.mock.calls[0].arguments
  assert.equal(path, "/api/codevalanche/workspaces/w%201/projects/approvals")
  assert.equal(init.method, "GET")
  assert.equal(init.cache, "no-store")
  assert.equal(init.credentials, "same-origin")
  assert.ok(init.signal)
  assert.deepEqual(timers.mock.calls[0].arguments, [15000])
  assert.equal(codevalancheStudioOwnerUnknownActionCards(result)[0].what.command, action.action.command)
  assert.equal(codevalancheStudioCheckRequestCards(result.coordinator.checkRequests)[0].what.folder, check.cwd)
  assert.deepEqual(result.coordinator.ownerQuestions, [question])
  assert.deepEqual(result.coordinator.routineProposals, [routine])
  assert.deepEqual(result.coordinator.startPlan, plan)
  assert.equal(read(page).coordinator.startPlan, plan)
  assert.deepEqual(read({ ok: true, openActions: [] }), { openActions: [] })
  assert.deepEqual(read({ ok: true, requests: [{}], toolMarks: [], openActions: null }), { openActions: [] })
})

test("owner approvals reject HTTP ambiguity, explicit failures, malformed bodies and unrelated projects", async t => {
  let answer
  source(t, () => answer())
  for (const status of [202, 206, 401, 403, 404, 409, 503]) {
    answer = () => Response.json(page, { status })
    assert.equal(await fetchApprovals("w"), null, String(status))
  }
  for (const value of [null, {}, { ok: true }, { ok: true, openActions: null }, { ...page, workspaceId: "other" },
    { ...page, ok: false }, { ...page, partial: true }, { ...page, error: "missions_unavailable" },
    { ...page, code: "future" }, { ...page, reason: "refused" }, { ...page, openActions: "bad" }]) {
    answer = () => Response.json(value)
    assert.equal(await fetchApprovals("w"), null)
  }
  answer = () => new Response("{")
  assert.equal(await fetchApprovals("w"), null)
})

test("owner approvals invalidate a late read, preserve the last good copy and never issue a write", async t => {
  const controller = new AbortController()
  let respond = () => { controller.abort(); return Response.json(page) }
  const calls = source(t, () => respond())
  const previous = { ...read(page), closedActionIds: ["a0"], checkingActionIds: ["a1"] }
  const cancelled = await fetchApprovals("w", controller.signal)
  assert.equal(cancelled, null)
  assert.deepEqual(merge(previous, cancelled, []), { ...previous, ownerCards: [] })
  for (const reason of ["AbortError", "TimeoutError"]) {
    respond = () => { throw new DOMException("late", reason) }
    assert.equal(await fetchApprovals("w"), null)
  }
  for (const id of ["", ".", "..", "w/sub", "w\\other"]) assert.equal(await fetchApprovals(id), null)
  assert.equal(await fetchApprovals("w", controller.signal), null)
  assert.deepEqual(calls.mock.calls.map(call => call.arguments[1].method), ["GET", "GET", "GET"])
})

test("owner approvals isolate broken rows, out-of-range options and malformed plans without losing good siblings", async t => {
  source(t, () => Response.json({ ...page,
    openActions: [null, action, { ...action, actionId: "wrong", workspaceId: "other" },
      { ...action, actionId: "foreign", action: { kind: "future" } }],
    ownerQuestions: [question, { ...question, requestId: "bad", recommended: 2 },
      { ...question, requestId: "long", question: "🐈".repeat(1001) }],
    checkRequests: [check, { ...check, id: "bad", kind: "unknown" }, { ...check, id: "failed", error: "refused" }],
    routineProposals: [routine, { ...routine, requestId: "bad", schedule: { preset: "weekly", weekday: 0 } }],
    startPlan: { ...plan, parts: [{ ...part, after: [{ part: 0 }] }] },
  }))
  const result = await fetchApprovals("w")
  assert.equal(result.incomplete, true)
  const previous = { openActions: [], closedActionIds: ["a0", action.actionId], checkingActionIds: ["a2"] }
  const copy = merge(previous, result, [])
  assert.deepEqual(copy.openActions, [])
  assert.deepEqual(copy.closedActionIds, previous.closedActionIds)
  assert.deepEqual(copy.checkingActionIds, previous.checkingActionIds)
  assert.deepEqual(result.openActions, [action])
  assert.deepEqual(result.coordinator, { ownerQuestions: [question], checkRequests: [check], routineProposals: [routine], startPlan: null })
  assert.equal(read({ ...page, ownerQuestions: [{ ...question, question: "🐈".repeat(1000) }] }).coordinator.ownerQuestions.length, 1)
})

test("owner approvals refuse both copies of a duplicate ID and never publish a wholly broken list as empty", async t => {
  let value = { ...page, openActions: [action, { ...action, action: { ...action.action, command: "different" } }],
    checkRequests: [check, { ...check, command: "other" }] }
  source(t, () => Response.json(value))
  const several = await fetchApprovals("w")
  assert.deepEqual(codevalancheStudioOwnerUnknownActionCards(several), [])
  assert.deepEqual(several.coordinator.checkRequests, [])
  assert.deepEqual(several.coordinator.ownerQuestions, [question])
  value = { ...page, openActions: [action, { actionId: action.actionId, action: null }] }
  assert.deepEqual((await fetchApprovals("w")).openActions, [])
  value = { ok: true, openActions: [{ state: "unknown" }] }
  assert.equal(await fetchApprovals("w"), null)
  value = { ok: true, openActions: [], checkRequests: "bad" }
  assert.equal(await fetchApprovals("w"), null)
})

test("owner approvals enforce the four-option boundary, setup type and routine units before display", async t => {
  const maximum = { ...question, options: [...question.options, ...question.options], recommended: 3 }
  let value = { ...page, ownerQuestions: [maximum], checkRequests: [{ ...check, kind: "setup" }] }
  source(t, () => Response.json(value))
  const full = await fetchApprovals("w")
  assert.equal(full.coordinator.ownerQuestions[0].recommended, 3)
  assert.match(codevalancheStudioCheckRequestCards(full.coordinator.checkRequests)[0].title.key, /setupTitle$/u)
  for (const bad of [{ ...maximum, options: [...maximum.options, question.options[0]] },
    { ...question, options: [{ label: "a", consequence: "b" }] },
    { ...question, options: [question.options[0], { label: "🐈".repeat(41), consequence: "c" }] },
    { ...question, options: [question.options[0], { label: "b", consequence: "c".repeat(201) }] }]) {
    value = { ...page, ownerQuestions: [bad] }
    assert.deepEqual((await fetchApprovals("w")).coordinator.ownerQuestions, [])
  }
  for (const schedule of [{ preset: "future" }, { preset: "daily", time: "24:00" }, { preset: "weekly", weekday: 8 }]) {
    value = { ...page, routineProposals: [{ ...routine, schedule }] }
    assert.deepEqual((await fetchApprovals("w")).coordinator.routineProposals, [])
  }
})
