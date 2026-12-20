import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  CODEVALANCHE_WORKSPACE_CONVERSATION_REPORT_ENTRY_LIMIT,
  boundWorkspaceConversationReportEntries,
  resolveWorkspaceConversationReportEntryWindow,
} from "../../lib/codevalanche/workspace/workspaceConversationEntryBound.ts"
import {
  applyStudioConversationHistoryCompletion,
  planStudioConversationHistoryCompletion,
  STUDIO_CONVERSATION_HISTORY_COMPLETION_MAX_ENTRIES,
} from "../../app/studio/_components/containers/studioConversationResource.ts"

function entries(count: number) {
  return Array.from({ length: count }, (_, index) => ({ id: `e${index}` }))
}

test("the default bound is the one the transcript has always shipped", () => {
  assert.equal(CODEVALANCHE_WORKSPACE_CONVERSATION_REPORT_ENTRY_LIMIT, 80)
})

test("a thread inside the bound is returned whole and says so", () => {
  const bounded = boundWorkspaceConversationReportEntries(entries(38))
  assert.equal(bounded.entries.length, 38)
  assert.equal(bounded.entryTotal, 38)
  assert.equal(bounded.entryLimit, 80)
  assert.equal(bounded.truncated, false)
})

test("a thread past the bound keeps the NEWEST entries and reports the real length", () => {
  const bounded = boundWorkspaceConversationReportEntries(entries(2000))
  assert.equal(bounded.entries.length, 80)
  // The newest end, because that is the screen a reader opens on.
  assert.equal(bounded.entries[0].id, "e1920")
  assert.equal(bounded.entries.at(-1)?.id, "e1999")
  // This is the whole point: a bounded report must not be indistinguishable
  // from a short one. `entries.slice(-80)` alone dropped 1 920 entries with
  // nothing in the payload saying it had happened.
  assert.equal(bounded.entryTotal, 2000)
  assert.equal(bounded.truncated, true)
})

test("an explicit null limit returns the whole history, which is what a pager and an export need", () => {
  const bounded = boundWorkspaceConversationReportEntries(entries(2000), { entryLimit: null })
  assert.equal(bounded.entries.length, 2000)
  assert.equal(bounded.entryTotal, 2000)
  assert.equal(bounded.entryLimit, null)
  assert.equal(bounded.truncated, false)
})

test("a nonsense limit falls back to the declared default rather than to no bound", () => {
  for (const entryLimit of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const bounded = boundWorkspaceConversationReportEntries(entries(200), { entryLimit })
    assert.equal(bounded.entries.length, 80, `limit ${String(entryLimit)}`)
    assert.equal(bounded.entryLimit, 80)
  }
})

test("the report takes its bounds from the transcript window and keeps page metadata separate", () => {
  const window = resolveWorkspaceConversationReportEntryWindow(101, { entryLimit: 80 })
  const { entryLimit, truncated } = boundWorkspaceConversationReportEntries(entries(101), { entryLimit: 80 })
  assert.deepEqual({ entryLimit, truncated }, { entryLimit: window.entryLimit, truncated: window.truncated })
  assert.deepEqual(resolveWorkspaceConversationReportEntryWindow(101, { entryPage: { limit: 80, before: 8 } }), {
    start: 13, end: 93, entryLimit: null, truncated: false,
  })

  const source = readFileSync(new URL("../../lib/codevalanche/workspace/workspaceConversationEntryBound.ts", import.meta.url), "utf8")
  assert.match(source, /CodevalancheWorkspaceConversationReportEntryBound<Entry> = Pick<\s*ReturnType<typeof resolveWorkspaceConversationReportEntryWindow>,\s*"entryLimit" \| "truncated"/)
})

test("the client completes a bounded report instead of showing a silently short thread", () => {
  const plan = planStudioConversationHistoryCompletion({
    workspaceId: "cws_a",
    conversationId: "cwc_a",
    entriesShown: 80,
    entryTotal: 2000,
  })
  assert.ok(plan)
  assert.equal(plan.limit, 2000)
  assert.match(plan.url, /slice=1/)
  assert.match(plan.url, /limit=2000/)
})

test("a report that already carries its whole thread asks for nothing", () => {
  assert.equal(
    planStudioConversationHistoryCompletion({
      workspaceId: "cws_a",
      conversationId: "cwc_a",
      entriesShown: 38,
      entryTotal: 38,
    }),
    null,
  )
  // A report built before `entryTotal` existed cannot be proven short, and
  // guessing would re-read every conversation on every navigation.
  assert.equal(
    planStudioConversationHistoryCompletion({
      workspaceId: "cws_a",
      conversationId: "cwc_a",
      entriesShown: 80,
      entryTotal: null,
    }),
    null,
  )
})

test("completion is itself bounded, so a pathological thread cannot be asked for in one read", () => {
  const plan = planStudioConversationHistoryCompletion({
    workspaceId: "cws_a",
    conversationId: "cwc_a",
    entriesShown: 80,
    entryTotal: 10_000_000,
  })
  assert.ok(plan)
  assert.equal(plan.limit, STUDIO_CONVERSATION_HISTORY_COMPLETION_MAX_ENTRIES)
  assert.equal(plan.boundedByCompletionCeiling, true)
})

function payloadWith(input: { workspaceId?: string; conversationId: string; entries: number; entryTotal?: number }) {
  return {
    workspace: { id: input.workspaceId ?? "cws_a", name: "A", rootDir: "C:/a" },
    selectedConversationId: input.conversationId,
    selectedConversationArchived: false,
    selectedPathRequested: true,
    conversationReport: {
      entries: Array.from({ length: input.entries }, (_, index) => ({ id: `e${Math.max(0, (input.entryTotal ?? input.entries) - input.entries) + index}` })),
      entryTotal: input.entryTotal ?? input.entries,
    },
    agentLoopHistory: [],
    sourceDecisionDiagnostics: [],
    startProvenance: null,
  } as unknown as Parameters<typeof applyStudioConversationHistoryCompletion>[0]
}

function completionOf(input: { workspaceId?: string; conversationId: string; entries: number }) {
  return {
    workspaceId: input.workspaceId ?? "cws_a",
    conversationId: input.conversationId,
    slice: {
      selectedConversationId: input.conversationId,
      selectedConversationArchived: false,
      conversationReport: {
        entries: Array.from({ length: input.entries }, (_, index) => ({ id: `e${index}` })),
        entryTotal: input.entries,
      },
      agentLoopHistory: [],
      sourceDecisionDiagnostics: [],
      startProvenance: null,
    },
  } as unknown as Parameters<typeof applyStudioConversationHistoryCompletion>[1]
}

test("a completed history is worn over the bounded payload it belongs to", () => {
  const applied = applyStudioConversationHistoryCompletion(
    payloadWith({ conversationId: "cwc_a", entries: 80, entryTotal: 2000 }),
    completionOf({ conversationId: "cwc_a", entries: 2000 }),
  )
  assert.equal(applied?.conversationReport.entries.length, 2000)
  // The Files panel state is the payload's, not the completion's: completing a
  // transcript must not reopen or close a file.
  assert.equal(applied?.selectedPathRequested, true)
})

test("a completion for another conversation or another project is refused", () => {
  const payload = payloadWith({ conversationId: "cwc_a", entries: 80, entryTotal: 2000 })
  assert.equal(
    applyStudioConversationHistoryCompletion(payload, completionOf({ conversationId: "cwc_b", entries: 2000 }))
      ?.conversationReport.entries.length,
    80,
  )
  assert.equal(
    applyStudioConversationHistoryCompletion(
      payload,
      completionOf({ workspaceId: "cws_other", conversationId: "cwc_a", entries: 2000 }),
    )?.conversationReport.entries.length,
    80,
  )
})

test("a completion never shortens what is already on screen", () => {
  // The thread grew while the completion was in flight, which is what a live run
  // does. Publishing the completion would drop the turns that arrived since.
  const applied = applyStudioConversationHistoryCompletion(
    payloadWith({ conversationId: "cwc_a", entries: 2100, entryTotal: 2100 }),
    completionOf({ conversationId: "cwc_a", entries: 2000 }),
  )
  assert.equal(applied?.conversationReport.entries.length, 2100)
})
