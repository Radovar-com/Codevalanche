import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import * as p from "../../lib/generated/contracts/workspace-routes/project-reads.ts"
import { renderProjectReads } from "../../scripts/contracts/generate-project-reads.mjs"

const chat = { id: "c", workspaceId: "w", title: "Work" }
const rows = [
  ["list", { workspaces: [] }, async r => await p.readProjectList(r) !== null],
  ["project", { workspace: { id: "w" } }, r => p.readCreatedProject(r), true],
  ["rename", {}, r => p.readProjectRename(r, "w", "North")],
  ["remove", {}, r => p.readProjectRemoval(r, "w")],
  ["removeChat", {}, p.readProjectChatRemoval],
  ["renameChat", { conversation: chat }, r => p.readProjectChatRename(r, "w", "c", "Work")],
  ["fork", { conversation: chat }, r => p.readForkedProjectChat(r, "w", "parent"), true],
  ["task", { conversation: chat }, r => p.readProjectTask(r, "w"), true],
  ["chats", { conversations: [] }, r => p.readProjectChats(r, "w", "read")],
  ["sample", { created: false, path: "/docs/Codevalanche Sample" }, p.readSampleProject],
]
for (const [name, body, read, creates] of rows) {
  test("project receipt " + name + " requires a completed reply", async () => {
    for (const status of [200, 201, 202, 203, 206, 207, 299, 409, 503]) {
      const result = await read(Response.json({ ok: true, ...body }, { status }))
      assert.equal(typeof result === "boolean" ? result : result.ok, status === 200 || (status === 201 && Boolean(creates)), name + " " + status)
    }
  })
}

test("project status rules trace both new and reused records in the native routes", () => {
  const read = path => readFileSync(path, "utf8").replaceAll("\r", "")
  for (const [from, to] of [
    ["std::cell::Cell::new(201)", "std::cell::Cell::new(202)"],
    ['published_reuse || response["existing"] == true', "published_reuse"],
    ["creation_status.get()", "202"],
    ["NativeResponse::json(status, body)", "NativeResponse::json(206, body)"],
    ['create: Conversations "POST" 201', 'create: Conversations "POST" 202'],
    ['fork: Fork "POST" 201', 'fork: Fork "POST" 202'],
  ]) {
    assert.throws(() => renderProjectReads(path => read(path).replaceAll(from, to)), /Project read contract/u, from)
  }
})

const workspace = { id: "w", name: "North" }
const erased = { messageStores: 1, attachments: 0, row: true, draft: false, localSessions: 0, leftForLater: 0 }
const witnesses = [
  ["project creation", { workspace }, r => p.readCreatedProject(r)],
  ["project rename", { workspace }, r => p.readProjectRename(r, "w", "North")],
  ["project removal", { result: { ok: true, workspaceId: "w", pending: true } }, r => p.readProjectRemoval(r, "w")],
  ["chat removal", { erased }, r => p.readProjectChatRemoval(r, { workspaceId: "w", conversationId: "c" })],
  ["chat rename", { conversation: chat }, r => p.readProjectChatRename(r, "w", "c", "Work")],
  ["fork", { conversation: chat }, r => p.readForkedProjectChat(r, "w", "parent")],
  ["task", { conversation: chat }, r => p.readProjectTask(r, "w")],
  ["activity", { conversations: [chat] }, r => p.readProjectChats(r, "w", "archive")],
]
for (const [name, content, decode] of witnesses) {
  test("a conflicting project identity cannot certify " + name, async () => {
    const read = fields => decode(Response.json({ ok: true, ...content, ...fields }))
    assert.equal((await read({})).ok, true)
    assert.equal((await read({ workspaceId: "w" })).ok, true)
    for (const workspaceId of ["other", 42, ["w"], ""]) assert.equal((await read({ workspaceId })).ok, false)
    if (content.conversation || content.erased) {
      assert.equal((await read({ conversationId: "c" })).ok, true)
      assert.equal((await read({ conversationId: "other" })).ok, false)
    }
  })
}

test("project receipts preserve error information without turning partial payloads into a success", async () => {
  const create = fields => p.readCreatedProject(Response.json({ ok: true, workspace, ...fields }))
  assert.equal((await create({ existing: "false" })).ok, false)
  const denied = await p.readCreatedProject(Response.json({ ok: false, errorCode: "denied", error: "busy" }, { status: 409 }))
  assert.equal(denied.code, "denied")
  assert.equal(denied.error, "busy")
  assert.equal((await p.readProjectChatRemoval(Response.json({ ok: true, erased, conversationId: "unbound" }))).ok, false)
  assert.equal((await p.readProjectRename(Response.json({ ok: true, workspace, result: { workspace, workspaceId: "other" } }),
    "w", "North")).ok, false)
})

test("activity and archive preserve refusals without a success list", async () => {
  for (const action of ["read", "archive"]) {
    for (const status of [403, 409]) {
      const result = await p.readProjectChats(Response.json({ ok: false, code: "denied", error: "busy" }, { status }), "w", action)
      assert.equal(result.ok, false)
      assert.equal(result.code, "denied")
      assert.equal(result.error, "busy")
    }
    assert.equal((await p.readProjectChats(Response.json({ ok: true }), "w", action)).ok, false)
  }
})
