import assert from "node:assert/strict"
import { reviewWire } from "../../lib/generated/contracts/workspace-routes/review-replies.ts"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { runInNewContext } from "node:vm"
import * as client from "../../app/studio/_components/codevalancheStudioActivityContextClient.ts"

import { inboxReply } from "../../lib/generated/contracts/workspace-routes/panel-reads.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const ui = "app/studio/_components/"
const panel = read(ui + "CodevalancheStudioActivityConversationSections.tsx")
const inbox = read(ui + "CodevalancheStudioActivityInbox.tsx")
const hook = read(ui + "useCodevalancheStudioActivityContext.ts")
const readers = hook.includes("codevalancheStudioActivityReplies.ts") ?
  await import("../../app/studio/_components/codevalancheStudioActivityReplies.ts") : {}
const callback = (source, ports) => runInNewContext(stripTypeScriptTypes(source), { ...readers, ...ports })
const workspaceId = "w 1"
const conversationId = "current"
const date = "2026-01-02T03:04:05.123Z"
const pr = { number: 12, state: "open", draft: true, title: "Test" }

async function review(value, status = 200) {
  const states = new Map()
  let count = 0
  const body = panel.split(".then(async (response) => {")[1].split("\n        })")[0]
  const apply = callback("(async response => {" + body + "})", {
    input: { workspaceId }, number: "12", pullRequestStates: states, setStateVersion: fn => { count = fn(count) },
  })
  await apply(Response.json(value, { status }))
  return { count, row: states.get(workspaceId + "#12") }
}

test("the conversation panel needs only summary fields, including when comments are incomplete", async () => {
  for (const state of ["open", "closed", "merged"]) {
    const { count, row } = await review({ ok: true, pullRequest: { ...pr, state, reviewCommentsIncomplete: true } })
    assert.equal(count, 1)
    assert.deepEqual({ ...row }, { state, draft: true, title: "Test" })
  }
})
test("a malformed summary cannot replace the cached state or request a render", async () => {
  for (const changes of [{ state: "draft" }, { draft: 1 }, { title: {} }, { number: 10 }, { workspaceId: "foreign" }]) {
    assert.equal((await review({ ok: true, pullRequest: { ...pr, ...changes } })).count, 0)
  }
})
test("a contradictory or foreign PR reply is ignored even on HTTP success", async () => {
  for (const changes of [{ workspaceId: "foreign" }, { error: "failed" }, { ok: false }]) {
    assert.equal((await review({ ok: true, pullRequest: pr, ...changes })).count, 0)
  }
  assert.equal((await review({ ok: true, pullRequest: pr }, 502)).count, 0)
})

const item = {
  id: "inbox:1", href: "/studio?workspaceId=w+1&conversationId=c%2B1", workspaceId, workspaceName: "Project",
  conversationId: "c+1", conversationTitle: "Question", runId: null, driverRunId: null,
  status: "needs_attention", title: "Task", detail: "", occurredAt: date, lastActivityId: null,
  unread: true, waitingFor: "input",
}
async function poll(value, { status = 200, cancelled = false } = {}) {
  const writes = []
  const body = inbox.split("const load = async () => {")[1].split("\n    }\n    const cancelPoll")[0]
  const load = callback("let controller = null;\n(async () => {" + body + "})", {
    URLSearchParams, AbortController, codevalancheRoutePath: path => path,
    input: { currentWorkspaceId: workspaceId, currentConversationId: conversationId },
    context: "active", cancelled, setReport: data => writes.push(data), setReportContext: key => writes.push(key),
    requestCodevalancheRoute: async () => value instanceof Response ? value : Response.json(value, { status }),
  })
  await load()
  return writes
}
test("a damaged poll keeps valid siblings with correct unread count and incomplete status", async () => {
  const [report, key] = await poll({ ok: true, items: [null, item, { ...item, unread: "yes" }], unreadCount: 3, generatedAt: date })
  assert.equal(key, "active")
  assert.equal(report.items.length, 1)
  assert.deepEqual({ ...report.items[0] }, item)
  assert.equal(report.unreadCount, 1)
  assert.equal(report.truncated, true)
})
test("a real empty poll clears the list and a legacy partial page still renders", async () => {
  const [empty] = await poll({ ok: true, items: [] })
  assert.equal(empty.items.length, 0)
  const [report] = await poll({ ok: true, items: [{ ...item, runId: undefined, driverRunId: undefined }], truncated: true })
  assert.equal(report.items[0].conversationTitle, "Question")
  assert.equal(report.truncated, true)
  assert.ok(Number.isFinite(Date.parse(report.generatedAt)))
})
test("all-invalid, foreign and current rows do not clear a prior inbox", async () => {
  for (const row of [null, { ...item, workspaceId: "other" }, { ...item, href: "/studio" },
    { ...item, conversationId, href: "/studio?workspaceId=w+1&conversationId=current" },
    { ...item, conversationTitle: [] }, { ...item, status: "working" }, { ...item, unread: 1 }]) {
    assert.deepEqual(await poll({ ok: true, items: [row] }), [])
  }
})
test("request scope and the requested 40 row limit apply before publication", async () => {
  for (const mix of [{ error: "failed" }, { workspaceId: "other" }, { currentConversationId: "other" },
    { items: Array(41).fill(item) }]) assert.deepEqual(await poll({ ok: true, items: [item], ...mix }), [])
  const [report] = await poll({ ok: true, items: Array(40).fill(item), truncated: true })
  assert.equal(report.items.length, 40)
})
test("cancelled, HTTP failed and invalid JSON polls keep the previous state", async () => {
  assert.deepEqual(await poll({ ok: true, items: [item] }, { cancelled: true }), [])
  assert.deepEqual(await poll({ ok: true, items: [item] }, { status: 500 }), [])
  assert.deepEqual(await poll(new Response("{")), [])
})

const pin = { id: "p", messageId: "m", label: "Label", done: false, createdAt: date, updatedAt: date, available: false }
const marker = { ...pin, id: "mark", startOffset: 1, endOffset: 2, excerpt: "\ud83d", style: "highlight", color: "red" }
const snapshot = {
  workspaceId, conversationId, accountId: "a", revision: 1, projectInstructions: "", notes: "saved",
  recap: { status: "empty", text: "", sourceMessageId: null, updatedAt: date },
  pinnedMessages: [pin], markers: [marker], updatedAt: date,
}
const reply = (changes = {}) => ({ ok: true, context: { ...snapshot, ...changes } })
const request = { kind: "set_notes", text: "edited" }

async function visit(...responses) {
  const states = [], errors = [], sent = []
  const route = method => () => ({ method, path: "/activity-context" })
  const useContext = callback(hook.slice(hook.indexOf("export function useCodevalancheStudioActivityContext")).replace("export ", "") +
    "\nuseCodevalancheStudioActivityContext", {
    ...client, useState: initial => [initial, next => { if (next?.snapshot) states.push(next) }],
    useRef: current => ({ current }), useEffect: () => {}, useCallback: fn => fn, useMemo: fn => fn(),
    studioT: key => key, createCodevalancheStudioRequestError: failure => { errors.push(failure); return new Error("failed") },
    codevalancheWorkspaceConversationActivityContextRequests: { GET: route("GET"), PATCH: route("PATCH") },
    requestRouteWithin: async (_path, init) => {
      sent.push(init)
      const next = responses.shift()
      return next instanceof Response ? next : Response.json(next)
    },
  })
  const api = useContext({ workspaceId, conversationId })
  await api.refresh()
  return { api, sent, states, errors }
}
test("reads preserve unavailable pins and the native UTF-16 marker excerpt, including mixed lists", async () => {
  const { states } = await visit(reply({
    pinnedMessages: [pin, { ...pin, done: 1 }], markers: [null, marker, { ...marker, color: "invalid" }],
    recap: { status: "ready", text: "Ready", sourceMessageId: "m", updatedAt: date },
  }))
  assert.deepEqual(states[0].snapshot.pinnedMessages, [pin])
  assert.deepEqual(states[0].snapshot.markers, [marker])
  assert.equal(states[0].snapshot.recap.status, "ready")
})
test("reads refuse malformed or foreign context, even with a successful HTTP status", async () => {
  for (const payload of [reply({ workspaceId: "other" }), reply({ conversationId: "other" }),
    { ...reply(), error: "failed" }, { ...reply(), ok: false }, { ...reply(), workspaceId: "other" },
    reply({ revision: -1 }), reply({ revision: 2 ** 53 }), reply({ accountId: "" }),
    reply({ recap: { ...snapshot.recap, status: "ready" } }), reply({ markers: [{ ...marker, endOffset: 1 }] }),
    reply({ pinnedMessages: [{ ...pin, label: "" }] }), reply({ updatedAt: "missing" }), new Response("{")]) {
    const { states, errors } = await visit(payload)
    assert.equal(states.length, 0)
    assert.equal(errors.length, 1)
  }
})
test("document limits count code points and enforce native list sizes", async () => {
  const full = "😀".repeat(12000)
  const { states } = await visit(reply({ notes: full }))
  assert.equal(states[0].snapshot.notes, full)
  for (const changes of [{ notes: full + "!" }, { pinnedMessages: Array(51).fill(pin) }, { markers: Array(101).fill(marker) }]) {
    assert.equal((await visit(reply(changes))).states.length, 0)
  }
})
test("the client preserves the native error code for the existing localized failure path", async () => {
  const { errors } = await visit(Response.json({ ok: false, errorCode: "not_found", error: "Missing" }, { status: 404 }))
  assert.equal(errors[0].errorCode, "not_found")
  assert.equal(errors[0].error, "Missing")
})
test("the write request and optimistic update resolve only to the next revision", async () => {
  const { api, states, sent } = await visit(reply(), reply({ revision: 2, notes: "edited" }))
  const result = await api.mutate(request)
  assert.equal(result.revision, 2)
  assert.equal(states.at(-1).snapshot.notes, "edited")
  assert.equal(states.at(-1).pendingRequestId, null)
  assert.deepEqual(JSON.parse(sent[1].body), { expectedRevision: 1, mutation: request })
  assert.equal(sent[1].method, "PATCH")
})
test("foreign, stale and incomplete confirmations roll back optimistic edits", async () => {
  for (const changes of [{ accountId: "other" }, { conversationId: "other" }, { revision: 1 }, { revision: 3 },
    { markers: [marker, null] }]) {
    const { api, states } = await visit(reply(), reply({ revision: 2, ...changes }))
    await assert.rejects(api.mutate(request), /saveFailed/)
    assert.equal(states.at(-1).snapshot.notes, "saved")
    assert.equal(states.at(-1).pendingRequestId, null)
  }
})
test("conflict still rejects and reloads the remote revision", async () => {
  const conflict = Response.json({ ok: false, error: "Conflict", currentRevision: 3 }, { status: 409 })
  const { api, states, sent } = await visit(reply(), conflict, reply({ revision: 3 }))
  await assert.rejects(api.mutate(request), /Conflict/)
  assert.deepEqual(sent.map(r => r.method), ["GET", "PATCH", "GET"])
  assert.equal(states.at(-1).snapshot.revision, 3)
})
test("native producers still expose the projections consumed here", () => {
  const native = file => read("desktop/native/rust/codevalanche-" + file).replace(/\s+/gu, "")
  assert.equal(inboxReply.shape.items.element.shape.waitingFor.unwrap().value, "input")
  assert.equal(inboxReply.shape.truncated.safeParse(false).success, true)
  assert.equal(inboxReply.shape.truncated.safeParse(0).success, false)
  assert.ok(reviewWire.Item.safeParse({ ok: true, pullRequest: pr }).success)
  assert.ok(native("github/src/model.rs").includes('"state":state,"draft":draft'))
  const http = native("conversations/src/conversation_http.rs")
  assert.ok(http.includes("wire::loaded(&snapshot)"))
  assert.ok(http.includes("wire::saved(&snapshot)"))
  assert.match(native("conversations/src/activity_context/mod.rs"), /doc\.revision=doc\.revision\.checked_add\(1\)/u)
})

for (const [kind, field] of [["set_notes", "notes"], ["set_project_instructions", "projectInstructions"]]) {
  test(kind + " rejects another edit at the expected revision and restores the previous text", async () => {
    const { api, sent, states } = await visit(reply(), reply({ revision: 2, [field]: "edited" }))
    const action = { kind, text: " edited " }
    const saving = api.mutate(action)
    action.text = "edited"
    await assert.rejects(saving, /saveFailed/)
    assert.equal(JSON.parse(sent[1].body).mutation.text, " edited ")
    assert.equal(states.at(-1).snapshot[field], snapshot[field])
    assert.equal(states.at(-1).pendingRequestId, null)
  })
  test(kind + " confirms the exact submitted text, including an empty edit", async () => {
    for (const text of ["", "  é\n😀 ", "\ud83d"]) {
      const { api, states } = await visit(reply(), reply({ revision: 2, [field]: text }))
      assert.equal((await api.mutate({ kind, text }))[field], text)
      assert.equal(states.at(-1).snapshot[field], text)
    }
  })
}
