import assert from "node:assert/strict"
import test from "node:test"

import {
  normalizeStoredComposerDraft,
  normalizeStoredQueuedPrompts,
  readStoredComposerDraftState,
  writeStoredComposerDraftState,
} from "../../app/studio/_components/containers/studioComposerDraftStorage.ts"
import { buildAgentChatQueuedPromptDraft } from "../../app/studio/_components/containers/agentChatQueuedPromptOperations.ts"

test("restored active and queued drafts preserve valid request modes", () => {
  for (const mode of ["chat", "plan", "write", "evaluate"] as const) {
    const restored = normalizeStoredComposerDraft({
      id: "draft_mode_parity",
      body: "Keep Codevalanche draft ownership",
      mode,
    }, "workspace_revision_current")

    assert.ok(restored)
    assert.equal(restored.mode, mode)

    const [queued] = normalizeStoredQueuedPrompts([{
      id: "queued_mode_parity",
      body: "Keep Codevalanche queue ownership",
      mode,
    }], "workspace_revision_current")
    assert.ok(queued)
    assert.equal(queued.mode, mode)
  }
})

test("stored composer drafts round-trip plan mode and malformed modes fall back to chat", () => {
  const storage = createMemoryStorage()
  const previousWindow = (globalThis as { window?: Window }).window
  Object.assign(globalThis, { window: { localStorage: storage } })
  try {
    const subject = { tenantId: "tenant-1", userId: "user-1" }
    writeStoredComposerDraftState(subject, "workspace-1", "conversation-1", {
      id: "draft-plan",
      body: "Keep the plan intent",
      createdAt: "2026-08-02T00:00:00.000Z",
      updatedAt: "2026-08-02T00:00:00.000Z",
      workspaceRevision: "rev-1",
      attachments: [],
      attachmentBatchId: "batch-1",
      modelId: "openai:gpt-5.5",
      reasoningEffort: "high",
      mode: "plan",
    })

    assert.equal(
      readStoredComposerDraftState(subject, "workspace-1", "conversation-1", "rev-current")?.mode,
      "plan",
    )

    for (const mode of ["full", null, "", "unknown"]) {
      assert.equal(
        normalizeStoredComposerDraft({ id: "malformed-mode", body: "fallback", mode }, "rev-current")?.mode,
        "chat",
      )
    }
  } finally {
    if (previousWindow === undefined) Reflect.deleteProperty(globalThis, "window")
    else Object.assign(globalThis, { window: previousWindow })
  }
})

test("fresh queued drafts preserve the explicit request mode", () => {
  const queuedDraft = buildAgentChatQueuedPromptDraft({
    id: "queued_permission_parity",
    conversationId: "conversation_permission_parity",
    body: "Keep Codevalanche permission authority",
    createdAt: "2026-07-16T00:00:00.000Z",
    workspaceRevision: "workspace_revision_old",
    modelId: "codex:gpt-5.5",
    reasoningEffort: "high",
    mode: "plan",
  })

  assert.equal(queuedDraft.mode, "plan")
  assert.equal(queuedDraft.workspaceRevision, "workspace_revision_old")
})

function createMemoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() {
      return values.size
    },
    clear() {
      values.clear()
    },
    getItem(key) {
      return values.get(key) ?? null
    },
    key(index) {
      return [...values.keys()][index] ?? null
    },
    removeItem(key) {
      values.delete(key)
    },
    setItem(key, value) {
      values.set(key, String(value))
    },
  }
}
