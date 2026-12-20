import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { mock } from "node:test"

import type {
  ConversationImportSourceAdapter,
  ExternalConversation,
} from "../../lib/desktop/conversation-import/conversationImportTypes.ts"

// Isolate native workspace persistence; exercise the real import engine and
// state-store schema/read/write path without needing a native kernel binary.
const conversations = new Map<string, { id: string; title: string }>()
const messages = new Map<string, { id: string; body: string }[]>()
let failNextAppend = false

mock.module("../../lib/codevalanche/workspace/workspaceStore.ts", {
  namedExports: {
    createCodevalancheWorkspace: async () => ({ id: "import-workspace" }),
    getCodevalancheWorkspace: async (id: string) => ({ id }),
  },
})
mock.module("../../lib/codevalanche/workspace/workspaceConversations.ts", {
  namedExports: {
    createWorkspaceConversation: async (input: { idempotencyKey: string; title: string }) => {
      const id = createHash("sha256").update(input.idempotencyKey).digest("hex")
      const existing = conversations.get(id)
      if (existing) return existing
      const conversation = { id, title: input.title }
      conversations.set(id, conversation)
      return conversation
    },
    listWorkspaceConversations: async () => [...conversations.values()],
  },
})
mock.module("../../lib/codevalanche/workspace/workspaceConversationMessages.ts", {
  namedExports: {
    CodevalancheConversationMessagesVersionConflict: class extends Error {}, openWorkspaceConversationMessagesVersioned: async () => ({ version: "absent", read: async () => [] }), appendWorkspaceConversationMessages: async (input: {
      conversationId: string
      messages: { id: string; body: string }[]
    }) => {
      if (failNextAppend && input.messages.some((message) => message.body === "retry this turn")) {
        failNextAppend = false
        throw new Error("temporary workspace write failure")
      }
      const rows = new Map((messages.get(input.conversationId) ?? []).map((message) => [message.id, message]))
      for (const message of input.messages) rows.set(message.id, message)
      messages.set(input.conversationId, [...rows.values()])
      return input.messages
    },
    listWorkspaceConversationMessages: async (input: { conversationId: string }) =>
      messages.get(input.conversationId) ?? [],
  },
})
mock.module("../../lib/desktop/codevalancheDesktopSettingsLoader.ts", {
  namedExports: {
    resolveCodevalancheDesktopSettingsPath: (env: NodeJS.ProcessEnv) => env.CODEVALANCHE_DESKTOP_SETTINGS_PATH,
  },
})
mock.module("../../lib/codevalanche/workspace/workspaceAtomicWrite.ts", {
  namedExports: { writeFileAtomic: fs.writeFile },
})

const { runConversationImport } = await import("../../compat/motor-node/conversation-import/conversationImportEngine.mts")
const {
  buildEmptyConversationImportState,
  loadConversationImportState,
  saveConversationImportState,
} = await import("../../lib/desktop/conversation-import/conversationImportStateStore.ts")

for (const initialCursor of [null, "2026-01-01T00:00:00.000Z"]) {
  test(`failed materialization remains retryable with ${initialCursor ? "an existing" : "no"} scan cursor`, async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "astra7-import-retry-"))
    const env = { CODEVALANCHE_DESKTOP_SETTINGS_PATH: path.join(directory, "settings.json") }
    conversations.clear()
    messages.clear()
    failNextAppend = true
    try {
      if (initialCursor) {
        const state = buildEmptyConversationImportState()
        state.sources.codex = { lastSyncAt: initialCursor }
        await saveConversationImportState(state, env)
      }
      const fileMtimeMs = Date.parse("2026-01-02T00:00:00.000Z")
      const sourceConversations: ExternalConversation[] = ["healthy", "retry"].map((id) => ({
        sourceId: "codex",
        externalId: id,
        title: id,
        projectDir: null,
        createdAt: new Date(fileMtimeMs).toISOString(),
        updatedAt: new Date(fileMtimeMs).toISOString(),
        messages: [{
          externalId: `${id}-turn`,
          role: "user",
          text: id === "retry" ? "retry this turn" : "healthy turn",
          createdAt: new Date(fileMtimeMs).toISOString(),
        }],
      }))
      const scanCursors: (number | undefined)[] = []
      const adapter: ConversationImportSourceAdapter = {
        sourceId: "codex",
        label: "Codex",
        detect: async () => ({
          sourceId: "codex", label: "Codex", installed: true, available: true,
          unavailableReason: null, conversationCount: 2, storagePath: null,
        }),
        listConversations: async (options) => {
          scanCursors.push(options?.sinceMs)
          return options?.sinceMs === undefined || fileMtimeMs >= options.sinceMs ? sourceConversations : []
        },
        watchPaths: () => [],
      }

      const [failed] = await runConversationImport({ adapters: [adapter], mode: "manual", env })
      assert.match(failed.error ?? "", /temporary workspace write failure/)
      assert.equal(failed.conversationsImported, 1, "successful conversations should still be recorded")

      const [retried] = await runConversationImport({ adapters: [adapter], mode: "manual", env })
      assert.equal(retried.messagesImported, 1, "an unchanged failed file must be read again on retry")
      assert.equal(retried.conversationsImported, 1)
      assert.equal(retried.error, null)
      assert.equal(scanCursors[1], scanCursors[0], "a partial failure must retain the previous scan cursor")
      const recovered = await loadConversationImportState(env)
      assert.equal(Object.keys(recovered.conversations).length, 2)
      assert.equal(recovered.sources.codex?.lastSyncAt, retried.startedAt, "a successful retry advances the cursor")
      assert.equal([...messages.values()].flat().length, 2)

      const [repeated] = await runConversationImport({ adapters: [adapter], mode: "manual", env })
      assert.equal(repeated.messagesImported, 0)
      assert.equal(repeated.conversationsImported, 0)
      assert.equal([...messages.values()].flat().length, 2)
    } finally {
      await fs.rm(directory, { recursive: true, force: true })
    }
  })
}
