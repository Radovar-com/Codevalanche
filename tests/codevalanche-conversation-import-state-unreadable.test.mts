import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import test, { mock } from "node:test"

// A state file that exists but cannot be read right now (on Windows: a
// sharing violation from an antivirus or backup scan) is not an empty state.
const realFs = await import("node:fs/promises")
let busyPath: string | null = null
mock.module("node:fs/promises", {
  defaultExport: realFs.default,
  namedExports: {
    ...realFs,
    readFile: (async (file: unknown, ...rest: unknown[]) => {
      if (busyPath && String(file) === busyPath) {
        throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${busyPath}'`), { code: "EBUSY" })
      }
      return (realFs.readFile as (...args: unknown[]) => unknown)(file, ...rest)
    }) as typeof realFs.readFile,
  },
})
// Native workspace persistence requires an EXE; this run materializes nothing.
for (const [file, namedExports] of [
  ["workspaceConversations.ts", { createWorkspaceConversation: async () => assert.fail("no conversation is created"), listWorkspaceConversations: async () => [] }],
  ["workspaceConversationMessages.ts", { CodevalancheConversationMessagesVersionConflict: class extends Error {}, openWorkspaceConversationMessagesVersioned: async () => ({ version: "absent", read: async () => [] }), appendWorkspaceConversationMessages: async () => undefined, listWorkspaceConversationMessages: async () => [] }],
  ["workspaceStore.ts", { createCodevalancheWorkspace: async () => assert.fail("no workspace is created"), getCodevalancheWorkspace: async () => ({ id: "cws_imported" }) }],
] as const) mock.module(new URL(`../lib/codevalanche/workspace/${file}`, import.meta.url), { namedExports })
mock.module(new URL("../lib/codevalanche/workspace/workspaceAtomicWrite.ts", import.meta.url), {
  namedExports: { writeFileAtomic: async (file: string, contents: string) => realFs.writeFile(file, contents) },
})
mock.module(new URL("../lib/desktop/codevalancheDesktopSettingsLoader.ts", import.meta.url), {
  namedExports: { resolveCodevalancheDesktopSettingsPath: (env: NodeJS.ProcessEnv) => path.join(env.CODEVALANCHE_DESKTOP_USER_DATA_DIR!, "settings.json") },
})
const { runConversationImport } = await import("../compat/motor-node/conversation-import/conversationImportEngine.mts")
const { buildEmptyConversationImportState, loadConversationImportState, resolveConversationImportStatePath, saveConversationImportState } =
  await import("../lib/desktop/conversation-import/conversationImportStateStore.ts")

test("an import run during a transient read failure of the state file keeps every imported record", async t => {
  const root = await realFs.mkdtemp(path.join(os.tmpdir(), "codevalanche-import-state-busy-"))
  t.after(() => realFs.rm(root, { recursive: true, force: true }))
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
  const state = buildEmptyConversationImportState()
  state.autosync = { enabled: true, updatedAt: "2026-01-01T00:00:00.000Z" }
  state.sources["claude-code"] = { lastSyncAt: "2026-01-01T00:00:00.000Z" }
  state.workspaces["claude-code:general"] = "cws_imported"
  state.conversations["claude-code:ext_1"] = {
    sourceId: "claude-code", externalId: "ext_1", workspaceId: "cws_imported", conversationId: "conv_imported",
    projectDir: null, importedExternalIds: ["m1", "m2"], updatedAt: "2026-01-01T00:00:00.000Z",
  }
  await saveConversationImportState(state, env)

  busyPath = resolveConversationImportStatePath(env)
  const adapter = {
    sourceId: "claude-code" as const,
    detect: async () => ({ sourceId: "claude-code" as const, installed: true, available: true }),
    listConversations: async () => [],
  }
  try {
    await runConversationImport({ adapters: [adapter as never], mode: "autosync", env }).catch(() => undefined)
  } finally {
    busyPath = null
  }

  const after = await loadConversationImportState(env)
  // Losing these would re-import every conversation into new duplicate workspaces.
  assert.equal(after.workspaces["claude-code:general"], "cws_imported")
  assert.equal(after.conversations["claude-code:ext_1"]?.conversationId, "conv_imported")
  assert.equal(after.autosync.enabled, true)
})
