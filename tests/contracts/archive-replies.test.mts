import assert from "node:assert/strict"
import test from "node:test"
import {
  applyCodevalancheArchiveSweep,
  deleteCodevalancheAppArchiveEntries,
  loadCodevalancheAppArchive,
  readCodevalancheArchiveExcerpt,
  unarchiveCodevalancheAppArchiveEntry,
  unarchiveCodevalancheAppArchiveEntries,
} from "../../app/studio/settings/_components/codevalancheAppArchiveModel.ts"

const ref = { workspaceId: "ws", conversationId: "one" }
const workspace = { id: "ws", name: "Fixture", rootDir: "/synthetic/ws", removedFromRegistry: false }
const now = "2026-01-01T00:00:00.000Z"
const conversation = { id: "one", workspaceId: "ws", title: "Test", archived: true, updatedAt: now }
const entry = { workspace, conversation, diagnostic: "retained" }
const page = (entries: unknown[]) => ({ ok: true, entries, failedWorkspaceIds: [], nextCursor: null })
const reply = (value: unknown, status = 200): typeof fetch => async () => Response.json(value, { status })
const ack = (row: unknown) => reply({ ok: true, conversation: row })
const restored = { ...conversation, archived: false }

test("catalog keeps valid rows and diagnostics when a neighbour is unreadable", async () => {
  const snapshot = await loadCodevalancheAppArchive([], reply(page([
    null,
    { workspace, conversation: { ...conversation, id: "two", updatedAt: 1 } },
    { workspace, conversation: { ...conversation, id: "three", workspaceId: "other" } },
    { workspace, conversation: restored },
    entry, entry,
  ])))
  assert.deepEqual(snapshot, { entries: [entry], failedWorkspaceIds: ["ws"] })
})

test("catalog refuses unreadable pages, wrong HTTP status and a repeating cursor", async () => {
  await assert.rejects(loadCodevalancheAppArchive([], reply(page([null]))))
  await assert.rejects(loadCodevalancheAppArchive([], reply(page([entry]), 409)))
  await assert.rejects(loadCodevalancheAppArchive([], reply({ ...page([]), nextCursor: "loop" })))
})

test("a wire excerpt cannot replace the excerpt read on demand", async () => {
  const snapshot = await loadCodevalancheAppArchive([], reply(page([{ ...entry, excerpt: "unexpected" }])))
  assert.deepEqual(snapshot.entries, [entry])
})

test("restore requires the right archived state and conversation and workspace identifiers", async () => {
  const snapshot = await loadCodevalancheAppArchive([], reply(page([entry])))
  for (const row of [{ id: "one" }, { ...restored, id: "two" }, { ...restored, workspaceId: "other" }, conversation]) {
    await assert.rejects(unarchiveCodevalancheAppArchiveEntry(snapshot.entries[0]!, ack(row)))
    const result = await unarchiveCodevalancheAppArchiveEntries([ref], ack(row))
    assert.equal(result.restored.length, 0)
    assert.equal(result.failed.length, 1)
  }
  assert.deepEqual(await unarchiveCodevalancheAppArchiveEntry(snapshot.entries[0]!, ack(restored)), restored)
})

test("batch restore preserves old acknowledgements and server refusal text", async () => {
  const result = await unarchiveCodevalancheAppArchiveEntries([ref], ack({ id: "one", archived: false }))
  assert.deepEqual(result, { restored: [ref], failed: [] })
  const failed = await unarchiveCodevalancheAppArchiveEntries([ref], reply({ ok: false, error: "changed" }, 409))
  assert.deepEqual(failed.failed, [{ ...ref, error: "changed" }])
})

test("sweep does not count another conversation as archived", async () => {
  const plan = { ...ref, workspaceName: workspace.name, workspaceRootDir: workspace.rootDir,
    title: conversation.title, projectless: false, lastActivityAt: now, inactiveDays: 12, expectedUpdatedAt: now }
  assert.equal((await applyCodevalancheArchiveSweep([plan], ack({ ...conversation, id: "other" })))[0]?.ok, false)
  assert.equal((await applyCodevalancheArchiveSweep([plan], ack(conversation)))[0]?.ok, true)
})

test("delete counts each requested reference once and never confirms a disputed row", async () => {
  assert.equal(typeof window, "undefined")
  const other = { ...ref, conversationId: "two" }
  const response = { ok: true, deleted: [null, ref, ref, other, { ...ref, workspaceId: "elsewhere" }],
    failed: [{ ...other, reason: "running" }] }
  assert.deepEqual(await deleteCodevalancheAppArchiveEntries("ws", [ref, other], reply(response)),
    { deleted: [ref], failed: [{ ...other, reason: "running" }] })
  assert.deepEqual(await deleteCodevalancheAppArchiveEntries("ws", [ref], reply({ ok: true, deleted: [ref], failed: [ref] })),
    { deleted: [], failed: [ref] })
})

test("excerpt keeps a valid second message after an unreadable first message", async () => {
  const message = { id: "message:1", kind: "user", origin: { taskId: "one" }, body: "🚀".repeat(180) }
  const read = (entries: unknown[]) => readCodevalancheArchiveExcerpt(ref, reply({ ok: true, slice: {
    selectedConversationId: "one", selectedConversationArchived: true, conversationReport: { workspaceId: "ws", entries },
  } }))
  assert.equal(await read([{ ...message, id: 1 }, message]), "🚀".repeat(160))
  assert.equal(await read([{ ...message, origin: { taskId: "other" } }]), null)
  assert.equal(await read([message, message, message]), null)
})

test("excerpt does not split a character after whitespace normalization", async () => {
  const message = { id: "message:1", kind: "agent", origin: { taskId: "one" }, body: " ".repeat(1022) + "a🚀" }
  const result = await readCodevalancheArchiveExcerpt(ref, reply({ ok: true, slice: {
    selectedConversationId: "one", selectedConversationArchived: true,
    conversationReport: { workspaceId: "ws", entries: [message] },
  } }))
  assert.equal(result, "a")
})
