import assert from "node:assert/strict"
import test from "node:test"
import {
  buildAiReviewDecisionKey,
  buildAiReviewHunkDecisionKey,
  loadCodevalancheStudioAiReviewLedger,
} from "../../app/studio/_components/containers/agentChatAiReviewDecisions.ts"
import { readSessionSaveReply } from "../../app/studio/_components/containers/studioSessionSaveReply.ts"
import { buildCodevalancheSessionSnapshot } from "../../lib/codevalanche/recovery/sessionSnapshotContract.ts"

const sent = buildCodevalancheSessionSnapshot({
  writerId: "w", revision: 3, savedAt: "2026-01-02T03:04:05.000Z",
  project: null, conversationId: null, draft: null, run: null,
})
const saved = { ok: true, state: "saved", revision: sent.revision, savedAt: sent.savedAt }
const reply = (body: unknown, status = 200) =>
  readSessionSaveReply({ ok: status >= 200 && status < 300, status }, body, sent)

test("only an HTTP 200 receipt for the sent revision and time confirms saving", () => {
  assert.deepEqual(reply(saved), { state: "saved", revision: sent.revision, savedAt: sent.savedAt })
  for (const body of [null, [], {}, { ...saved, ok: 1 }, { ...saved, revision: 4 },
    { ...saved, savedAt: "2026-01-01T00:00:00.000Z" }, { ...saved, error: "refused" },
    { ok: true, state: "saved" }, { ok: true, state: "future" }]) {
    assert.equal(reply(body).state, "failed")
  }
  for (const status of [202, 503]) assert.equal(reply(saved, status).state, "failed")
  assert.deepEqual(reply({ ok: false, error: "refused" }, 400), { state: "failed", reason: "refused" })
})

test("stale and conflicting receipts carry a valid snapshot with the right owner", () => {
  const stale = { ok: true, state: "stale", stored: sent }
  const other = { ...sent, writerId: "other", revision: 1 }
  const conflict = { ok: true, state: "conflict", stored: other }
  assert.equal(reply(stale).state, "stale")
  assert.equal(reply({ ...stale, stored: { ...sent, revision: 4 } }).state, "stale")
  assert.deepEqual(reply(conflict), { state: "conflict", stored: other })
  assert.deepEqual(reply({ ...conflict, earlierRun: false }), { state: "conflict", stored: other, earlierRun: false })
  for (const body of [{ ...conflict, stored: null }, { ...stale, stored: [] }, { ...conflict, stored: sent },
    { ...conflict, earlierRun: "yes" }, { ...stale, stored: { ...sent, revision: 2 } },
    { ...stale, stored: { ...sent, writerId: "other" } }, { ...conflict, stored: { ...other, revision: 1.5 } },
    { ...conflict, stored: { ...other, savedAt: "bad" } }]) assert.equal(reply(body).state, "failed")
})

const workspaceId = "ws"
const runId = "r"
const path = "src/a.ts"
const hunkId = "hunk_" + "1".repeat(32)
const diffSha256 = "a".repeat(64)
const decision = { runId, path, decision: "accepted" }
const comment = { id: "c", kind: "comment", scope: "hunk", runId, path, hunkId, diffSha256, comment: "note" }
const read = (body: unknown, status = 200) => loadCodevalancheStudioAiReviewLedger({
  workspaceId, fetchImpl: async () => Response.json(body, { status }),
})

test("mixed ledger keeps valid decisions and comments and identifies invalid positions", async () => {
  const ledger = await read({ ok: true, decisions: [
    decision, null, { ...decision, kind: "future" }, { ...decision, path: "src/moved.ts", workspaceId: "former" },
    { ...decision, diffSha256: [diffSha256] }, { ...comment, revision: 1.5 },
    { ...comment, deleted: "true" }, comment,
  ] })
  assert.deepEqual(ledger, {
    // A project added again has a new id; its saved rows still carry the former one.
    decisions: { [buildAiReviewDecisionKey(runId, path)]: "accepted", [buildAiReviewDecisionKey(runId, "src/moved.ts")]: "accepted" },
    comments: { [buildAiReviewHunkDecisionKey(runId, path, diffSha256, hunkId)]:
      [{ id: "c", comment: "note", createdAt: "", revision: 1 }] },
    invalidRows: [1, 2, 4, 5, 6],
  })
})

test("legacy row and latest deletion survive reordering while invalid ledgers fail", async () => {
  const deleted = { ...comment, id: "event", commentId: "c", deleted: true, revision: 2, comment: null }
  assert.deepEqual(await read({ ok: true, decisions: [deleted, decision, comment] }), {
    decisions: { [buildAiReviewDecisionKey(runId, path)]: "accepted" }, comments: {},
  })
  assert.deepEqual(await read({ ok: true, decisions: [] }), { decisions: {}, comments: {} })
  for (const body of [[], null, { ok: 1, decisions: [] }, { ok: true, decisions: {} },
    { ok: true, decisions: [{ ...decision, kind: "future" }] }]) await assert.rejects(read(body))
  for (const status of [202, 206, 503]) await assert.rejects(read({ ok: true, decisions: [decision] }, status))
  for (const field of [{ error: "busy" }, { errorCode: "offline" }, { workspaceId: "other" }]) {
    await assert.rejects(read({ ok: true, decisions: [decision], ...field }))
  }
})
