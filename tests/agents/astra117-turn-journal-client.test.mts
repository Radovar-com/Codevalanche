import assert from "node:assert/strict"
import test from "node:test"
import { readAgentTurnJournal, changeAgentTurnJournal, readUndoChoices } from "../../app/studio/_components/agentTurnJournalClient.ts"

const turn = { id: "run_117", status: "complete", createdAtMs: 1, updatedAtMs: 2,
  changes: [{ path: "diacritice și spații.bin", kind: "modified" }] }

test("reads persisted binary paths and preserves the selected run identity", async () => {
  const calls: string[] = []
  const result = await readAgentTurnJournal("workspace /", "run +1", async (url) => {
    calls.push(String(url)); return Response.json({ ok: true, turn })
  })
  assert.deepEqual(result, turn)
  assert.deepEqual(calls, ["/api/codevalanche/workspaces/workspace%20%2F/agent-turns?runId=run%20%2B1"])
})

test("a missing snapshot stays missing and malformed persisted data is refused", async () => {
  assert.equal(await readAgentTurnJournal("w", "r", async () => Response.json({ ok: true, turn: null })), null)
  for (const invalid of [{ ...turn, status: "imagined" }, { ...turn, changes: [{ path: "/private/outside", kind: "created" }] }, { ...turn, changes: [{ path: "x", kind: "renamed", fromPath: "../outside" }] },
    { ...turn, status: ["complete"] }, { ...turn, changes: [{ path: "../outside", kind: "created" }] },
    ...[{ fromPath: undefined }, { kind: "modified" }, { fromPath: "C:outside" }, { kind: ["renamed"] }].map(wrong => ({ ...turn, changes: [{ path: "nou/file.txt", kind: "renamed", fromPath: "vechi/file.txt", ...wrong }] }))]) {
    await assert.rejects(() => readAgentTurnJournal("w", "r", async () => Response.json({ ok: true, turn: invalid })))
  }
})

test("undo reports conflicts without converting a refusal into success", async () => {
  let sent: unknown
  const result = await changeAgentTurnJournal("w", "run_117", "undo", async (_url, init) => {
    sent = JSON.parse(String(init?.body))
    return Response.json({ ok: false, error: "internal failure /private/raw", conflicts: ["fișier de om.txt"] }, { status: 409 })
  })
  assert.deepEqual(sent, { runId: "run_117", action: "undo" })
  assert.deepEqual(result, { ok: false, conflicts: ["fișier de om.txt"] })
})

test("redo only reports the persisted returned state and hides raw backend errors", async () => {
  assert.deepEqual(await changeAgentTurnJournal("w", "r", "redo", async () => Response.json({ ok: true, turn: { ...turn, status: "complete" } })), { ok: true, turn })
  assert.deepEqual(await changeAgentTurnJournal("w", "r", "undo", async () => Response.json({ ok: false, error: "raw sensitive value" }, { status: 500 })), { ok: false, conflicts: [] })
})

test("a turn that stopped before it finished carries the restore question; restore is a POST", async () => {
  const active = { ...turn, status: "active", changes: [] }
  assert.deepEqual(await readAgentTurnJournal("w", "stopped", async () => Response.json({ ok: true, turn: active, needsRestore: true })), { ...active, needsRestore: true })
  const bodies: unknown[] = []
  const result = await changeAgentTurnJournal("w", "stopped", "restore", async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return Response.json({ ok: true, turn: { ...active, status: "interrupted" } }) })
  assert.deepEqual(result, { ok: true, turn: { ...active, status: "interrupted" } })
  assert.deepEqual(bodies, [{ runId: "stopped", action: "restore" }])
})

test("Undo offers only the reviewed revision and paths from the journal", async t => {
  const revision = "a".repeat(64)
  const changes = [{ kind: "renamed", path: "nou/file.txt", fromPath: "vechi/file.txt" }, ...turn.changes]
  const plan = { revision, changes, selectable: [1, 0] }
  let selection: unknown = plan
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, selection }))
  const read = () => readUndoChoices("workspace", "run_117", new AbortController().signal)
  assert.deepEqual(await read(), plan)
  for (const invalid of [
    { ...plan, revision: "" }, { ...plan, selectable: [1, 1] }, { ...plan, selectable: [2] },
    { ...plan, changes: [{ ...changes[0], fromPath: "../outside" }, changes[1]] },
    { ...plan, changes: [changes[0], { ...changes[1], fromPath: "unrelated.txt" }] },
    { ...plan, changes: [changes[0], { ...changes[1], fromPath: 7 }] },
  ]) {
    selection = invalid
    await assert.rejects(read, /studio\.turnJournal\.unavailable/)
  }
})
