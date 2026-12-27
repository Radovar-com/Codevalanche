import assert from "node:assert/strict"
import test from "node:test"
import {
  changeAgentTurnJournal, readAgentTurnJournal, readTurnProof, readUndoChoices, recheckTurn,
} from "../../app/studio/_components/agentTurnJournalClient.ts"

const turn = { id: "snapshot", status: "complete", createdAtMs: 1, updatedAtMs: 2,
  changes: [{ path: "path", kind: "modified" }] }
const read = (body, status = 200, view) =>
  readAgentTurnJournal("w", "run", async () => Response.json(body, { status }), undefined, view)

test("journal reads distinguish a missing snapshot from mixed success and an unrelated run", async () => {
  assert.deepEqual(await read({ ok: true, turn }), turn)
  assert.equal(await read({ ok: true, turn: null }), null)
  for (const extra of [{ error: "busy" }, { conflicts: ["path"] }, { agentWorking: true }, { agentWorking: "false" },
    { runId: "other" }, { workspaceId: "other" }, { needsRestore: "false" }]) {
    await assert.rejects(read({ ok: true, turn, ...extra }), /studio\.turnJournal\.unavailable/)
  }
  await assert.rejects(read({ ok: true, turn }, 202))
  await assert.rejects(read({ ok: true, turn: { ...turn, needsRestore: "true" } }))
})

test("journal summaries validate counters and do not accept injected summary fields in a full turn", async () => {
  const valid = { created: 0, modified: 1, deleted: 0, renamed: 0 }
  const embedded = { ...turn, counts: { ...valid, modified: 200 }, total: 200 }
  const actual = await read({ ok: true, turn: embedded }, 200, "summary")
  assert.equal(actual.total, 1)
  assert.deepEqual(actual.counts, valid)
  for (const extra of [{ canSelect: "yes" }, { tests: 1 }, { partial: "false" }]) {
    await assert.rejects(read({ ok: true, summary: { status: "complete", counts: valid, ...extra } }, 200, "summary"))
  }
})

test("a contradictory or partial journal write cannot attest to an undo", async () => {
  for (const [status, extra] of [[202, {}], [206, {}], [200, { error: "refused" }],
    [200, { conflicts: "path" }], [200, { conflicts: ["path", 7] }], [200, { workspaceId: "other" }]]) {
    const result = await changeAgentTurnJournal("w", "run", "undo",
      async () => Response.json({ ok: true, turn: { ...turn, status: "undone" }, ...extra }, { status }))
    assert.equal(result.ok, false)
  }
})

test("a finished undo names the files the person saved meanwhile, and a stopped turn keeps its own list", async () => {
  const undone = { ...turn, status: "undone", kept: ["path"] }
  const send = conflicts => changeAgentTurnJournal("w", "run", "undo",
    async () => Response.json({ ok: true, turn: undone, conflicts }))
  assert.deepEqual(await send(["path"]), { ok: true, turn: undone, conflicts: ["path"] })
  assert.deepEqual(await send(undefined), { ok: true, turn: undone })
  await assert.rejects(read({ ok: true, turn: { ...undone, kept: [7] } }))
})

test("proof, selection and recheck refuse a mismatched success and preserve their own payloads", async t => {
  const signal = new AbortController().signal
  const proof = { current: true, modifiedMs: 2, createdAtMs: 1, updatedAtMs: 2, removed: [], disabled: [] }
  const selection = { changes: turn.changes, selectable: [0], revision: "a".repeat(64) }
  const recheck = { fixed: true, name: "suite" }
  let body
  t.mock.method(globalThis, "fetch", async () => Response.json(body))
  const valid = { ok: true, runId: "run", workspaceId: "w" }
  for (const extra of [{ error: "refused" }, { workspaceId: "other" }, { runId: "other" }]) {
    body = { ...valid, proof, ...extra }
    assert.equal(await readTurnProof("w", "c", "run", signal), null)
    body = { ...valid, recheck, ...extra }
    assert.equal(await recheckTurn("w", "run", signal), null)
    body = { ...valid, selection, ...extra }
    await assert.rejects(readUndoChoices("w", "run", signal))
  }
  body = { ...valid, proof }
  assert.deepEqual(await readTurnProof("w", "c", "run", signal), proof)
  body = { ...valid, selection }
  assert.deepEqual(await readUndoChoices("w", "run", signal), selection)
  body = { ...valid, recheck }
  assert.deepEqual(await recheckTurn("w", "run", signal), recheck)
})

test("the native turn record, status, route envelopes and proof cutoff guard the generated projection", async () => {
  const { readFileSync } = await import("node:fs")
  const { renderTurnJournal, turnJournalOutput } = await import("../../scripts/contracts/generate-project-reads.mjs")
  const readFile = path => readFileSync(path, "utf8").replaceAll("\r", "")
  const current = renderTurnJournal(readFile)
  assert.equal(current, readFile(turnJournalOutput))
  for (const [before, after] of [
    ["    Undone,", "    Unseen,"], ["pub status: TurnStatus", "pub state: TurnStatus"],
    ["pub created_at_ms: i64", "pub created_at_ms: u8"], ["pub undone_selection:", "pub hidden:"],
    ['"selection":choices', '"results":choices'], ['"proof":proof', '"meta":proof'],
    ['"recheck":recheck', '"done":recheck'], ['"summary": summary', '"brief": summary'],
    ['"turn": turn, "needsRestore"', '"row": turn, "needsRestore"'], ["json(200, result)", "json(202, result)"],
    ["details.len() >= 128", "details.len() > 128"],
  ]) {
    assert.throws(() => renderTurnJournal(path => readFile(path).replaceAll(before, after)), /Project read contract/u, before)
  }
  assert.notEqual(renderTurnJournal(path => readFile(path).replace("details.len() >= 128", "details.len() >= 126")), current)
})

test("conflicts and agent activity belong to one failed journal write on this run", async () => {
  const change = (body, status = 409) =>
    changeAgentTurnJournal("w", "run", "undo", async () => Response.json(body, { status }))
  const empty = { ok: false, conflicts: [] }
  for (const extra of [{ ok: true }, { workspaceId: "other" }, { runId: "other" }, { agentWorking: true }]) {
    assert.deepEqual(await change({ conflicts: ["path"], ...extra }), empty)
  }
  assert.deepEqual(await change({ ok: false, conflicts: ["path", "../bad"] }), { ...empty, conflicts: ["path"] })
  assert.deepEqual(await change({ agentWorking: true }), { ...empty, agentWorking: true })
  for (const status of ["active", "unavailable"]) {
    assert.deepEqual(await change({ ok: true, turn: { ...turn, status } }, 200), empty)
  }
  for (const undoneSelection of [["unknown"], ["path", "path"]]) {
    await assert.rejects(read({ ok: true, turn: { ...turn, status: "undone", undoneSelection } }))
  }
  const partial = { ...turn, status: "undone", undoneSelection: ["path"] }
  assert.deepEqual(await read({ ok: true, turn: partial }), partial)
})
