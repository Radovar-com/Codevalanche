import assert from "node:assert/strict"
import test from "node:test"
import { readArchiveHandoff } from "../../lib/generated/contracts/workspace-routes/studio-archive.ts"
import { readConversationHistoryResponse, readConversationExportEntries } from "../../lib/generated/contracts/workspace-routes/conversation-report.ts"
import { readTransferFile } from "../../lib/generated/contracts/workspace-routes/transfer-replies.ts"

const entry = { kind: "user", body: "before\ud800after", status: "neutral", changedPaths: ["one"] }

test("handoff preserves the full selection, including old sources without a context", () => {
  const entries = [entry, { ...entry, kind: "future" }]
  const read = (source: unknown) => readArchiveHandoff(true, { ok: true, source })
  assert.deepEqual(read({ entries }), { ok: true, source: { entries, executionContext: null } })
  const legacy = { kind: "user", body: "old", changedPaths: [] }
  assert.deepEqual(read({ entries: [legacy] }), { ok: true, source: { entries: [{ ...legacy, status: "" }], executionContext: null } })
  for (const environment of [null, { kind: "existing-worktree", path: "p" },
    { kind: "new-worktree", branch: "b", startPoint: "s" }]) {
    const source = { entries, executionContext: { additionalFolderPaths: ["p"], environment } }
    assert.deepEqual(read(source), { ok: true, source })
  }
  for (const bad of [null, { ...entry, body: 17 }, { ...entry, changedPaths: [false] }, { ...entry, status: null }]) {
    assert.equal(read({ entries: [entry, bad] }).ok, false)
  }
  for (const executionContext of [{}, { additionalFolderPaths: [false] },
    { additionalFolderPaths: [], environment: { kind: "existing-worktree" } }]) {
    assert.equal(read({ entries, executionContext }).ok, false)
  }
  assert.equal(readArchiveHandoff(false, { ok: true, source: { entries } }).ok, false)
  for (const error of ["studio.handoff.changed", "studio.handoff.historyFailed", "studio.handoff.stopUnconfirmed"]) {
    assert.deepEqual(readArchiveHandoff(false, { ok: false, error }), { ok: false, error })
  }
})

test("legacy report history keeps sound rows while a whole export refuses missing turns", () => {
  const target = { workspaceId: "w", conversationId: "c" }
  const row = { ...entry, id: "m", createdAt: "now" }
  const report = { entries: [null, row] }
  const raw = { ok: true, report }
  assert.equal(readConversationExportEntries(true, raw, target), null)
  const result = readConversationHistoryResponse(true, raw, target, "side")
  assert.ok(result.ok)
  assert.equal(result.damaged, true)
  assert.deepEqual(result.report.entries, [row])
  assert.deepEqual(result.agentLoopHistory, [])
  assert.equal(readConversationHistoryResponse(true, raw, target, "worker").ok, false)
  for (const code of ["conversation_permanently_deleted", "workspace_not_found"]) {
    assert.equal(readConversationExportEntries(true, { ok: true, code, report: { entries: [row] } }, target), null)
  }
})

test("file reader returns the original bytes and never offers a JSON refusal as an archive", async () => {
  const row = { role: "user", body: entry.body }
  const transcript = { title: "title", messages: [row] }
  const raw = { format: "codevalanche.conversation.v1", transcript, sha256: "test" }
  const old = new Blob([JSON.stringify(raw, null, 2)])
  assert.equal(await readTransferFile(old), old)
  for (const data of [{}, { ok: false, error: "failed" }, { ...raw, errorCode: "unexpected" },
    { ...raw, transcript: { ...transcript, messages: [row, null] } }, { ...raw, sha256: 17 }]) {
    await assert.rejects(readTransferFile(new Blob([JSON.stringify(data)])), /conversation_transfer_failed/)
  }
  await assert.rejects(readTransferFile(new Blob(["{"])), /conversation_transfer_failed/)
})
