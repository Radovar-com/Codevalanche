import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { readFileSync } from "node:fs"
import { createCodevalancheStudioBootstrapReadAhead } from "../../app/studio/_components/boot/codevalancheStudioBootstrapReadAhead.ts"
import { createStudioProjectsViewRead } from "../../app/studio/_components/codevalancheStudioProjectsViewRead.ts"
import { createStudioEngineProjectDisplay } from "../../app/studio/_components/codevalancheStudioEngineState.ts"

const first = { id: "first", workspaceId: "kept" }
const archived = { id: "saved", workspaceId: "kept", archived: true }
const choice = (conversationId: unknown) => ({ ok: true, configured: true, scope: "selection",
  plan: { session: { project: { workspaceId: "kept" }, conversationId } } })
async function speculate(rows: unknown[], saved: unknown, extra: object = {}) {
  const resource = "/api/codevalanche/workspaces/kept"
  const list = { ok: true, conversations: rows, ...extra }
  const asked: string[] = []
  const read = createCodevalancheStudioBootstrapReadAhead({
    searchParams: new URLSearchParams(),
    async fetcher(url) {
      if (url.includes("/conversation?")) asked.push(new URL(url, "http://studio.test").searchParams.get("conversationId")!)
      if (url.includes("/conversations?")) return Response.json(list)
      if (url.includes("/session-recovery?")) return Response.json(saved)
      return Response.json({ ok: true })
    },
  })
  await read(resource, {})
  assert.deepEqual(await (await read(resource + "/conversations?archived=include", {})).json(), list)
  await setImmediate()
  return asked
}

test("project speculation accepts archived choices and older summaries", async () => {
  assert.deepEqual(await speculate([first, archived], choice("saved")), ["saved"])
  assert.deepEqual(await speculate([archived, { id: "older" }], { ok: true, configured: false }), ["older"])
  assert.deepEqual(await speculate([first], choice(null)), ["first"])
  assert.deepEqual(await speculate([first], { ok: true, configured: true, plan: { session: { project: null, conversationId: null } } }), ["first"])
})

test("project speculation rejects mixed owners and ambiguous lists without consuming loader data", async () => {
  for (const row of [{ ...first, workspaceId: "other" }, { id: 7 }, { ...first, archived: 0 }, archived]) {
    assert.deepEqual(await speculate([row, archived], choice("saved")), [])
  }
  assert.deepEqual(await speculate([first], choice("first"), { error: "bad" }), [])
})

test("project speculation rejects malformed selection and applies the native UTF16 bound", async () => {
  const value = "🟠".repeat(256)
  assert.deepEqual(await speculate([{ id: value }], choice(value)), [value])
  assert.deepEqual(await speculate([{ id: value + "x" }], choice(value + "x")), [])
  for (const saved of [choice(7), { ...choice("first"), scope: "other" }, { ...choice("first"), error: "bad" }]) {
    assert.deepEqual(await speculate([first], saved), [])
  }
})

const result = { id: "result:a", label: "Answer", kind: "result", threadId: "a", conversationId: "c", createdAt: "2026-01-02T03:04:05.000Z" }
const file = { ...result, id: "f", kind: "file", path: "note.txt" }
async function library(items: unknown[], extra: object = {}) {
  const previous = globalThis.fetch
  globalThis.fetch = async () => Response.json({ ok: true, view: { items }, ...extra })
  const display = createStudioEngineProjectDisplay()
  const view = createStudioProjectsViewRead({ scopeKey: "s", workspaceId: "w", conversationId: "lead", readUrl: "/a", streamUrl: "/b" }, display, "library", () => true)
  const release = view.subscribe(() => {})
  try {
    await setImmediate()
    return view.getSnapshot()
  } finally { release(); view.stop(); globalThis.fetch = previous }
}

test("project library preserves good neighbors and marks incomplete results", async () => {
  const state = await library([file, null, { ...result, label: 10 }, { ...result, conversationId: [] }, result])
  assert.equal(state?.phase, "ready")
  assert.deepEqual(state?.library?.items, [file, result])
  assert.equal(state?.refreshFailed, true)
})

test("project library enforces native result identity without rejecting empty views", async () => {
  for (const row of [{ kind: "future" }, { id: "result:b" }, { threadId: "" }, { createdAt: "bad" }, { href: 3 }]) {
    assert.deepEqual((await library([{ ...result, ...row }, file]))?.library?.items, [file])
  }
  const empty = await library([])
  assert.deepEqual(empty?.library?.items, [])
  assert.equal(empty?.refreshFailed, undefined)
})

test("project library refuses contradictory envelopes and wholly invalid lists", async () => {
  for (const payload of [{ ok: false }, { error: "bad" }]) {
    assert.equal((await library([file], payload))?.phase, "error")
  }
  assert.equal((await library([null, { ...result, label: 10 }]))?.phase, "error")
})

test("project reads follow Rust owners and reject unilateral wire changes", async () => {
  const { projectReadsOutput, renderProjectReads } = await import("../../scripts/contracts/generate-project-reads.mjs")
  const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
  const snapshot = read(projectReadsOutput)
  assert.equal(renderProjectReads(read), snapshot)
  for (const token of ['wire::listed(&raw, revision)', ' => "conversations"', 'serialize_entry("workspaceId"', '!map["archived"].is_boolean()', 'request.query.get("archived")', 'serialize_entry("id", &self.id)', 'workspace_id: String',
    'Some("selection")', '"configured":true,"scope"', '"plan":{"session":{"project":saved', 'bounded_id(&v["workspaceId"])', '"conversationId":saved["conversationId"]', '"scope":"selection"',
    'Some("library")', '"view": views::library(&agents)', '"label": a.title', '"conversationId": a.conversation_id', '"createdAt": iso(a.updated_at_ms)', '"id": format!("result:{}"', '"threadId": a.agent_id', 'pub struct Agent {', '"items": items']) {
    assert.throws(() => renderProjectReads((file: string) => read(file).replaceAll(token, "changed")), /Project read contract/u, token)
  }
  for (const token of ['Some("include") => "include"', "encode_utf16().count() <= 512", '"kind": "result"', '"result:{}"']) {
    assert.notEqual(renderProjectReads((file: string) => read(file).replaceAll(token, token.replace("include", "all").replace("512", "123").replace("result", "row"))), snapshot, token)
  }
})
