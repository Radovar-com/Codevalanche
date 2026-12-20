import { CODEVALANCHE_TEST_ISOLATED_ROOT } from "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { createJsonlCodevalancheAgentEventStore, resolveCodevalancheAgentDurableEventLogPaths } from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import { createCodevalancheAgentRunOwner } from "../../lib/agent/codevalancheAgentRunOwner.ts"

test("owner internal reads do not clone the accumulated durable stream, while public reads remain isolated", t => {
  const rootDir = fs.mkdtempSync(path.join(CODEVALANCHE_TEST_ISOLATED_ROOT, "creator-stream-read-"))
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }))
  const store = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: new Date().toISOString() })
  const originalList = store.list.bind(store)
  let fullReads = 0
  store.list = (...args) => { fullReads++; return originalList(...args) }
  let id = 0
  const owner = createCodevalancheAgentRunOwner({ store, providers: {}, now: () => new Date().toISOString(), newId: prefix => `${prefix}_${++id}` })
  owner.startRun({ actor: { id: "test", kind: "local_user" }, workspace: { id: "test", rootRef: "local:test" }, permissionSnapshot: [] })
  owner.requestTool({ toolCallId: "tool", capabilityId: "fs.write_file", providerId: "test", toolInput: {}, cancelPolicy: "reversible" })
  for (let n = 0; n < 128; n++) owner.recordEvidence({ toolCallId: "tool", capabilityId: "fs.write_file", providerId: "test", kind: "stream_json", content: `${n}:${"x".repeat(8192)}` })
  assert.equal(fullReads, 0, "internal append/replay must not deep-clone prior output")
  const first = owner.events()
  const immutable = store.listImmutable!(first[0].runId)
  assert.throws(() => { (immutable[0].payload as { actor: { id: string } }).actor.id = "changed" }, TypeError)
  immutable.pop()
  assert.equal(store.listImmutable!(first[0].runId).length, first.length)
  ;(first[0].payload as { actor: { id: string } }).actor.id = "changed"
  assert.equal((owner.events()[0].payload as { actor: { id: string } }).actor.id, "test")
  assert.deepEqual(owner.events().filter(event => event.kind === "evidence.added").map(event => (event.payload as { content: string }).content), Array.from({ length: 128 }, (_, n) => `${n}:${"x".repeat(8192)}`))
  const paths = resolveCodevalancheAgentDurableEventLogPaths(rootDir)
  fs.appendFileSync(paths.eventsPath, "{}\n")
  assert.throws(() => owner.replay(), /event_log|audit|head|unsigned/)
})
