/**
 * A subscription limit that is only close stops nothing, so it is not a message:
 * nothing is written into the conversation when a run ends near it, and rows an
 * older version saved are no longer shown. A reached limit keeps its message.
 */
import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheDesktopRateLimitNotice } from "../../app/studio/_components/containers/codevalancheDesktopRateLimitNotice.ts"
import type { CodevalancheWorkspaceConversationEntry } from "../../lib/codevalanche/workspace/workspaceSchemas.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { runAgentChatDesktopProtocolLifecycle } = await import("../../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts")
const { createStudioActiveRunRegistry } = await import("../../app/studio/_components/containers/useStudioRunController.ts")
const { projectCodevalancheStudioConversationReadModel } = await import("../../app/studio/_components/containers/codevalancheStudioConversationProjection.ts")
const { createInitialStudioState, studioReducer } = await import("../../app/studio/_state/studioReducer.ts")

const RESET = Math.floor(Date.now() / 1000) + 3 * 24 * 3600

async function finishedTurn(providerId: string, modelId: string, status: "allowed_warning" | "rejected") {
  let state = createInitialStudioState({ previewSession: null })
  const saved: { id: string; body: string }[] = [], toasts: string[] = [], outcomes: boolean[] = []
  const notice: CodevalancheDesktopRateLimitNotice = {
    message: "limit", signal: { providerId, providerLabel: providerId, status, resetsAtUnixSeconds: RESET, rateLimitType: "weekly", observedAtMs: Date.now() },
  }
  const nothing = () => {}
  await runAgentChatDesktopProtocolLifecycle({
    runContext: { workspaceId: "work", conversationId: "main", conversationKey: "work:main", selectedPath: null, projectContext: null },
    draft: { id: "draft-limit", conversationId: "main", body: "Hello", createdAt: new Date().toISOString(), attachments: [], modelId, reasoningEffort: null, mode: "chat" },
    activeRunKind: "native_full", workspaceRoot: "C:/fixture", workspaceName: "Fixture", activeStudioRunRegistry: createStudioActiveRunRegistry(),
    authoritySignal: new AbortController().signal, isModelAuthorityCurrent: () => true, isAgentRunContextCurrent: () => true,
    throwIfAgentRunContextStale: nothing, abortAgentRunIfContextStale: () => false, isAbortError: () => false,
    getConversationChatState: () => state.chat,
    dispatchChatActionForConversation: (_key: string, action: Parameters<typeof studioReducer>[1]) => { state = studioReducer(state, action) },
    clearSubmittedComposerDraft: nothing, clearSubmittedLocalChatAttachments: nothing, setDesktopAgentProjection: nothing,
    setError: nothing, setStudioFeedbackToast: (toast: { message: string }) => { toasts.push(toast.message) },
    checkpointLocalChatEntries: (entries: { id: string; body: string }[]) => { saved.push(...entries) },
    clearCheckpointLocalChatEntries: nothing, removeTransientLocalChatEntries: nothing, restoreSubmittedDraftToComposer: nothing,
    writeDesktopAgentRunId: nothing, refreshDesktopAgentRunHistory: nothing, notifyRunCompleted: nothing, notifyRunFailed: nothing,
    isCodexOrClaudeModel: () => true, routerRefresh: nothing, persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => true,
    readCodevalancheDesktopRateLimitNotice: async () => notice,
    reportRunOutcome: (_context: unknown, completed: boolean) => { outcomes.push(completed) },
    startExternalRun: async (options: { onRunStarted: (runId: string) => unknown }) => {
      await options.onRunStarted("run-limit")
      return { ok: true, runId: "run-limit", sendStream: true, finalText: "Done", projection: {
        runId: "run-limit", status: "finished", nativeRunStatus: "finished", nativeTerminalOutcome: "succeeded", timeline: [], assistantMessage: "Done" } }
    },
  } as never)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(outcomes, [true], "the run succeeded")
  assert.equal(toasts.includes("limit"), true, "the limit was read and told once")
  return [...state.chat.localEntries, ...saved].filter(entry => entry.id.includes("rate-limit"))
}

for (const [providerId, modelId] of [["anthropic-cli", "anthropic-cli:claude-sonnet-5-6"], ["codex", "codex:gpt-6-luna"]] as const) {
  test(`${providerId}: a turn that ends close to the limit writes nothing about it in the conversation`, async () => {
    assert.deepEqual(await finishedTurn(providerId, modelId, "allowed_warning"), [])
  })
  test(`${providerId}: a reached limit is still written, with its reset`, async () => {
    const written = await finishedTurn(providerId, modelId, "rejected")
    assert.equal(written.length, 2, "shown and saved")
    for (const entry of written) {
      assert.equal(entry.id, "desktop-rate-limit-reached-draft-limit")
      assert.match(entry.body, new RegExp(new Date(RESET * 1000).toISOString()))
    }
  })
}

const row = (id: string, body: string, kind: "user" | "agent" = "agent"): CodevalancheWorkspaceConversationEntry => ({
  id, kind, title: "Claude Code", body, createdAt: "2026-12-29T07:05:00.000Z", relatedId: null, status: "neutral",
  changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [],
})
const shown = (serverEntries: CodevalancheWorkspaceConversationEntry[], localEntries: unknown[] = []) =>
  projectCodevalancheStudioConversationReadModel({ serverEntries, localEntries: localEntries as never }).items
    .map(item => item.kind === "chat_turn" ? item.turn.id : item.entry.id)

test("a close limit saved by an older version is not shown when its conversation is reopened", () => {
  const body = "Claude Code is close to its weekly limit.\nResets at 2026-12-31T19:00:00.000Z.\nYou can keep working. Codevalanche only pauses if the limit is actually reached."
  const old = "Claude Code is close to its seven day limit. You can keep working; Codevalanche only pauses if the limit is actually reached."
  const local = { id: "desktop-rate-limit-approaching-b", role: "assistant", title: "Codex", body: body.replace("Claude Code", "OpenAI Codex"), createdAt: "2026-12-29T07:05:00.000Z", modelId: "codex:gpt-6-luna", runId: null, status: "done" }
  assert.deepEqual(shown([row("message:ask", "Hi", "user"), row("message:desktop-rate-limit-approaching-a", body), row("message:desktop-rate-limit-approaching-c", old)], [local]), ["message:ask"])
})

test("an answer that uses the same words, and a reached limit under either name, stay", () => {
  const reached = "Claude Code stopped because its weekly limit was reached."
  const kept = [row("message:answer", "Claude Code is close to its weekly limit."), row("message:desktop-rate-limit-approaching-a", reached), row("message:desktop-rate-limit-reached-b", reached)]
  assert.deepEqual(shown(kept), kept.map(entry => entry.id))
})
