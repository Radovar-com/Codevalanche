import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"
import { runInNewContext } from "node:vm"

import { sliceSourceFunction } from "../helpers/agentChatContainerSources.mts"

test("branch action requires current model authority and carries its conversation binding", async () => {
  const file = "app/studio/_components/containers/agentChatConversationActions.ts"
  const source = readFileSync(path.resolve(file), "utf8")
  const handlerSource = sliceSourceFunction(source, "handleBranchChatMessage")
  const sharedNodeModules = process.env.CODEVALANCHE_SHARED_NODE_MODULES || path.resolve("node_modules")
  const ts = createRequire(path.join(sharedNodeModules, "package.json"))("typescript") as typeof import("typescript")
  const compiled = ts.transpileModule(`${handlerSource}\nhandleBranchChatMessage;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  let ticket: { modelAuthorityIdentity: string } | null = null
  let captured: Record<string, unknown> | null = null
  let mayLeave = false
  const branch = runInNewContext(compiled, {
    captureCurrentModelAuthorityTicket: () => ticket,
    submitAgentChatBranchPrompt: async (request: Record<string, unknown>) => { captured = request },
    input: { selectedWorkspace: { id: "workspace-a" }, conversationId: "conversation-a", composerDraftStorageSubject: {}, setError() {} },
    chat: { selectedChatModelId: "codex:model-a" },
    selectedChatModelIntelligence: "medium",
    getActiveComposerDraftWorkspaceRevision: () => "revision-a",
    studioT: (key: string) => key,
    mayLeaveStudioConversation: () => mayLeave,
    setChatLifecycleAction() {},
    isModelAuthorityTicketCurrent: () => true,
    setStudioFeedbackToast() {},
    writeStoredComposerDraftState() {},
    buildStudioChatComposerDraft() {},
    buildStudioChatAttachmentBatchId: () => "batch-a",
    workspaceRevisionRef: { current: "revision-a" },
    buildCodevalancheWorkspaceRevisionToken: () => "revision-a",
    buildBranchConversationTitle() {},
    buildAgentChatBranchPromptDraft() {},
    buildStudioConversationHref() {},
    router: { push() {}, refresh() {} },
  }) as (input: { messageId: string; body: string; run: null }) => Promise<void>
  const message = { messageId: "message-a", body: "Branch here", run: null }
  await branch(message)
  assert.equal(captured, null, "no authority means no fork request")
  ticket = { modelAuthorityIdentity: "authority-a" }
  await branch(message)
  assert.equal(captured, null, "unfinished work is asked about before a fork is made")
  mayLeave = true
  await branch(message)
  assert.equal(captured?.selectedWorkspaceId, "workspace-a")
  assert.equal(captured?.conversationId, "conversation-a")
  assert.equal(captured?.selectedChatModelId, "codex:model-a")
  assert.equal(captured?.workspaceRevision, "revision-a")
})
