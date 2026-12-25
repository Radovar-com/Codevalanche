import assert from "node:assert/strict"
import test from "node:test"

import { createConversationImportRecordSchemas } from "../lib/desktop/conversation-import/conversationImportRecordSchemas.ts"
import {
  CONVERSATION_IMPORT_SOURCE_IDS,
  type ConversationImportConversationRecord,
  type ConversationImportRunSummary,
} from "../lib/desktop/conversation-import/conversationImportTypes.ts"

const { conversationRecord, runSummary } = createConversationImportRecordSchemas(CONVERSATION_IMPORT_SOURCE_IDS)

const run: ConversationImportRunSummary = {
  id: "run-1",
  sourceId: "codex",
  mode: "manual",
  startedAt: "2026-01-01T01:00:00Z",
  finishedAt: "2026-01-01T01:01:00Z",
  conversationsImported: 1,
  conversationsUpdated: 0,
  messagesImported: 2,
  error: null,
}

const mirror: ConversationImportConversationRecord = {
  sourceId: "codex",
  externalId: "source-1",
  workspaceId: "workspace-1",
  conversationId: "mirror-1",
  projectDir: null,
  importedExternalIds: ["message-1", "message-2"],
  updatedAt: "2026-01-01T01:01:00Z",
}

test("import records preserve v1 values with and without divergence metadata", () => {
  assert.deepEqual(runSummary.parse(run), run)
  assert.deepEqual(conversationRecord.parse(mirror), mirror)

  const fork = { ...run, mode: "autosync", conversationsForked: 1 }
  const tracking = { ...mirror, sourcePath: null, generation: 2, releasedConversationIds: ["previous-mirror"], identityVersion: 2 }
  assert.deepEqual(runSummary.parse(fork), fork)
  assert.deepEqual(conversationRecord.parse(tracking), tracking)

  // One ChatGPT conversation with a copy for each answer the person had open.
  const answers = { ...mirror, sourceId: "chatgpt-export", identityVersion: 2, branch: "message-3", branches: [{ ...mirror, conversationId: "mirror-2" }] }
  assert.deepEqual(conversationRecord.parse(answers), answers)
})

test("import records retain source vocabulary and reject invalid persisted fields", () => {
  assert.deepEqual(CONVERSATION_IMPORT_SOURCE_IDS, ["claude-code", "codex", "cursor", "chatgpt-export", "zcode"])
  for (const sourceId of CONVERSATION_IMPORT_SOURCE_IDS) {
    assert.equal(runSummary.parse({ ...run, sourceId }).sourceId, sourceId)
    assert.equal(conversationRecord.parse({ ...mirror, sourceId }).sourceId, sourceId)
  }
  assert.equal(runSummary.safeParse({ ...run, sourceId: "future-source" }).success, false)
  assert.equal(runSummary.safeParse({ ...run, conversationsForked: -1 }).success, false)
  assert.equal(conversationRecord.safeParse({ ...mirror, generation: 0 }).success, false)
  assert.equal(conversationRecord.safeParse({ ...mirror, identityVersion: 1 }).success, false)
})
