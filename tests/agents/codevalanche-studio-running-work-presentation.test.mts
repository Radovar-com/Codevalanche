import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheRunningWorkView,
  canStopCodevalancheRunningWorkItem,
  resolveCodevalancheRunningWorkNowMs,
  resolveCodevalancheRunningWorkPollMs,
} from "../../app/studio/_components/codevalancheRunningWorkPresentation.ts"
import {
  buildCodevalancheSubagentGroups,
  buildCodevalancheSubagentTree,
  collectCodevalancheSubagentParentIds,
  flattenCodevalancheSubagentTree,
  formatCodevalancheSubagentDuration,
  layoutCodevalancheSubagentSection,
} from "../../app/studio/_components/codevalancheSubagentPresentation.ts"
import type { CodevalancheRunningWorkItem } from "../../lib/agent/codevalancheAgentRunningWork.ts"
import type { CodevalancheAgentChildActivity } from "../../lib/agent/codevalancheAgentChildActivityEnvelope.ts"

function runningItem(
  overrides: Partial<CodevalancheRunningWorkItem> & { runId: string },
): CodevalancheRunningWorkItem {
  return {
    origin: "conversation",
    automationId: null,
    status: "running",
    summary: "Working",
    workspaceId: "ws_1",
    workspaceRoot: "C:/work/snake",
    workspaceRootRef: "local:C:/work/snake",
    conversationId: "cwc_1",
    engineLabel: "anthropic:sonnet-5",
    startedAt: "2026-09-04T19:00:00.000Z",
    elapsedMs: 0,
    lastEventAgeMs: 0,
    liveness: "live",
    rescuedByWorkerLease: false,
    needsAttention: null,
    attentionId: null,
    currentActivity: null,
    currentStepTitle: null,
    activeChildCount: 0,
    childCount: 0,
    cancelRequested: false,
    lastTs: "2026-09-04T19:00:00.000Z",
    lastSeq: 1,
    ...overrides,
  }
}

const CLOCK = {
  serverNowMs: Date.parse("2026-09-04T19:05:00.000Z"),
  fetchedAtClientMs: 1_000_000,
}

test("the timer follows the server clock, not the client's", () => {
  // This client's clock is 90 minutes behind the server's. Subtracting
  // startedAt from the client's own Date.now() would print a run that has not
  // started yet; the offset makes the reading right and keeps it ticking.
  assert.equal(resolveCodevalancheRunningWorkNowMs(CLOCK, 1_000_000), CLOCK.serverNowMs)
  assert.equal(resolveCodevalancheRunningWorkNowMs(CLOCK, 1_004_000), CLOCK.serverNowMs + 4_000)

  const view = buildCodevalancheRunningWorkView(
    [runningItem({ runId: "run_1", startedAt: "2026-09-04T19:00:00.000Z" })],
    { clock: CLOCK, clientNowMs: 1_009_000 },
  )
  // 5 minutes at snapshot time, plus the 9 s the client has ticked since.
  assert.equal(view.ordered[0]?.elapsedLabel, "5m 9s")
})

test("a run with no readable start shows no timer at all", () => {
  const view = buildCodevalancheRunningWorkView(
    [runningItem({ runId: "run_1", startedAt: null, elapsedMs: null })],
    { clock: CLOCK, clientNowMs: 1_000_000 },
  )
  assert.equal(view.ordered[0]?.elapsedLabel, null)
})

test("the badge counts only the runs the reader is not already looking at", () => {
  const view = buildCodevalancheRunningWorkView([
    runningItem({ runId: "run_here", conversationId: "cwc_open", needsAttention: "approval" }),
    runningItem({ runId: "run_elsewhere", conversationId: "cwc_other", needsAttention: "approval" }),
    runningItem({ runId: "run_quiet", conversationId: "cwc_third" }),
  ], { clock: CLOCK, clientNowMs: 1_000_000, currentWorkspaceId: "ws_1", currentConversationId: "cwc_open" })

  assert.equal(view.runningCount, 3)
  assert.equal(view.attentionCount, 2)
  // The card for `run_here` is on screen; announcing it again would send the
  // reader to where they already are.
  assert.equal(view.backgroundAttentionCount, 1)
  assert.deepEqual(view.attention.map((row) => row.item.runId), ["run_here", "run_elsewhere"])
  assert.deepEqual(view.working.map((row) => row.item.runId), ["run_quiet"])
})

test("Stop is offered only where it would do something", () => {
  assert.equal(canStopCodevalancheRunningWorkItem(runningItem({ runId: "a" })), true)
  assert.equal(
    canStopCodevalancheRunningWorkItem(runningItem({ runId: "b", status: "waiting_user_input" })),
    true,
  )
  // Already on its way out.
  assert.equal(
    canStopCodevalancheRunningWorkItem(runningItem({ runId: "c", cancelRequested: true })),
    false,
  )
  // Nothing is executing to interrupt.
  assert.equal(
    canStopCodevalancheRunningWorkItem(runningItem({ runId: "d", status: "interrupted" })),
    false,
  )
})

test("automations and live subagents are counted across every listed run", () => {
  const view = buildCodevalancheRunningWorkView([
    runningItem({ runId: "r1", origin: "automation", automationId: "auto_1", activeChildCount: 2 }),
    runningItem({ runId: "r2", activeChildCount: 3 }),
  ], { clock: CLOCK, clientNowMs: 1_000_000 })

  assert.equal(view.automationCount, 1)
  assert.equal(view.subagentCount, 5)
})

function child(
  childId: string,
  parentChildId: string | null,
  status: CodevalancheAgentChildActivity["status"] = "working",
  startedAt = "2026-09-04T19:00:00.000Z",
): CodevalancheAgentChildActivity {
  return {
    format: "codevalanche.child_activity.v1",
    source: "claude_cli",
    childId,
    parentChildId,
    label: `Agent ${childId}`,
    role: null,
    status,
    startedAt,
    updatedAt: "2026-09-04T19:04:00.000Z",
  }
}

const TREE_NOW = Date.parse("2026-09-04T19:05:00.000Z")

test("the transcript tree nests children under the agent that spawned them", () => {
  const groups = buildCodevalancheSubagentGroups([
    child("root", null),
    child("kid", "root"),
    child("grandkid", "kid"),
  ], TREE_NOW)

  const roots = buildCodevalancheSubagentTree(groups)
  assert.deepEqual(roots.map((node) => node.view.childId), ["root"])
  assert.deepEqual(collectCodevalancheSubagentParentIds(roots).sort(), ["kid", "root"])

  const collapsed = flattenCodevalancheSubagentTree(roots, new Set())
  assert.deepEqual(collapsed.map((row) => row.view.childId), ["root"])
  assert.equal(collapsed[0]?.hasChildren, true)
  assert.equal(collapsed[0]?.expanded, false)
  // Collapsing hides the rows, never the fact that two agents are working
  // down there.
  assert.equal(collapsed[0]?.activeDescendantCount, 2)

  const opened = flattenCodevalancheSubagentTree(roots, new Set(["root", "kid"]))
  assert.deepEqual(
    opened.map((row) => [row.view.childId, row.depth]),
    [["root", 0], ["kid", 1], ["grandkid", 2]],
  )
})

test("a child whose parent has not arrived yet is still shown, as a root", () => {
  const groups = buildCodevalancheSubagentGroups([child("orphan", "missing_parent")], TREE_NOW)
  const rows = flattenCodevalancheSubagentTree(buildCodevalancheSubagentTree(groups), new Set())
  assert.deepEqual(rows.map((row) => row.view.childId), ["orphan"])
  assert.equal(rows[0]?.depth, 0)
})

test("a parent chain that loops does not hang or lose an agent", () => {
  const groups = buildCodevalancheSubagentGroups([
    child("a", "b"),
    child("b", "a"),
  ], TREE_NOW)
  const rows = flattenCodevalancheSubagentTree(
    buildCodevalancheSubagentTree(groups),
    new Set(["a", "b"]),
  )
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map((row) => row.view.childId).sort(), ["a", "b"])
})

test("finished children stay in the tree under their parent", () => {
  const groups = buildCodevalancheSubagentGroups([
    child("root", null),
    child("done_kid", "root", "finished"),
    child("busy_kid", "root", "working"),
  ], TREE_NOW)
  const rows = flattenCodevalancheSubagentTree(buildCodevalancheSubagentTree(groups), new Set(["root"]))
  assert.deepEqual(rows.map((row) => row.view.childId), ["root", "busy_kid", "done_kid"])
  assert.equal(rows[0]?.activeDescendantCount, 1)
})

/**
 * Defect 10 (owner's capture, 9 Oct 2026). Sorted by elapsed time alone, the
 * 18-minute child landed between the 20-minute and the 15-minute parents, and
 * its separate indent put it visually under the wrong one.
 */
function ended(
  childId: string,
  parentChildId: string | null,
  status: CodevalancheAgentChildActivity["status"],
  startedMinutesAgo: number,
  updatedMinutesAgo: number,
  resultPreview?: string,
): CodevalancheAgentChildActivity {
  return {
    format: "codevalanche.child_activity.v1",
    source: "claude_cli",
    childId,
    parentChildId,
    label: `Agent ${childId}`,
    role: null,
    status,
    startedAt: new Date(TREE_NOW - startedMinutesAgo * 60_000).toISOString(),
    updatedAt: new Date(TREE_NOW - updatedMinutesAgo * 60_000).toISOString(),
    ...(resultPreview ? { resultPreview } : {}),
  }
}

test("defect 10: a panel section draws each child directly under its real parent, siblings by time", () => {
  const groups = buildCodevalancheSubagentGroups([
    ended("bugs_3_2", null, "finished", 40, 20, "report"),
    ended("bugs_1_4_6", null, "finished", 30, 15, "report"),
    ended("chips", "bugs_1_4_6", "stopped", 30.6, 12.55),
    ended("chips_sibling", "bugs_1_4_6", "finished", 25, 20, "short"),
  ], TREE_NOW)
  // Time order alone is the order the old panel drew.
  assert.deepEqual(groups.done.map((view) => view.childId), ["bugs_3_2", "chips", "bugs_1_4_6", "chips_sibling"])
  assert.deepEqual(
    layoutCodevalancheSubagentSection(groups.done).map((row) => [row.view.childId, row.depth]),
    [["bugs_3_2", 0], ["bugs_1_4_6", 0], ["chips", 1], ["chips_sibling", 1]],
  )
})

test("defect 10: a child whose parent is in the other section is a root there, never hidden", () => {
  const groups = buildCodevalancheSubagentGroups([
    ended("parent", null, "finished", 30, 10, "report"),
    child("busy", "parent", "working"),
    child("busy_grandchild", "busy", "working"),
    child("loop_a", "loop_b", "working"),
    child("loop_b", "loop_a", "working"),
  ], TREE_NOW)
  const active = layoutCodevalancheSubagentSection(groups.active)
  assert.equal(active.length, groups.active.length)
  assert.deepEqual(
    active.filter((row) => row.view.childId.startsWith("busy")).map((row) => [row.view.childId, row.depth]),
    [["busy", 0], ["busy_grandchild", 1]],
  )
  assert.deepEqual(active.filter((row) => row.view.childId.startsWith("loop")).map((row) => row.depth), [0, 0])
})

test("defect 10: a subagent the harness stopped reads as stopped, never as finished", () => {
  const groups = buildCodevalancheSubagentGroups([
    ended("chips", "parent", "stopped", 30.6, 12.55),
    ended("cut_with_output", null, "stopped", 10, 5, "partial notes"),
    ended("ok", null, "finished", 10, 5, "done"),
    ended("bad", null, "failed", 10, 5, "boom"),
  ], TREE_NOW)
  assert.equal(groups.stoppedCount, 2)
  assert.equal(groups.failedCount, 1)
  assert.equal(groups.doneCount, 4)
  // The Subagents list that drew each row's line went with it (owner, 12 Oct
  // 2026); the counts that the conversation's subagent group shows remain.
})

test("a stale row is listed last, counted nowhere, and shows an age instead of a stopwatch", () => {
  // The four rows this panel announced on the reference profile were 3 to 48 days
  // old, and the oldest rendered its elapsed time as "1151h 43m". A run that has
  // not moved since July has no stopwatch worth running.
  const view = buildCodevalancheRunningWorkView([
    runningItem({
      runId: "run_zombie",
      conversationId: "cwc_july",
      needsAttention: "approval",
      liveness: "stale",
      startedAt: "2026-07-19T09:37:00.000Z",
      lastTs: "2026-07-19T09:37:10.713Z",
      lastEventAgeMs: null,
    }),
    runningItem({ runId: "run_live", conversationId: "cwc_other" }),
  ], { clock: CLOCK, clientNowMs: 1_000_000, currentConversationId: "cwc_open" })

  assert.deepEqual(view.ordered.map((row) => row.item.runId), ["run_live", "run_zombie"])
  assert.equal(view.runningCount, 1)
  assert.equal(view.listedCount, 2)
  assert.equal(view.staleCount, 1)
  // Nothing announces it: not the header, not the attention section, and above
  // all not the background notice.
  assert.equal(view.attentionCount, 0)
  assert.equal(view.backgroundAttentionCount, 0)
  assert.deepEqual(view.backgroundAttentionRunIds, [])
  assert.deepEqual(view.attention, [])

  const zombie = view.stale[0]
  assert.equal(zombie?.isStale, true)
  assert.equal(zombie?.elapsedLabel, null)
  assert.equal(zombie?.lastSeenLabel, "47d 9h")
  // Still reachable: Open and Stop are unchanged on a stale row.
  assert.equal(zombie?.canStop, true)
})

test("the shared poller runs at the fastest cadence any mounted surface asked for", () => {
  // Nobody mounted, nothing polls.
  assert.equal(resolveCodevalancheRunningWorkPollMs([]), null)
  // The notice alone: the slow cadence, which is what it was mounted for.
  assert.equal(resolveCodevalancheRunningWorkPollMs([15000]), 15000)
  // The panel opens next to it and the poll speeds up for as long as it is open.
  assert.equal(resolveCodevalancheRunningWorkPollMs([15000, 4000]), 4000)
  assert.equal(resolveCodevalancheRunningWorkPollMs([15000, Number.NaN, 0, -1]), 15000)
})

test("an age past two days reads as days, not as a four-digit hour count", () => {
  assert.equal(formatCodevalancheSubagentDuration(45 * 3600_000), "45h 0m")
  // The exact elapsedMs the Running panel carried for run_7 on the owner's
  // profile. It printed "1151h 43m".
  assert.equal(formatCodevalancheSubagentDuration(4_146_193_700), "47d 23h")
})
