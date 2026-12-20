import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  MIN_COLLAPSIBLE_TOOL_GROUP_SIZE,
  UNLABELLED_TOOL_ROW_LABEL,
  buildToolCallGroupId,
  countTranscriptItemRows,
  groupConsecutiveToolCalls,
  splitTranscriptItemsByBudget,
  isCollapsibleTranscriptRow,
  isToolCallGroupExpanded,
  listVisibleTranscriptRowIds,
  summarizeToolCallGroup,
  toggleToolCallGroupExpansion,
  type TranscriptGroupedItem,
  type TranscriptRow,
} from "../../app/studio/_components/transcript/toolCallGrouping.ts"
import {
  groupActivityLedgerEntries,
  toActivityLedgerTranscriptRow,
} from "../../app/studio/_components/codevalancheStudioActivityLedgerGroupingModel.ts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function toolRow(id: string, overrides: Partial<TranscriptRow> = {}): TranscriptRow {
  return { id, kind: "tool_call", outcome: "ok", label: "read_file", ...overrides }
}

function groupIds(items: readonly TranscriptGroupedItem[]): string[] {
  return items.flatMap((item) => (item.type === "tool_group" ? [item.groupId] : []))
}

test("a run of settled tool calls folds into exactly one row", () => {
  const items = groupConsecutiveToolCalls([
    toolRow("t1"),
    toolRow("t2"),
    toolRow("t3"),
    toolRow("t4"),
  ])

  assert.equal(items.length, 1)
  assert.equal(items[0]!.type, "tool_group")
  assert.equal(items[0]!.type === "tool_group" ? items[0]!.summary.rowCount : -1, 4)
  assert.equal(items[0]!.type === "tool_group" ? items[0]!.summary.label : "", "4 tool calls")
})

test("a run shorter than the threshold is left expanded", () => {
  const rows = Array.from({ length: MIN_COLLAPSIBLE_TOOL_GROUP_SIZE - 1 }, (_unused, index) =>
    toolRow(`t${index}`),
  )
  const items = groupConsecutiveToolCalls(rows)

  assert.equal(items.length, rows.length)
  assert.ok(items.every((item) => item.type === "row"))
})

test("a tool failure is never hidden and splits the run around it", () => {
  const items = groupConsecutiveToolCalls([
    toolRow("ok1"),
    toolRow("ok2"),
    toolRow("ok3"),
    toolRow("boom", { outcome: "failed", label: "run_command" }),
    toolRow("ok4"),
    toolRow("ok5"),
    toolRow("ok6"),
  ])

  const visible = listVisibleTranscriptRowIds(items)
  assert.ok(visible.includes("boom"), "the failed tool call must be visible without expanding")
  assert.equal(groupIds(items).length, 2, "the failure terminates the run it interrupts")
  // The failure is a standalone row, never swallowed by either neighbouring group.
  for (const item of items) {
    if (item.type !== "tool_group") continue
    assert.ok(item.rows.every((row) => row.id !== "boom"))
  }
})

test("a warned tool call stays visible even inside a long run of successes", () => {
  const items = groupConsecutiveToolCalls([
    toolRow("ok1"),
    toolRow("ok2"),
    toolRow("ok3"),
    toolRow("warned", { outcome: "warned" }),
    toolRow("ok4"),
    toolRow("ok5"),
    toolRow("ok6"),
  ])

  assert.ok(listVisibleTranscriptRowIds(items).includes("warned"))
})

test("a running tool call is never collapsed into a settled summary", () => {
  const rows = [
    toolRow("ok1"),
    toolRow("ok2"),
    toolRow("ok3"),
    toolRow("live", { outcome: "running" }),
  ]
  assert.equal(isCollapsibleTranscriptRow(rows[3]!), false)
  assert.ok(listVisibleTranscriptRowIds(groupConsecutiveToolCalls(rows)).includes("live"))
})

test("approvals and input requests are never collapsed", () => {
  const items = groupConsecutiveToolCalls([
    toolRow("ok1"),
    toolRow("ok2"),
    toolRow("ok3"),
    toolRow("approval", { kind: "approval", label: "write access" }),
    toolRow("ask", { kind: "input_request", label: "clarification" }),
    toolRow("ok4"),
    toolRow("ok5"),
    toolRow("ok6"),
  ])

  const visible = listVisibleTranscriptRowIds(items)
  assert.ok(visible.includes("approval"), "an approval must never be behind a disclosure")
  assert.ok(visible.includes("ask"), "an input request must never be behind a disclosure")
  // Even marked "ok", their kind alone disqualifies them from folding.
  assert.equal(isCollapsibleTranscriptRow({ id: "a", kind: "approval", outcome: "ok" }), false)
  assert.equal(isCollapsibleTranscriptRow({ id: "b", kind: "input_request", outcome: "ok" }), false)
})

test("grouping is deterministic and loses no row", () => {
  const rows = [
    toolRow("a"),
    toolRow("b"),
    toolRow("c"),
    toolRow("d", { outcome: "failed" }),
    toolRow("e"),
    toolRow("f"),
    toolRow("g"),
    toolRow("h", { kind: "message", label: null }),
  ]

  const first = groupConsecutiveToolCalls(rows)
  const second = groupConsecutiveToolCalls(rows)
  assert.deepEqual(first, second)

  const expandedAll = new Set(groupIds(first))
  assert.deepEqual(
    listVisibleTranscriptRowIds(first, expandedAll),
    rows.map((row) => row.id),
    "expanding every group reproduces the original row order exactly",
  )
})

test("group identity survives later rows arriving, so an expanded group stays expanded", () => {
  const initial = [toolRow("t1"), toolRow("t2"), toolRow("t3")]
  const firstPass = groupConsecutiveToolCalls(initial)
  const groupId = groupIds(firstPass)[0]!
  assert.equal(groupId, buildToolCallGroupId("t1"))

  const expanded = toggleToolCallGroupExpansion(new Set<string>(), groupId)
  assert.ok(isToolCallGroupExpanded(expanded, groupId))

  // The run grows, then a failure and an unrelated row land after it.
  const secondPass = groupConsecutiveToolCalls([
    ...initial,
    toolRow("t4"),
    toolRow("t5"),
    toolRow("boom", { outcome: "failed" }),
    toolRow("note", { kind: "message" }),
  ])
  assert.equal(groupIds(secondPass)[0], groupId, "the group id must not change")
  assert.ok(
    isToolCallGroupExpanded(expanded, groupIds(secondPass)[0]!),
    "expanded state must survive the append",
  )
  assert.ok(listVisibleTranscriptRowIds(secondPass, expanded).includes("t5"))
})

test("toggling expansion never mutates the caller's set", () => {
  const original = new Set<string>(["tool-group:x"])
  const next = toggleToolCallGroupExpansion(original, "tool-group:y")
  assert.deepEqual([...original], ["tool-group:x"])
  assert.deepEqual([...next].sort(), ["tool-group:x", "tool-group:y"])
  assert.deepEqual([...toggleToolCallGroupExpansion(next, "tool-group:y")], ["tool-group:x"])
})

test("the summary counts every folded row, including unlabelled ones", () => {
  const summary = summarizeToolCallGroup([
    toolRow("a", { label: "read_file" }),
    toolRow("b", { label: "read_file" }),
    toolRow("c", { label: "run_command" }),
    toolRow("d", { label: "   " }),
    toolRow("e", { label: null }),
  ])

  assert.equal(summary.rowCount, 5)
  assert.equal(
    summary.parts.reduce((total, part) => total + part.count, 0),
    5,
    "the breakdown must account for every folded row",
  )
  assert.deepEqual(
    summary.parts.map((part) => part.label),
    ["read_file", "run_command", UNLABELLED_TOOL_ROW_LABEL],
    "parts are in first-appearance order",
  )
})

test("the ledger adapter only lets a passing tool call fold", () => {
  const base = {
    workspaceId: "w1",
    title: "Read file",
    summary: "read",
    relatedId: null,
    changedPaths: [],
    coordinationFileDiffs: [],
    details: [],
    startedAt: null,
    completedAt: null,
    createdAt: "2026-08-04T10:00:00.000Z",
    durationMs: null,
  }

  const pass = toActivityLedgerTranscriptRow({
    ...base,
    id: "tool-call:1",
    kind: "tool_call",
    status: "pass",
    toolName: "read_file",
  } as never)
  assert.equal(pass.outcome, "ok")
  assert.equal(pass.kind, "tool_call")

  for (const status of ["blocked", "warn", "neutral"] as const) {
    const row = toActivityLedgerTranscriptRow({
      ...base,
      id: `tool-call:${status}`,
      kind: "tool_call",
      status,
      toolName: "run_command",
    } as never)
    assert.equal(isCollapsibleTranscriptRow(row), false, `${status} must stay visible`)
  }

  const agentRun = toActivityLedgerTranscriptRow({
    ...base,
    id: "agent-run:1",
    kind: "agent_run",
    status: "pass",
    toolName: null,
  } as never)
  assert.equal(agentRun.kind, "other", "only tool calls are eligible to fold")
})

test("the ledger folds a long run of passing tool calls and keeps the blocked one visible", () => {
  const entries = [
    ...Array.from({ length: 6 }, (_unused, index) => ({
      id: `tool-call:ok${index}`,
      workspaceId: "w1",
      kind: "tool_call" as const,
      title: "Read file",
      summary: "read",
      status: "pass" as const,
      relatedId: null,
      toolName: "read_file",
      changedPaths: [],
      coordinationFileDiffs: [],
      details: [],
      startedAt: null,
      completedAt: null,
      createdAt: "2026-08-04T10:00:00.000Z",
      durationMs: null,
    })),
    {
      id: "tool-call:blocked",
      workspaceId: "w1",
      kind: "tool_call" as const,
      title: "Run command",
      summary: "failed",
      status: "blocked" as const,
      relatedId: null,
      toolName: "run_command",
      changedPaths: [],
      coordinationFileDiffs: [],
      details: [],
      startedAt: null,
      completedAt: null,
      createdAt: "2026-08-04T10:01:00.000Z",
      durationMs: null,
    },
  ]

  const grouped = groupActivityLedgerEntries(entries as never)
  assert.equal(grouped.items.length, 2, "six passing calls fold; the blocked one stays its own row")
  assert.ok(listVisibleTranscriptRowIds(grouped.items).includes("tool-call:blocked"))
  assert.equal(grouped.entriesById.get("tool-call:ok0")?.title, "Read file")
})

test("a budget counts deferred ENTRIES, not deferred items", () => {
  // Ten settled calls fold into one item; a failure and two messages follow.
  const items = groupConsecutiveToolCalls([
    ...Array.from({ length: 10 }, (_unused, index) => toolRow(`old${index}`)),
    toolRow("oldboom", { outcome: "failed" }),
    toolRow("note1", { kind: "message" }),
    toolRow("note2", { kind: "message" }),
  ])
  assert.equal(items.length, 4, "one group plus three standalone rows")
  assert.equal(countTranscriptItemRows(items), 13, "the four items stand for thirteen entries")

  const budget = splitTranscriptItemsByBudget(items, 1)
  assert.equal(budget.visible.length, 1)
  assert.equal(
    budget.deferredRowCount,
    3,
    "deferring three items must report three entries, not three items",
  )

  const wide = splitTranscriptItemsByBudget(items, 99)
  assert.equal(wide.deferred.length, 0)
  assert.equal(wide.deferredRowCount, 0, "nothing deferred means no older-entry offer")
})

test("a budget defers activity but never destroys it", () => {
  const items = groupConsecutiveToolCalls([
    toolRow("newest", { kind: "message" }),
    toolRow("a"),
    toolRow("b"),
    toolRow("c"),
    toolRow("oldboom", { outcome: "failed" }),
  ])
  const budget = splitTranscriptItemsByBudget(items, 1)

  assert.deepEqual(
    [...budget.visible, ...budget.deferred],
    items,
    "visible + deferred must reconstitute the full list, in order",
  )
  const reachable = listVisibleTranscriptRowIds(
    [...budget.visible, ...budget.deferred],
    new Set(groupIds(items)),
  )
  assert.ok(
    reachable.includes("oldboom"),
    "an old failure must remain reachable once older entries are shown",
  )
  assert.equal(splitTranscriptItemsByBudget(items, 0).visible.length, 0)
  assert.equal(splitTranscriptItemsByBudget(items, -5).deferredRowCount, countTranscriptItemRows(items))
})

test("the ledger offers Show older instead of dropping activity", () => {
  const source = fs.readFileSync(
    path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioAgentActivityLedger.tsx"),
    "utf8",
  )

  assert.match(source, /splitTranscriptItemsByBudget\(/, "the budget goes through the pure split")
  assert.match(source, /data-testid="agent-activity-ledger-show-older"/)
  assert.match(
    source,
    /studioT\("studio\.remaining\.ledger\.showOlderCount", \{ count: olderEntryCount \}\)/,
    "the localized offer receives the exact number of entries it reveals",
  )
  assert.match(
    source,
    /const olderEntryCount = budget\.deferredRowCount/,
    "the count must be entries, not items",
  )
  assert.match(source, /const items = showOlder \? grouped\.items : budget\.visible/)
  assert.doesNotMatch(
    source,
    /older \{?[A-Za-z]*\}? ?(entry|entries)[^)]*not shown/,
    "activity must be reachable, not merely reported as missing",
  )
})

test("the ledger surface renders the group through the shared grouping core", () => {
  const source = fs.readFileSync(
    path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioAgentActivityLedger.tsx"),
    "utf8",
  )

  assert.match(source, /groupActivityLedgerEntries\(/, "the ledger must consume the grouping core")
  // AMENDED 20260807 (lane S): expansion used to go through
  // `toggleToolCallGroupExpansion` over a raw Set, which models VISIBILITY only
  // and cannot survive a re-derivation. It now goes through disclosureState.
  // Strengthening: the old pin (expansion is a pure helper, never an inline
  // mutation) still holds, and two further pins are added -- the group's state is
  // RESOLVED through the fail-visible rule, and disclosure is RECONCILED across a
  // re-derivation instead of silently collapsing.
  assert.match(source, /toggleGroupDisclosure\(/, "expansion goes through the pure helper")
  assert.match(source, /resolveToolGroupDisclosure\(/, "a group's state is resolved, not read raw")
  assert.match(
    source,
    /reconcileActivityLedgerDisclosure\(current, previousGrouped, grouped\)/,
    "an expanded group must survive a re-derivation that renames it",
  )
  assert.doesNotMatch(
    source,
    /useState<ReadonlySet<string>>/,
    "a raw Set models visibility only and loses the detail axis",
  )
  assert.match(source, /aria-expanded=\{expanded\}/, "the disclosure exposes its state")
  assert.doesNotMatch(
    source,
    /filterAgentActivityLedgerEntries\(report\.entries, activityFilter\)\.slice\(/,
    "entries must be grouped before the row budget, not truncated before grouping",
  )
})
