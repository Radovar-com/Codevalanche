import assert from "node:assert/strict"
import test from "node:test"
import { agentTurnJournalId, readAgentTurnJournalResult, AgentTurnJournalError } from "../../lib/desktop/agentTurnJournal.ts"

test("turn bridge preserves ordinary run identity and hashes unsafe names", () => {
  assert.equal(agentTurnJournalId("run-123"), "run-123")
  const id = agentTurnJournalId("../outside")
  assert.match(id, /^[a-f0-9]{64}$/u)
  assert.equal(id, agentTurnJournalId("../outside"))
})
test("turn bridge rejects malformed or mismatched native receipts", () => {
  const turn = { id:"run-123",status:"complete",createdAtMs:1,updatedAtMs:2,changes:[{path:"diacritice ț.bin",kind:"created"}] }
  assert.deepEqual(readAgentTurnJournalResult({result:"agentTurn",action:"finish",payload:turn},"finish","run-123"), {turn})
  for (const payload of [{...turn,id:"another"},{...turn,status:"imaginary"},{...turn,status:["complete"]},{...turn,changes:[{path:"../outside",kind:"created"}]}]) {
    assert.throws(() => readAgentTurnJournalResult({result:"agentTurn",action:"finish",payload},"finish","run-123"), AgentTurnJournalError)
  }
  assert.throws(() => readAgentTurnJournalResult({result:"agentTurn",action:"undo",payload:turn},"finish","run-123"), AgentTurnJournalError)
})

test("native maintenance reports and owner identities must be complete", () => {
  assert.throws(()=>readAgentTurnJournalResult({result:"agentTurn",action:"recover",payload:{}},"recover"),AgentTurnJournalError)
  assert.throws(()=>readAgentTurnJournalResult({result:"agentTurn",action:"sweep",payload:{retainedBytes:-1}},"sweep"),AgentTurnJournalError)
  assert.throws(()=>readAgentTurnJournalResult({result:"agentTurn",action:"list",payload:[{id:"turn",status:"active",createdAtMs:1,updatedAtMs:1,ownerPid:"7",changes:[]}]},"list"),AgentTurnJournalError)
})

test("writer references are parsed as scoped custody evidence, not ignored extra fields", () => {
  const ref={turnId:'a'.repeat(64),binding:{generation:'00000000-0000-4000-8000-000000000001',operationId:'operation',runId:'run',requestSha256:'b'.repeat(64)},ticket:'00000000-0000-4000-8000-000000000002',kind:'guardian'}
  assert.deepEqual(readAgentTurnJournalResult({result:'agentTurn',action:'prepareCustody',payload:ref},'prepareCustody','run'),{custody:ref})
  const turn={id:'run',status:'active',createdAtMs:1,updatedAtMs:1,custodyRefs:[ref],changes:[]}
  for(const changed of [{...ref,turnId:'../outside'},{...ref,ticket:'caller-created-marker'},{...ref,kind:'caller-defined-process'},{...ref,binding:{...ref.binding,requestSha256:'not-a-hash'}}]) {
    assert.throws(()=>readAgentTurnJournalResult({result:'agentTurn',action:'list',payload:[{...turn,custodyRefs:[changed]}]},'list'),AgentTurnJournalError)
  }
})

test("the desktop journal requires a source path exactly for renames", () => {
  const turn = { id: "run-123", status: "complete", createdAtMs: 1, updatedAtMs: 2 }
  const read = (change: unknown) => readAgentTurnJournalResult({
    result: "agentTurn", action: "finish", payload: { ...turn, changes: [change] },
  }, "finish", turn.id)
  const renamed = { kind: "renamed", path: "nou/file.txt", fromPath: "vechi/file.txt" }
  assert.deepEqual(read(renamed).turn?.changes, [renamed])
  for (const change of [
    { ...renamed, fromPath: undefined }, { ...renamed, kind: "modified" },
    { ...renamed, fromPath: "C:outside" }, { ...renamed, kind: ["renamed"] },
  ]) assert.throws(() => read(change), AgentTurnJournalError)
})
