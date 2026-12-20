import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  appendWorkspaceConversationMessages,
  listAllWorkspaceConversationMessages,
  listWorkspaceConversationMessages,
} from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import {
  createWorkspaceConversation,
  listWorkspaceConversations,
  updateWorkspaceConversation,
} from "../../lib/codevalanche/workspace/workspaceConversations.ts"
import { createDefaultCodevalancheDesktopArchiveSettings } from "../../lib/desktop/settings/codevalancheDesktopArchiveSettings.ts"
import { createCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"
import { registerRepositoryImportResolution, withEnv } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

// R14 / REL-02. History is preserved: one workspace-wide 1,000-row ledger used to
// evict whole conversations once a project held more than ten 100-message
// imports. The native atomic writer runs here; the histories are false and are
// written through the live conversation message store.
async function withFalseWorkspaceRoot<T>(run: () => Promise<T>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "r14-history-"))
  try {
    return await withEnv({
      CODEVALANCHE_WORKSPACE_ROOT: path.join(root, "workspaces"),
      CODEVALANCHE_WORKSPACE_GIT_INIT: "0",
      CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(root, "user-data"),
    }, run)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

async function importFalseHistories(count: number) {
  const workspace = await createCodevalancheWorkspace({ name: "R14 histories", templateId: "general_code_project" })
  const conversationIds: string[] = []
  for (let conversationIndex = 0; conversationIndex < count; conversationIndex++) {
    const conversation = await createWorkspaceConversation({ workspaceId: workspace.id, title: `History ${conversationIndex}` })
    await appendWorkspaceConversationMessages({
      workspaceId: workspace.id,
      conversationId: conversation.id,
      messages: Array.from({ length: 100 }, (_, index) => ({
        id: `${conversation.id}-message-${index}`,
        conversationId: conversation.id,
        role: index % 2 ? "assistant" as const : "user" as const,
        title: "False",
        body: `False history ${conversationIndex} message ${index}`,
        createdAt: new Date(Date.UTC(2026, 8, conversationIndex + 1, 0, index)).toISOString(),
      })),
    })
    conversationIds.push(conversation.id)
  }
  return { workspaceId: workspace.id, conversationIds }
}

async function assertEveryHistoryIntact(input: { workspaceId: string; conversationIds: string[] }) {
  const summaries = await listWorkspaceConversations({ workspaceId: input.workspaceId, archived: "include" })
  for (const [index, conversationId] of input.conversationIds.entries()) {
    assert.ok(summaries.some((conversation) => conversation.id === conversationId))
    const messages = await listWorkspaceConversationMessages({ workspaceId: input.workspaceId, conversationId })
    assert.equal(messages.length, 100, `conversation ${index} kept ${messages.length}/100: another conversation cannot evict it`)
    assert.deepEqual(
      messages.map((message) => message.body),
      Array.from({ length: 100 }, (_, message) => `False history ${index} message ${message}`),
    )
  }
  const all = await listAllWorkspaceConversationMessages({ workspaceId: input.workspaceId })
  assert.equal(all.length, input.conversationIds.length * 100)
}

test("REL-02 control: nine stored 100-message histories stay intact", async () => {
  await withFalseWorkspaceRoot(async () => {
    await assertEveryHistoryIntact(await importFalseHistories(9))
  })
})

test("REL-02: eleven stored 100-message histories keep all 1,100 rows and every conversation", async () => {
  await withFalseWorkspaceRoot(async () => {
    await assertEveryHistoryIntact(await importFalseHistories(11))
  })
})

test("REL-02: conversation A keeps its history while conversation B grows past the old workspace bound", async () => {
  await withFalseWorkspaceRoot(async () => {
    const workspace = await createCodevalancheWorkspace({ name: "R14 eviction", templateId: "general_code_project" })
    const a = await createWorkspaceConversation({ workspaceId: workspace.id, title: "A" })
    const b = await createWorkspaceConversation({ workspaceId: workspace.id, title: "B" })
    const write = (conversationId: string, from: number, count: number) => appendWorkspaceConversationMessages({
      workspaceId: workspace.id,
      conversationId,
      messages: Array.from({ length: count }, (_, offset) => ({
        id: `${conversationId}-${from + offset}`,
        conversationId,
        role: (from + offset) % 2 ? "assistant" as const : "user" as const,
        title: "False",
        body: `${conversationId} body ${from + offset}`,
        createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, from + offset)).toISOString(),
      })),
    })
    await write(a.id, 0, 40)
    for (let from = 0; from < 1_050; from += 150) await write(b.id, from, 150)
    const kept = await listWorkspaceConversationMessages({ workspaceId: workspace.id, conversationId: a.id })
    const grown = await listWorkspaceConversationMessages({ workspaceId: workspace.id, conversationId: b.id })
    assert.deepEqual(kept.map((message) => message.id), Array.from({ length: 40 }, (_, index) => `${a.id}-${index}`),
      "conversation B cannot evict conversation A")
    assert.equal(grown.length, 1_050)
  })
})

test("archive is a conversation flag: archiving and restoring keep every stored message byte", async () => {
  await withFalseWorkspaceRoot(async () => {
    // The owner's existing authority: auto-archive stays off unless enabled.
    assert.equal(createDefaultCodevalancheDesktopArchiveSettings().autoArchiveInactiveConversations, false)
    const workspace = await createCodevalancheWorkspace({ name: "R14 archive", templateId: "general_code_project" })
    const conversation = await createWorkspaceConversation({ workspaceId: workspace.id, title: "Archived later" })
    await appendWorkspaceConversationMessages({
      workspaceId: workspace.id,
      conversationId: conversation.id,
      messages: Array.from({ length: 30 }, (_, index) => ({
        id: `kept-${index}`, conversationId: conversation.id, role: index % 2 ? "assistant" as const : "user" as const,
        title: "False", body: `kept ${index}`, createdAt: new Date(Date.UTC(2026, 8, 1, 0, 0, index)).toISOString(),
      })),
    })
    const read = async () => JSON.stringify(await listWorkspaceConversationMessages({ workspaceId: workspace.id, conversationId: conversation.id }))
    const before = await read()
    // The same mutation the auto-archive beat applies.
    await updateWorkspaceConversation({
      workspaceId: workspace.id, conversationId: conversation.id, archived: true,
      archiveReason: "auto_inactive", archiveInactiveDays: 30,
    })
    const archived = (await listWorkspaceConversations({ workspaceId: workspace.id, archived: "include" }))
      .find((summary) => summary.id === conversation.id)
    assert.equal(archived?.archived, true)
    assert.equal(await read(), before)
    await updateWorkspaceConversation({ workspaceId: workspace.id, conversationId: conversation.id, archived: false })
    assert.equal(await read(), before)
    assert.equal(JSON.parse(before).length, 30)
  })
})
