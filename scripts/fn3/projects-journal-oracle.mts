// L6a step 0/1: the project domain of the agent journal and the Projects
// control journal, for codevalanche-projects-lead (canonical, control,
// journal) and the agent runtime's kernel validation (project branch).
//
// Runs Node's real code:
//   - `canonicalCodevalancheProjectsControlJson`, `codevalancheProjectsControlRequestHash`,
//     `projectsId`, `codevalancheProjectsControlStreamId` (codevalancheProjectsControlValidation.ts);
//   - the whole-log `validateCodevalancheAgentEventLog` over project streams and
//     their mutations (codevalancheAgentEventLogValidation.ts, project branch);
//   - `createCodevalancheProjectsControlJournal(...).append/read` over Node's
//     in-memory event store (codevalancheAgentRunOwnerInMemoryStore.ts).
// Writes tests/fixtures/fn3-agent-runtime/projects-journal-node.json.
import fs from "node:fs"
import { validateCodevalancheAgentEventLog } from "../../lib/agent/codevalancheAgentEventLogValidation.ts"
import { createInMemoryCodevalancheAgentEventStore } from "../../lib/agent/codevalancheAgentRunOwnerInMemoryStore.ts"
import {
  canonicalCodevalancheProjectsControlJson, codevalancheProjectsControlRequestHash, codevalancheProjectsControlStreamId, projectsId,
} from "../../lib/projects/codevalancheProjectsControlValidation.ts"
import { createCodevalancheProjectsControlJournal } from "../../lib/projects/codevalancheProjectsControlJournal.ts"

const attempt = <T,>(f: () => T) => { try { return { ok: true, value: f() } } catch (e) { return { ok: false, error: (e as Error).message } } }
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v))

// ---- canonical JSON, hashes, ids
const values: unknown[] = [
  null, true, false, 0, -0, 1, -1.5, 0.1, 1e21, 1.5e-7, 123456789012345680000, 9007199254740993, "", "a\"b\\c", "\u0000\u001f\u007f  ", "é😀",
  [], [1, "x", null, [2, {}]], {}, { b: 1, a: 2, A: 3, "10": 4, "9": 5, "é": 6, "￿": 7, "😀": 8, "": 9 },
  { kind: "projects.transition", change: { threads: { t2: { status: "working", runIds: ["r2", "r1"] }, t1: { status: "pending" } } } },
  { nested: { z: [{ y: 1, x: 2 }], a: { c: { e: 1, d: 2 } } } },
]
const canonical = values.map((value) => ({ value, canonical: canonicalCodevalancheProjectsControlJson(value), hash: codevalancheProjectsControlRequestHash(value) }))
const ids = [
  { domain: "operation", parts: ["a", 1, null] }, { domain: "thread", parts: [] }, { domain: "x", parts: [{ b: 1, a: [2] }, "é"] },
].map((c) => ({ ...c, id: projectsId(c.domain, ...c.parts) }))
const scopes: unknown[] = [
  { tenantId: "t1", principalId: "p1", projectId: "ws1" }, { projectId: "ws1", principalId: "p1", tenantId: "t1" },
  { tenantId: "t\"é😀", principalId: "p\n", projectId: "w " }, { tenantId: "", principalId: "p", projectId: "w" },
  { tenantId: "  ", principalId: "p", projectId: "w" }, { tenantId: "t", principalId: "p" }, { tenantId: 1, principalId: "p", projectId: "w" },
  null, [], "t", { tenantId: " ﻿", principalId: "p", projectId: "w" },
]
const streamIds = scopes.map((scope) => ({ scope, ...attempt(() => codevalancheProjectsControlStreamId(scope as never)) }))

// ---- whole-log validation over project streams
const scope = { tenantId: "t1", principalId: "p1", projectId: "ws1" }
const stream = codevalancheProjectsControlStreamId(scope)
const hashOf = (data: unknown, controllerTerm: number) => codevalancheProjectsControlRequestHash({ data, controllerTerm })
function record(n: number, extra: Record<string, unknown> = {}) {
  const data = { kind: "projects.transition", change: { project: { mode: "coordinator", lifecycle: "active", n } } }
  return { scope, expectedRevision: n - 1, revision: n, expectedControllerTerm: n === 1 ? 0 : 1, controllerTerm: 1,
    operationId: `op${n}`, requestHash: hashOf(data, 1), data, ...extra }
}
function ev(n: number, payload: unknown, extra: Record<string, unknown> = {}) {
  return { v: 1, runId: stream, seq: n, ts: "2026-11-01T00:00:00.000Z", kind: n === 1 ? "project.created" : "project.transition", payloadV: 1, payload, ...extra }
}
const base = () => [ev(1, record(1)), ev(2, record(2)), ev(3, record(3))]
const grant = { ownerId: "o2", previousOwnerId: "o1", acquiredAt: "2026-11-01T00:00:00.000Z", heartbeatAt: "2026-11-01T00:00:00.000Z",
  expiresAt: "2026-11-01T00:00:30.000Z", previousHeartbeatAt: "2026-10-31T00:00:00.000Z", previousExpiresAt: "2026-10-31T00:00:30.000Z", reason: "takeover" }
type Mut = (events: any[]) => any[]
const set = (i: number, f: (e: any) => void): Mut => (events) => { f(events[i]); return events }
const setP = (i: number, f: (p: any) => void): Mut => set(i, (e) => f(e.payload))
const mutations: Record<string, Mut> = {
  valid: (e) => e,
  single: (e) => e.slice(0, 1),
  payload_v2: set(1, (e) => { e.payloadV = 2 }),
  payload_v_missing: set(1, (e) => { delete e.payloadV }),
  payload_v_string: set(1, (e) => { e.payloadV = "1" }),
  ts_missing: set(1, (e) => { delete e.ts }),
  ts_empty: set(2, (e) => { e.ts = "" }),
  ts_zero: set(2, (e) => { e.ts = 0 }),
  first_transition: set(0, (e) => { e.kind = "project.transition" }),
  duplicate_created: set(1, (e) => { e.kind = "project.created" }),
  payload_null: set(1, (e) => { e.payload = null }),
  payload_array: set(1, (e) => { e.payload = [1] }),
  payload_string: set(1, (e) => { e.payload = "x" }),
  scope_other: setP(1, (p) => { p.scope = { ...scope, projectId: "ws2" } }),
  scope_missing: setP(1, (p) => { delete p.scope }),
  scope_blank: setP(1, (p) => { p.scope = { ...scope, tenantId: " " } }),
  revision_negative: setP(1, (p) => { p.revision = -1 }),
  revision_fraction: setP(1, (p) => { p.revision = 2.5 }),
  revision_string: setP(1, (p) => { p.revision = "2" }),
  revision_unsafe: setP(1, (p) => { p.revision = 9007199254740992 }),
  revision_float_integer: setP(1, (p) => { p.revision = 2.0 }),
  expected_revision_wrong: setP(1, (p) => { p.expectedRevision = 5 }),
  expected_revision_null: setP(0, (p) => { p.expectedRevision = null }),
  expected_revision_string: setP(0, (p) => { p.expectedRevision = "0"; p.revision = "01" }),
  expected_revision_bool: setP(0, (p) => { p.expectedRevision = true; p.revision = 2 }),
  expected_revision_array: setP(0, (p) => { p.expectedRevision = [0]; p.revision = "01" }),
  expected_revision_object: setP(0, (p) => { p.expectedRevision = {}; p.revision = "[object Object]1" }),
  expected_revision_missing: setP(0, (p) => { delete p.expectedRevision }),
  term_jump: setP(1, (p) => { p.controllerTerm = 3 }),
  term_next: (e) => { e[1].payload.controllerTerm = 2; e[2].payload.expectedControllerTerm = 2; e[2].payload.controllerTerm = 2; return e },
  term_back: (e) => { e[1].payload.controllerTerm = 2; e[2].payload.expectedControllerTerm = 2; e[2].payload.controllerTerm = 1; return e },
  term_first_zero: setP(0, (p) => { p.controllerTerm = 0 }),
  term_first_two: setP(0, (p) => { p.controllerTerm = 2 }),
  expected_term_wrong: setP(1, (p) => { p.expectedControllerTerm = 0 }),
  operation_empty: setP(1, (p) => { p.operationId = "" }),
  operation_blank: setP(1, (p) => { p.operationId = " \t" }),
  operation_missing: setP(1, (p) => { delete p.operationId }),
  operation_number: setP(1, (p) => { p.operationId = 7 }),
  operation_duplicate: setP(2, (p) => { p.operationId = "op1" }),
  hash_upper: setP(1, (p) => { p.requestHash = p.requestHash.toUpperCase() }),
  hash_short: setP(1, (p) => { p.requestHash = "abc" }),
  hash_missing: setP(1, (p) => { delete p.requestHash }),
  hash_newline: setP(1, (p) => { p.requestHash = p.requestHash + "\n" }),
  data_array: setP(1, (p) => { p.data = [] }),
  data_null: setP(1, (p) => { p.data = null }),
  data_string: setP(1, (p) => { p.data = "x" }),
  data_missing: setP(1, (p) => { delete p.data }),
  data_unknown_kind: setP(1, (p) => { p.data = { kind: "something.else", n: 1 } }),
  grant_takeover: setP(1, (p) => { p.leaseGrant = grant }),
  grant_first_event: setP(0, (p) => { p.leaseGrant = grant }),
  grant_null: setP(1, (p) => { p.leaseGrant = null }),
  grant_renewed: setP(1, (p) => { p.leaseGrant = { ...grant, reason: "renewed" } }),
  grant_empty_object: setP(1, (p) => { p.leaseGrant = {} }),
  grant_no_previous_owner: setP(1, (p) => { p.leaseGrant = { ...grant, previousOwnerId: null } }),
  grant_blank_fields: setP(1, (p) => { p.leaseGrant = { ...grant, ownerId: " ", acquiredAt: "", heartbeatAt: 1, expiresAt: null, reason: 0 } }),
  grant_array: setP(1, (p) => { p.leaseGrant = [] }),
  seq_gap: set(2, (e) => { e.seq = 5 }),
  seq_string: set(1, (e) => { e.seq = "2" }),
  envelope_v2: set(1, (e) => { e.v = 2 }),
  mixed_native_event: set(1, (e) => { e.kind = "run.checkpointed"; e.payload = {} }),
  other_run_id: set(2, (e) => { e.runId = "project-control:" + "0".repeat(64) }),
  several_errors: setP(1, (p) => { p.revision = -1; p.operationId = ""; p.requestHash = 1; p.data = null; p.scope = null }),
}
const validation = Object.entries(mutations).map(([name, mutate]) => {
  const events = mutate(clone(base()))
  return { name, domain: "project", events, verdict: validateCodevalancheAgentEventLog(events as never) }
})
// Native streams that touch the project domain (the kernel's native branch must add mixed_native_project_domain).
const started = { actor: { id: "u1", kind: "local_user" }, workspace: { id: "w1" }, permissionSnapshot: [] }
for (const [name, events] of Object.entries({
  native_with_control_id: [{ v: 1, runId: stream, seq: 1, ts: "2026-11-01T00:00:00.000Z", kind: "run.started", payloadV: 1, payload: started }],
  native_then_project_event: [{ v: 1, runId: "run_1", seq: 1, ts: "2026-11-01T00:00:00.000Z", kind: "run.started", payloadV: 1, payload: started },
    { v: 1, runId: "run_1", seq: 2, ts: "2026-11-01T00:00:00.000Z", kind: "project.transition", payloadV: 1, payload: record(2) }],
})) validation.push({ name, domain: "native", events, verdict: validateCodevalancheAgentEventLog(events as never) })

// ---- the control journal over Node's in-memory store
const store = createInMemoryCodevalancheAgentEventStore()
const journal = createCodevalancheProjectsControlJournal({ store, scope, now: () => "2026-11-01T00:00:01.000Z" })
const creation = { kind: "projects.transition", change: { project: { mode: "coordinator", lifecycle: "active", coordinatorThreadId: "thread:c" } } }
const requests: Record<string, unknown>[] = [
  { operationId: "op1", expectedRevision: 0, expectedControllerTerm: 0, data: creation },
  { operationId: "op1", expectedRevision: 0, expectedControllerTerm: 0, data: creation },
  { operationId: "op1", expectedRevision: 1, expectedControllerTerm: 1, data: { ...creation, other: true } },
  { operationId: "op2", expectedRevision: 0, expectedControllerTerm: 1, data: { kind: "projects.transition", change: {} } },
  { operationId: "op2", expectedRevision: 1, expectedControllerTerm: 0, data: { kind: "projects.transition", change: {} } },
  { operationId: "op2", expectedRevision: 1, expectedControllerTerm: 1, controllerTerm: 2, data: { kind: "projects.transition", change: { threads: { b: { z: 1, a: "é" }, a: { n: 1.5e-7 } } } } },
  { operationId: "op3", expectedRevision: 2, expectedControllerTerm: 2, data: { zeta: [3, { y: null, x: -0 }], alpha: "x" } },
  { operationId: "op4", expectedRevision: 3, expectedControllerTerm: 2, data: { kind: "projects.transition", change: {} }, leaseGrant: grant },
  { operationId: "op4", expectedRevision: 3, expectedControllerTerm: 2, data: { kind: "projects.transition", change: {} } },
  { operationId: "op5", expectedRevision: 4, expectedControllerTerm: 2, data: { kind: "projects.transition", change: {} }, leaseGrant: { ...grant, reason: "renewed" } },
  { operationId: "op5", expectedRevision: 4, expectedControllerTerm: 2, controllerTerm: 4, data: { kind: "x" } },
  { operationId: "op5", expectedRevision: 4, expectedControllerTerm: 0, data: { kind: "x" } },
]
const appends = requests.map((request) => ({ request, ...attempt(() => journal.append(request as never)) }))
const committed = store.list(stream)
const read = journal.read()
const invalidHistory = attempt(() => createCodevalancheProjectsControlJournal({
  store: createInMemoryCodevalancheAgentEventStore(clone(base()).map((e, i) => i === 1 ? { ...e, seq: 9 } : e) as never), scope,
}).read())

fs.writeFileSync(new URL("../../tests/fixtures/fn3-agent-runtime/projects-journal-node.json", import.meta.url), JSON.stringify({
  source: "lib/projects/codevalancheProjectsControlValidation.ts, lib/projects/codevalancheProjectsControlJournal.ts, lib/agent/codevalancheAgentEventLogValidation.ts",
  canonical, ids, streamIds, validation, journal: { scope, now: "2026-11-01T00:00:01.000Z", appends, committed, read, invalidHistory },
}, null, 1) + "\n")
console.log(`projects-journal: ${canonical.length} canonical, ${streamIds.length} stream ids, ${validation.length} streams, ${appends.length} appends`)
