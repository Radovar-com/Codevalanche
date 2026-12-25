import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { readCodevalancheAgentDurableEventLogSnapshot } from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import { validateCodevalancheAgentEventLog } from "../../lib/agent/codevalancheAgentEventLogValidation.ts"
import { projectHumanQuestionRequest } from "../../lib/agent/codevalancheAgentHumanRequestOccurrence.ts"
import { replayCodevalancheAgentRun } from "../../lib/agent/codevalancheAgentRunReplay.ts"
import { assertCodevalancheAgentRunStateAllowsMutation } from "../../lib/agent/codevalancheAgentRunStateReducer.ts"
import { findCodevalancheAgentStudioPendingApproval } from "../../lib/agent/codevalancheAgentStudioPendingApproval.ts"

// Synthetic 1.1.90 JSONL. Keep the historical field names independent of today's builders.
const runId = "run_fixture"
const started = {
  actor: { id: "fixture", kind: "local_user" }, workspace: { id: "fixture" },
  permissionSnapshot: [], goal: "Fixture",
}
const web = { toolCallId: "tool_web", capabilityId: "web.fetch", providerId: "fixture" }
const approval = { ...web, approvalId: "approval_network_1", scope: "network", grant: "auto", boundary: "run" }
const approvalRows = [
  ["tool.requested", { ...web, input: { url: "https://example.invalid/" }, cancelPolicy: "boundary_only" }],
  ["approval.requested", approval],
] as const
const agent = { toolCallId: "tool_agent", capabilityId: "external_agent.run", providerId: "fixture" }
const identity = { requestId: "question_fixture", toolCallId: agent.toolCallId, providerId: agent.providerId }
const questions = [{
  id: "question_1", prompt: "Choose an option", header: "Choice", multiSelect: false, allowOther: true,
  options: [{ id: "option_1", label: "First" }, { id: "option_2", label: "Second", description: "Second choice" }],
}]
const answers = { question_1: { selectedOptionIds: ["option_2"] } }

type Row = readonly [kind: string, payload: object, payloadV?: number]

function openJournal(t: TestContext, rows: readonly Row[]) {
  const root = mkdtempSync(join(tmpdir(), "agent-actions-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const all: readonly Row[] = [["run.started", started], ...rows]
  const records = all.map(([kind, payload, payloadV = 1], index) => ({
    v: 1, runId, seq: index + 1, ts: `2026-01-01T00:00:0${index}.000Z`, kind, payloadV, payload,
  }))
  const manifest = { schemaVersion: 1, storageEngine: "jsonl", createdAt: records[0].ts }
  writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest))
  writeFileSync(join(root, "events.jsonl"), records.map(record => JSON.stringify(record)).join("\n") + "\n")

  function contents() {
    return readdirSync(root).sort().map(name => {
      const file = join(root, name)
      const { ino, mtimeNs, ctimeNs } = statSync(file, { bigint: true })
      return { name, ino, mtimeNs, ctimeNs, bytes: readFileSync(file) }
    })
  }
  const before = contents()
  function read(id?: string) {
    const { events, verification } = readCodevalancheAgentDurableEventLogSnapshot(root, id)
    assert.deepEqual(contents(), before, "reading must not migrate or replace journal files")
    assert.equal(verification.state, "legacy-unsigned")
    assert.equal(verification.verified, false)
    assert.equal(verification.totalCount, records.length)
    assert.deepEqual(events, records)
    return events
  }
  read()
  return read(runId)
}

function openKnown(t: TestContext, rows: readonly Row[]) {
  const events = openJournal(t, rows)
  assert.deepEqual(validateCodevalancheAgentEventLog(events), { ok: true, errors: [] })
  assert.deepEqual(replayCodevalancheAgentRun(events).degradedEvents, [])
  return events
}

test("1.1.90 network approval stays pending until an explicit grant is read", t => {
  const events = openKnown(t, [...approvalRows, ["approval.granted", approval]])
  const prefix = events.slice(0, -1)
  const pending = replayCodevalancheAgentRun(prefix)
  assert.equal(pending.status, "waiting_approval")
  assert.deepEqual(pending.pendingApprovalIds, ["approval_network_1"])
  assert.deepEqual(pending.effectivePermissions, [])
  const card = findCodevalancheAgentStudioPendingApproval(pending, prefix)
  assert.equal(card?.scope, "network")
  assert.equal(card?.approvalId, "approval_network_1")
  assert.equal(card?.expectedRequestEventRef, "native-request:run_fixture:3")
  assert.equal(card?.expectedRequestRevision, 3)
  const granted = replayCodevalancheAgentRun(events)
  assert.equal(granted.status, "running")
  assert.deepEqual(granted.pendingApprovalIds, [])
  assert.deepEqual(granted.effectivePermissions, [{ scope: "network", grant: "auto", boundary: "run" }])
  assert.equal(findCodevalancheAgentStudioPendingApproval(granted, events), null)
})

const request = { ...identity, expiresAt: "2125-12-08T00:00:03.000Z", questions }
const questionRows = [
  ["tool.requested", { ...agent, input: {}, cancelPolicy: "boundary_only" }],
  ["tool.started", agent],
  ["user_question.requested", request],
] as const

test("1.1.90 question preserves choices, occurrence and the recorded answer", t => {
  const events = openKnown(t, [
    ...questionRows,
    ["user_question.answered", { ...identity, answers }],
  ])
  const prefix = events.slice(0, -1)
  const pending = replayCodevalancheAgentRun(prefix)
  assert.equal(pending.status, "waiting_user_input")
  assert.deepEqual(projectHumanQuestionRequest(pending.pendingUserQuestion, prefix), {
    ...request, status: "waiting", answers: null, requestedAt: "2026-01-01T00:00:03.000Z",
    expectedRequestEventRef: "native-request:run_fixture:4", expectedRequestRevision: 4,
  })
  const answered = replayCodevalancheAgentRun(events)
  assert.equal(answered.status, "running")
  assert.equal(answered.pendingUserQuestion?.status, "answered")
  assert.deepEqual(answered.pendingUserQuestion?.answers, answers)
})

test("1.1.90 Stop request and confirmed cancellation are different journal states", t => {
  const events = openKnown(t, [
    ["run.cancel.requested", { reason: "user" }],
    ["run.cancelled", { reason: "safe_boundary_reached" }],
  ])
  const requested = replayCodevalancheAgentRun(events.slice(0, -1))
  assert.equal(requested.status, "cancel_requested")
  assert.equal(requested.cancelRequested, true)
  assert.equal(requested.finishedAt, null)
  const confirmed = replayCodevalancheAgentRun(events)
  assert.equal(confirmed.status, "cancelled")
  assert.equal(confirmed.cancelRequested, false)
  assert.equal(confirmed.finishedAt, "2026-01-01T00:00:02.000Z")
})

test("1.1.90 Stop withdraws an open question without recording an answer", t => {
  const events = openKnown(t, [
    ...questionRows,
    ["run.cancel.requested", { reason: "user" }],
    ["user_question.cancelled", identity],
    ["tool.failed", { ...agent, error: {
      code: "ask_user_question_cancelled", message: "The user cancelled the pending question.",
    } }],
    ["run.cancelled", { reason: "safe_boundary_reached" }],
  ])
  const withdrawn = replayCodevalancheAgentRun(events.slice(0, -1))
  assert.equal(withdrawn.status, "cancel_requested")
  assert.equal(withdrawn.pendingUserQuestion?.status, "cancelled")
  assert.equal(withdrawn.pendingUserQuestion?.answers, null)
  const ended = replayCodevalancheAgentRun(events)
  assert.equal(ended.status, "cancelled")
  assert.equal(ended.pendingUserQuestion, null)
})

// Forward compatibility controls. These two rows are deliberately outside 1.1.90.
for (const [kind, version, reason] of [
  ["approval.future", 1, "unknown_event_kind"],
  ["approval.granted", 2, "unsupported_payload_version"],
] as const) {
  test(`unreadable ${kind} v${version} cannot grant permission or hide the following Stop`, t => {
    const events = openJournal(t, [...approvalRows, [kind, approval, version], ["run.cancel.requested", { reason: "user" }]])
    const state = replayCodevalancheAgentRun(events)
    assert.deepEqual(state.degradedEvents, [{ seq: 4, kind, payloadV: version, reason }])
    assert.deepEqual(state.pendingApprovalIds, ["approval_network_1"])
    assert.deepEqual(state.effectivePermissions, [])
    assert.equal(state.status, "cancel_requested")
    assert.equal(state.cancelRequested, true)
    assert.throws(() => assertCodevalancheAgentRunStateAllowsMutation(state), /run_state_degraded:/)
  })
}
