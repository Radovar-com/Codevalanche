import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"

import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"

const { materializeAgentChatDraftConversationForSubmit } = await import("../../app/studio/_components/containers/agentChatDraftConversationMaterialization.ts")
const { buildStudioChatComposerDraft } = await import("../../app/studio/_components/containers/studioComposerDraftStorage.ts")
const { withCodevalancheStudioProjectFolders, writeCodevalancheStudioProjectFolders, readCodevalancheStudioProjectFolders } = await import("../../app/studio/_components/codevalancheStudioProjectFolders.ts")

function openWindow() {
  const rows = new Map<string, string>()
  const localStorage = { getItem: (key: string) => rows.get(key) ?? null, setItem: (key: string, value: string) => { rows.set(key, value) } }
  Object.defineProperty(globalThis, "window", { configurable: true, value: Object.assign(new EventTarget(), { localStorage }) })
}

async function send(executionContext: object) {
  const draft: { body: string; executionContext?: never } = { body: "Synthetic prompt" }
  const fixture = createAgentChatSubmitFixture({
    entry: {
      composerDraftRef: { current: draft as never },
      patchActiveComposerDraft: (patch: object) => { Object.assign(draft, patch) },
    },
  })
  await fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null, { executionContext } as never)
  return draft.executionContext
}

test("a folder taken out of the project no longer goes with a conversation that never chose its own", async t => {
  t.after(() => { Reflect.deleteProperty(globalThis, "window") })
  openWindow()
  writeCodevalancheStudioProjectFolders("ws", ["C:/extra", "C:/secret"])
  const own = await send(withCodevalancheStudioProjectFolders(undefined, readCodevalancheStudioProjectFolders("ws"))!)
  writeCodevalancheStudioProjectFolders("ws", ["C:/extra"])
  const next = withCodevalancheStudioProjectFolders(own, readCodevalancheStudioProjectFolders("ws"))
  assert.deepEqual(next?.additionalFolderPaths, ["C:/extra"])
})

test("folders chosen in the conversation are still recorded as its own", async t => {
  t.after(() => { Reflect.deleteProperty(globalThis, "window") })
  openWindow()
  writeCodevalancheStudioProjectFolders("ws", ["C:/extra"])
  const chosen = { additionalFolderPaths: ["C:/extra", "D:/mine"], environment: null }
  assert.deepEqual(await send(chosen), chosen)
  const none = { additionalFolderPaths: [], environment: null }
  assert.deepEqual(await send(none), none, "choosing no folders at all is a choice")
})

/** Sends the first message of a New task and returns the folders the new conversation keeps as its own. */
async function firstMessage(sent: string[], chosen?: string[]) {
  const context = (additionalFolderPaths: string[]) => ({ additionalFolderPaths, environment: null })
  let kept: unknown = "nothing stored"
  const composer = buildStudioChatComposerDraft({ body: "Check", references: [], attachments: [], attachmentBatchId: "batch",
    workspaceRevision: "", modelId: "codex:fixture", reasoningEffort: null, mode: "write", ...(chosen ? { executionContext: context(chosen) } : {}) })
  const result = await materializeAgentChatDraftConversationForSubmit({
    draft: { id: "draft", conversationId: "draft-new", body: "Check", createdAt: "2026-12-01T00:00:00.000Z", attachments: [],
      modelId: "codex:fixture", reasoningEffort: null, mode: "write", executionContext: context(sent) } as never,
    workspaceId: "ws", workspaceRootDir: "C:/main", currentAttachmentBatchId: "batch",
    fetchImpl: (async () => Response.json({ conversation: { id: "conv-1", workspaceId: "ws" } })) as typeof fetch,
    getActiveRunContext: () => ({ workspaceId: "ws", conversationId: "draft-new", conversationKey: "ws:draft-new", selectedPath: null, projectContext: null }) as never,
    buildComposerDraftFromCurrentChat: patch => ({ ...composer, ...patch }) as never,
    writeStoredComposerDraftState: (_, __, draft) => { kept = draft.executionContext?.additionalFolderPaths },
    dispatchDraftConversationPromptCleared: () => {}, patchActiveComposerDraft: () => {}, clearDraftConversationComposerState: () => {},
    setError: message => { if (message) assert.fail(String(message)) },
  })
  assert.deepEqual(result?.draft.executionContext?.additionalFolderPaths, sent, "the message itself still runs with every folder")
  return kept
}

test("the first message of a New task leaves the new conversation following the project's folders", async t => {
  t.after(() => { Reflect.deleteProperty(globalThis, "window") })
  openWindow()
  writeCodevalancheStudioProjectFolders("ws", ["C:/extra", "C:/secret"])
  assert.equal(await firstMessage(["C:/extra", "C:/secret"]), undefined)
  assert.deepEqual(await firstMessage(["D:/mine"], ["D:/mine"]), ["D:/mine"], "folders chosen in the task stay its own")
})
