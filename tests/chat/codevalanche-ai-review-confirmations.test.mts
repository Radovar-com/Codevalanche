import assert from "node:assert/strict"
import test from "node:test"
import {
  persistCodevalancheStudioAiReviewComment as create,
  persistCodevalancheStudioAiReviewCommentEdit as edit,
  persistCodevalancheStudioAiReviewCommentDelete as remove,
  persistCodevalancheStudioAiReviewDecision as decide,
} from "../../app/studio/_components/containers/agentChatAiReviewDecisions.ts"
import { CodevalancheStudioServerRefusalError } from "../../app/studio/_components/codevalancheStudioFailureMessage.ts"

const workspaceId = "ws"
const target = { workspaceId, runId: "run", path: " src\\orders.ts " }
const hunk = { hunkId: "hunk_" + "1".repeat(32), diffSha256: "a".repeat(64) }
const row = { ...target, path: "src/orders.ts", id: "event", createdAt: "2026-12-01T00:00:00Z", revision: 1, deleted: false }
const thread = { ...row, ...hunk, kind: "comment", scope: "hunk", commentId: row.id, comment: "Saved" }
const revision = { workspaceId, commentId: row.id, expectedRevision: 1 }
const edited = { ...thread, id: "event2", revision: 2, comment: "Edited" }
const deleted = { ...edited, deleted: true, comment: null }
const decision = { ...row, kind: "decision", decision: "accepted", scope: "file" }
type Send = (fetchImpl: () => Promise<Response>) => Promise<unknown>
type Row = Record<string, unknown>

async function verify(send: Send, status: number, entry: Row, expected: unknown, bad: Row[]) {
  const valid = { ok: true, decision: entry }
  let calls = 0
  assert.deepEqual(await send(async () => { calls++; return Response.json(valid, { status }) }), expected)
  assert.equal(calls, 1)
  await assert.rejects(send(async () => Response.json({ ok: false, error: "conflict" }, { status: 409 })), CodevalancheStudioServerRefusalError)
  await assert.rejects(send(async () => Response.json(valid, { status: status === 201 ? 200 : 201 })))
  for (const payload of [
    { ok: true }, { ...valid, error: "conflict" }, { ...valid, errorCode: "invalid" },
    { ...valid, workspaceId: "other" }, { ...valid, decisions: [] },
    ...[{ workspaceId: "other" }, { revision: 0 }, { id: "" }, { createdAt: "" }, ...bad]
      .map(change => ({ ok: true, decision: { ...entry, ...change } })),
  ]) {
    await assert.rejects(send(async () => Response.json(payload, { status })))
  }
}

test("review creation confirms the submitted hunk and preserves the returned text", async () => {
  await verify(fetchImpl => create({ ...target, ...hunk, comment: " Saved ", fetchImpl }), 201, thread,
    { id: row.id, revision: 1, comment: "Saved", createdAt: row.createdAt },
    [{ runId: "other" }, { path: "other" }, { hunkId: "hunk_" + "2".repeat(32) }, { diffSha256: "b".repeat(64) },
      { commentId: "other" }, { comment: " " }, { deleted: true }, { revision: 2 }, { kind: "decision" }])
})

test("review edit confirms the next revision of the same active thread", async () => {
  await verify(fetchImpl => edit({ ...revision, comment: "Edited", fetchImpl }), 200, edited,
    { id: row.id, revision: 2, comment: "Edited", createdAt: row.createdAt },
    [{ commentId: "other" }, { revision: 3 }, { deleted: true }, { id: row.id }, { kind: "decision" }])
})

test("review deletion cannot be acknowledged by an edit", async () => {
  await verify(fetchImpl => remove({ ...revision, fetchImpl }), 200, deleted, undefined,
    [edited, { commentId: "other" }, { revision: 3 }, { comment: "not deleted" }, { kind: "decision" }])
})

test("review decision matches the requested scope, target and choice", async () => {
  await verify(fetchImpl => decide({ ...target, decision: "accepted", fetchImpl }), 201, decision, undefined,
    [{ decision: "rejected" }, { runId: "other" }, { path: "other" }, { kind: "comment" },
      { scope: "operation" }, { operationId: "other" }, { diffSha256: hunk.diffSha256 }, { deleted: true }])
  for (const fields of [{ scope: "operation" as const, operationId: "op" }, { scope: "hunk" as const, ...hunk }]) {
    const reply = { ok: true, decision: { ...decision, ...fields } }
    await decide({ ...target, ...fields, decision: "accepted", fetchImpl: async () => Response.json(reply, { status: 201 }) })
  }
})
