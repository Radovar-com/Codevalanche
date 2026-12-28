import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheStudioPromptTimelineItems,
  buildPromptTimelinePreview,
  PROMPT_TIMELINE_MIN_PROMPTS,
} from "../../app/studio/_components/codevalancheStudioPromptTimelineModel.ts"
import type { CodevalancheWorkspaceConversationEntry } from "../../lib/codevalanche/workspace/workspaceSchemas.ts"
import type { StudioChatLocalEntry } from "../../app/studio/_state/studioReducer.ts"

function buildServerEntry(
  overrides: Partial<CodevalancheWorkspaceConversationEntry>,
): CodevalancheWorkspaceConversationEntry {
  return {
    id: "message:m-default",
    kind: "user",
    title: "Prompt",
    body: "Prompt body",
    createdAt: "2026-07-12T10:00:00.000Z",
    relatedId: null,
    status: null,
    ...overrides,
  } as unknown as CodevalancheWorkspaceConversationEntry
}

function buildLocalEntry(overrides: Partial<StudioChatLocalEntry>): StudioChatLocalEntry {
  return {
    id: "local-default",
    role: "user",
    title: "Prompt",
    body: "Prompt body",
    createdAt: "2026-07-12T10:00:00.000Z",
    modelId: "auto",
    runId: null,
    status: "done",
    ...overrides,
  } as unknown as StudioChatLocalEntry
}

test("timeline items cover every visible chat turn, both roles, in transcript order", () => {
  const items = buildCodevalancheStudioPromptTimelineItems({
    serverEntries: [
      buildServerEntry({ id: "message:m1", title: "First ask", body: "Build the sidebar", createdAt: "2026-07-12T10:00:00.000Z" }),
      buildServerEntry({ id: "message:a1", kind: "agent", title: "Answer", body: "Done", createdAt: "2026-07-12T10:01:00.000Z" }),
      buildServerEntry({ id: "message:m2", title: "Second ask", body: "Now fix the tests", createdAt: "2026-07-12T10:02:00.000Z" }),
      buildServerEntry({ id: "message:i1", title: "Context compacted", body: "internal", createdAt: "2026-07-12T10:03:00.000Z" }),
      buildServerEntry({ id: "message:m3", title: "Third ask", body: "Ship it", createdAt: "2026-07-12T10:04:00.000Z" }),
    ],
    localEntries: [],
  })

  // The agent's answer is a destination too: it is exactly the thing a reader
  // scrolls back to find, and a rail that skipped it indexed half a conversation.
  assert.deepEqual(items.map((item) => item.id), ["message:m1", "message:a1", "message:m2", "message:m3"])
  assert.deepEqual(items.map((item) => item.role), ["user", "assistant", "user", "user"])
  // Ordinals count within a role, because that is what the DOM fallback
  // resolves against: the Nth `studio-chat-message-<role>` article.
  assert.deepEqual(items.map((item) => item.roleOrdinal), [0, 0, 1, 2])
  assert.equal(items[0]?.preview, "Build the sidebar")
  assert.equal(items[0]?.title, "First ask")
  // The internal ledger entry is still not a destination.
  assert.equal(items.some((item) => item.id === "message:i1"), false)
})

test("an optimistic local prompt gets a tick and merges once the server echoes it", () => {
  const serverEntries = [
    buildServerEntry({ id: "message:m1", title: "Server prompt", createdAt: "2026-07-12T10:00:00.000Z" }),
  ]
  const pendingOnly = buildCodevalancheStudioPromptTimelineItems({
    serverEntries,
    localEntries: [
      buildLocalEntry({ id: "pending-1", title: "Fresh prompt", body: "Just typed", createdAt: "2026-07-12T10:05:00.000Z" }),
    ],
  })
  assert.deepEqual(pendingOnly.map((item) => item.id), ["message:m1", "pending-1"])

  const echoed = buildCodevalancheStudioPromptTimelineItems({
    serverEntries,
    localEntries: [
      buildLocalEntry({ id: "m1", title: "Server prompt", body: "Prompt body", createdAt: "2026-07-12T10:00:00.000Z" }),
    ],
  })
  assert.deepEqual(echoed.map((item) => item.id), ["message:m1"])
})

test("assistant turns get ticks; internal local entries still do not", () => {
  const items = buildCodevalancheStudioPromptTimelineItems({
    serverEntries: [],
    localEntries: [
      buildLocalEntry({ id: "u1", body: "User ask" }),
      buildLocalEntry({ id: "a1", role: "assistant", body: "Assistant reply" }),
      buildLocalEntry({ id: "i1", title: "AI usage recorded", body: "internal" }),
    ],
  })
  assert.deepEqual(items.map((item) => item.id), ["u1", "a1"])
  assert.deepEqual(items.map((item) => item.role), ["user", "assistant"])
  // Hidden ledger rows are not conversation turns and never become destinations;
  // that filtering stays where it belongs, in the projection.
  assert.equal(items.some((item) => item.id === "i1"), false)
})

test("a merge line reads as its sentence, and a message that only woke the conversation has no tick", () => {
  const items = buildCodevalancheStudioPromptTimelineItems({
    serverEntries: [
      buildServerEntry({ id: "message:agent-coordination:missions:1", kind: "agent", title: "", createdAt: "2026-07-12T10:00:00.000Z",
        body: 'From Menu (cwc_ab12), run run_7:\n\n[codevalanche:missions.merged] {"branch":"menu","target":"main","files":[]}' }),
      buildServerEntry({ id: "message:w1", title: "", createdAt: "2026-07-12T10:01:00.000Z",
        body: 'Codevalanche: a message from the conversation "Menu" (codevalanche://conversation/cwc_ab12)\nThis message is from the app, not the owner.' }),
      buildServerEntry({ id: "message:a1", kind: "agent", title: "", body: "See [Menu](#agent-cwc_ab12)", createdAt: "2026-07-12T10:02:00.000Z" }),
    ],
    localEntries: [],
  })
  assert.deepEqual(items.map(({ title, preview }) => [title, preview]), [
    ["Menu", "Menu: branch menu was merged into main"],
    ["See Menu", "See Menu"],
  ])
})

test("previews collapse whitespace and truncate with an ellipsis", () => {
  assert.equal(buildPromptTimelinePreview("  a\n\n  b\tc  ", 180), "a b c")
  const long = "x".repeat(400)
  const preview = buildPromptTimelinePreview(long, 180)
  assert.equal(preview.length, 180)
  assert.equal(preview.endsWith("…"), true)
  assert.equal(PROMPT_TIMELINE_MIN_PROMPTS, 2)
})

test("the timeline preserves ambiguous ledger text instead of asserting a successful merge or delivery", () => {
  const header = "From Menu (cwc_ab12), run none:\n\n"
  const merge = '[codevalanche:missions.merged] {"branch":"menu","target":"main","files":["one",7]}'
  const example = '{"origin":"projects_outcome","text":"please review this example"}'
  const items = buildCodevalancheStudioPromptTimelineItems({
    serverEntries: [
      buildServerEntry({ id: "message:agent-coordination:missions:1", kind: "agent", title: "", body: header + merge }),
      buildServerEntry({ id: "message:example", title: "", body: example, createdAt: "2026-07-12T10:01:00.000Z" }),
    ],
    localEntries: [],
  })
  assert.equal(items.length, 2)
  assert.match(items[0]!.preview, /"one",7/u)
  assert.match(items[1]!.preview, /please review this example/u)
})

test("the timeline shows the restored file and one historical outcome from stored rows", () => {
  const items = buildCodevalancheStudioPromptTimelineItems({
    serverEntries: [
      buildServerEntry({ id: "message:fork-copy-2-4", kind: "agent", title: "",
        body: 'From Menu (cwc_ab12), run none:\n\n[codevalanche:missions.fileRestored] {"path":"docs/guide.md","turn":3,"undo":"revision"}' }),
      buildServerEntry({ id: "message:result", title: "", createdAt: "2026-07-12T10:01:00.000Z",
        body: '{"origin":"projects_outcome","eventId":"a","threadId":"t","outcome":"completed","result":{"kind":"available","resultRef":"r"}}' }),
    ],
    localEntries: [],
  })
  assert.equal(items[0]!.title, "Menu")
  assert.match(items[0]!.preview, /docs\/guide\.md/u)
  assert.match(items[0]!.preview, /3/u)
  assert.equal(items[1]!.preview, "Finished: 1. Their answers are above.")
})
