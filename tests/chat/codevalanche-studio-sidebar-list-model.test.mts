import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  buildCodevalancheStudioSidebarConversationList,
  SIDEBAR_VISIBLE_CONVERSATION_LIMIT,
} from "../../app/studio/_components/codevalancheStudioSidebarListModel.ts"
import type { CodevalancheWorkspaceConversationSummary } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"

function conversations(count: number): CodevalancheWorkspaceConversationSummary[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `conv-${index + 1}`,
    workspaceId: "cws_test",
    title: `Conversation ${index + 1}`,
    titleSource: "user",
    pinned: false,
    archived: false,
    createdAt: "2026-07-12T10:00:00.000Z",
    updatedAt: "2026-07-12T10:00:00.000Z",
    lastRunId: null,
    lastActivityId: null,
    lastActivityOrder: null,
    readAt: null,
    modelId: null,
    reasoningEffort: null,
    permissionMode: null,
    automationProvenance: null,
    archiveRecord: null,
    projectlessTaskBinding: null,
    deletedAt: null,
    forkedFromConversationId: null,
    forkedFromRunId: null,
    forkedFromMessageId: null,
    forkedAt: null,
  }))
}

test("the sidebar list builder supplies its own result type", () => {
  const model = new URL("../../app/studio/_components/codevalancheStudioSidebarListModel.ts", import.meta.url)
  const source = readFileSync(model, "utf8")
  assert.doesNotMatch(source, /type CodevalancheStudioSidebarConversationList\b/)
})

test("collapsed list slices to the limit and reports the hidden count", () => {
  const list = buildCodevalancheStudioSidebarConversationList({
    conversations: conversations(8),
    expanded: false,
    activeConversationId: "conv-2",
  })
  assert.equal(list.visible.length, SIDEBAR_VISIBLE_CONVERSATION_LIMIT)
  assert.equal(list.hiddenCount, 3)
  assert.equal(list.showToggle, true)
})

test("the active conversation is appended when it falls past the limit", () => {
  const list = buildCodevalancheStudioSidebarConversationList({
    conversations: conversations(8),
    expanded: false,
    activeConversationId: "conv-7",
  })
  assert.deepEqual(list.visible.map((conversation) => conversation.id).at(-1), "conv-7")
  assert.equal(list.visible.length, 6)
  assert.equal(list.hiddenCount, 2)
  assert.equal(list.showToggle, true)
})

test("exactly limit+1 with the active row last renders no toggle at all", () => {
  // Regression: this configuration used to render a stuck "Show less" button
  // while the collapsed list already showed all six conversations.
  const list = buildCodevalancheStudioSidebarConversationList({
    conversations: conversations(6),
    expanded: false,
    activeConversationId: "conv-6",
  })
  assert.equal(list.visible.length, 6)
  assert.equal(list.hiddenCount, 0)
  assert.equal(list.showToggle, false)
})

test("expanded lists show everything and offer Show less only past the limit", () => {
  const expandedPastLimit = buildCodevalancheStudioSidebarConversationList({
    conversations: conversations(6),
    expanded: true,
    activeConversationId: "conv-1",
  })
  assert.equal(expandedPastLimit.visible.length, 6)
  assert.equal(expandedPastLimit.hiddenCount, 0)
  assert.equal(expandedPastLimit.showToggle, true)

  const expandedUnderLimit = buildCodevalancheStudioSidebarConversationList({
    conversations: conversations(4),
    expanded: true,
    activeConversationId: "conv-1",
  })
  assert.equal(expandedUnderLimit.showToggle, false)
})

test("short lists never render the toggle", () => {
  const list = buildCodevalancheStudioSidebarConversationList({
    conversations: conversations(5),
    expanded: false,
    activeConversationId: "conv-5",
  })
  assert.equal(list.visible.length, 5)
  assert.equal(list.hiddenCount, 0)
  assert.equal(list.showToggle, false)
})
