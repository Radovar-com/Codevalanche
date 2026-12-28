import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { readStudioPanelStatus } from "../../app/studio/_components/studioWorkspaceResourceReplies.ts"

const url = "/api/codevalanche/workspaces/ws/studio-panels"
const stamp = "2026-01-02T03:04:05.000Z"
const idle = { workspaceId: "ws", status: "idle", url: null, port: null, pid: null, logPath: "/fixture/preview.log",
  startedAt: null, updatedAt: stamp, error: null, runtimeKind: null, sourceEntrypoint: null }
const entry = { id: "workspace-activity:a", workspaceId: "ws", kind: "workspace_activity", title: "File saved",
  summary: "Example", status: "pass", relatedId: null, toolName: null, changedPaths: ["a"], coordinationFileDiffs: [],
  details: [{ label: "Actor", value: "user", status: "neutral" }], startedAt: null, completedAt: stamp,
  createdAt: stamp, durationMs: null }
const summary = { entryCount: 1, agentRunCount: 0, toolCallCount: 0, workspaceActivityCount: 1, blockedCount: 0, warningCount: 0 }
const ledger = { workspaceId: "ws", workspaceName: "Example", sourceOfTruth: "derived_from_workspace_histories",
  entries: [entry], summary, generatedAt: stamp }
const panel = (updates, route = url) => readStudioPanelStatus({ ok: true, panels: {
  latestWorkspaceSnapshotId: null,
  workspaceDurability: { interruptedMutation: false, journalStatus: "clear", runId: null, fileCount: 0, files: [] },
  ...updates,
} }, route)

test("panel attachments match the native idle, live and ledger response fields", () => {
  const read = (file) => readFileSync(new URL("../../desktop/native/rust/" + file, import.meta.url), "utf8")
  const source = read("codevalanche-projects/src/studio_panels.rs")
  assert.ok(source.includes("preview: wire::object(preview)?,"))
  assert.ok(source.includes("ledger: wire::object(ledger(ctx, m)?)?,"))
  assert.ok(source.includes('"sourceOfTruth":"derived_from_workspace_histories"'))
  assert.ok(source.includes('"entryCount":entries.len()'))
  for (const [field, key, value] of [
    ["agentRunCount", "kind", "agent_run"], ["toolCallCount", "kind", "tool_call"],
    ["workspaceActivityCount", "kind", "workspace_activity"], ["warningCount", "status", "warn"],
    ["blockedCount", "status", "blocked"],
  ]) assert.ok(source.includes('"' + field + '":entries.iter().filter(|e|e["' + key + '"]=="' + value + '").count()'))
  for (const producer of [source, read("codevalanche-workspace-preview/src/lib.rs")]) {
    assert.ok(producer.includes('"status":"idle","url":null,"port":null,"pid":null'))
  }
  const input = { previewSession: idle, activityLedgerReport: ledger }
  assert.deepEqual(panel(input)?.previewSession, idle)
  assert.deepEqual(panel(input)?.activityLedgerReport, ledger)
  const running = { ...idle, status: "running", url: "http://localhost:3000/", port: 3000, logPath: "",
    startedAt: stamp, launchId: "fixture", runtimeKind: "static", sourceEntrypoint: "index.html", extra: true }
  assert.deepEqual(panel({ previewSession: running })?.previewSession, running)
})

test("legacy panels accept omitted or null attachments, optional launch metadata and pre-diff entries", () => {
  assert.ok(panel({}))
  assert.ok(panel({ previewSession: null, activityLedgerReport: null }))
  const previewSession = { ...idle }
  delete previewSession.runtimeKind
  delete previewSession.sourceEntrypoint
  const older = { ...entry }
  delete older.coordinationFileDiffs
  const result = panel({ previewSession, activityLedgerReport: { ...ledger, entries: [older] } })
  assert.deepEqual(result?.previewSession, previewSession)
  assert.deepEqual(result?.activityLedgerReport?.entries[0].coordinationFileDiffs, [])
})

test("preview fields are validated before passing the session to Studio", () => {
  for (const patch of [
    { status: "broken" }, { port: 0 }, { pid: -1 }, { logPath: true }, { updatedAt: "" },
    { url: {} }, { startedAt: 1 }, { error: [] }, { runtimeKind: "other" }, { sourceEntrypoint: 1 }, { launchId: "" },
  ]) assert.equal(panel({ previewSession: { ...idle, ...patch } }), null)
})

test("a ledger that cannot be read leaves the preview and the saved state", () => {
  for (const patch of [
    { sourceOfTruth: "other" }, { workspaceName: null }, { generatedAt: "" }, { entries: [null] },
    { entries: [{ ...entry, changedPaths: [null] }] }, { entries: [{ ...entry, details: [null] }] },
    { entries: [{ ...entry, coordinationFileDiffs: [{ path: "a", hunks: [null] }] }] },
    { entries: [{ ...entry, toolName: "other" }] },
  ]) {
    const result = panel({ previewSession: idle, activityLedgerReport: { ...ledger, ...patch } })
    assert.equal(result?.activityLedgerReport, null, JSON.stringify(patch))
    assert.deepEqual(result?.previewSession, idle)
    assert.equal(result?.workspaceDurability?.journalStatus, "clear")
  }
})

test("the ledger and the preview belong to the same workspace throughout", () => {
  assert.equal(panel({ activityLedgerReport: { ...ledger, entries: [{ ...entry, workspaceId: "other" }] } }), null)
  assert.equal(panel({ previewSession: { ...idle, workspaceId: "other" }, activityLedgerReport: ledger }, "/studio-panels"), null)
})

test("all six ledger counts agree with the rows returned by the host", () => {
  for (const key of Object.keys(summary)) {
    assert.equal(panel({ activityLedgerReport: { ...ledger, summary: { ...summary, [key]: summary[key] + 1 } } }), null)
  }
  const empty = { ...ledger, entries: [], summary: { ...summary, entryCount: 0, workspaceActivityCount: 0 } }
  assert.deepEqual(panel({ activityLedgerReport: empty })?.activityLedgerReport, empty)
  const mixed = { ...ledger, entries: [
    entry, { ...entry, id: "agent-run:b", kind: "agent_run", status: "warn" },
    { ...entry, id: "tool-call:c", kind: "tool_call", toolName: "read_file", status: "blocked" },
  ], summary: { ...summary, entryCount: 3, agentRunCount: 1, toolCallCount: 1, blockedCount: 1, warningCount: 1 } }
  assert.deepEqual(panel({ activityLedgerReport: mixed })?.activityLedgerReport, mixed)
})
