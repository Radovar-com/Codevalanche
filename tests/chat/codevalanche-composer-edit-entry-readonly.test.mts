import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import test from "node:test"
import ts from "typescript"
import { composerFixture, queuedRow } from "../_helpers/a02ComposerControllerHarness.mts"
import { sliceSourceStatement } from "../helpers/agentChatContainerSources.mts"
const { createAgentChatSubmitEntryActions } = await import("../../app/studio/_components/containers/agentChatSubmitEntryActions.ts")
function entry(f: ReturnType<typeof composerFixture>, readonly = false) {
  const sent: string[] = []
  const ports: any = {
    input: { conversationId: "A", setError: (error: unknown) => f.errors.push(error), readOnlyReason: readonly ? "archived" : null },
    selectedHarnessId: "codex", nativePermission: f.input.nativePermission, permissionDiscovery: { isPolicyCurrent: () => true },
    captureCurrentModelAuthorityTicket: () => ({}), isModelAuthorityTicketCurrent: () => true,
    materializingDraftsRef: { current: new Map() }, activeConversationKey: "workspace:A", chatInputRef: { current: null }, chat: f.chat,
    queueFollowUpForMaterializingConversation: async () => "accepted", isSubmittingRef: { current: new Map() },
    annotationChips: { chips: [] }, submitAnnotatedComposerTurn: async () => "accepted",
    agentChatRunActivity: { isRunning: true }, dispatch: f.input.dispatch, patchActiveComposerDraft() {},
    pendingSteerAttemptRef: { current: new Map() }, steerRunningAgent: async () => { sent.push("steer"); return "delivered" }, setStudioFeedbackToast() {},
    followUpCapability: { effectiveBehavior: "steer", steerSupported: true }, activeStudioRunRegistry: { getServerRunId: () => "run-A" }, desktopAgentProjection: { runId: "run-A" },
    readQueuedPrompts: () => f.rows.current, queueHandOverChainRef: { current: new Map() }, failedSendRetryMarkersRef: { current: { peek: () => null, take: () => null } },
    resolveChatModelSelectionForSubmit: () => ({ chat: f.chat, selectedChatModel: f.input.selectedChatModel }),
    getActiveComposerDraftWorkspaceRevision: () => "revision-a", composerDraftRef: { current: null },
    queueFollowUpPrompt: async () => { sent.push("queue"); return await f.render().handleQueueAgentPrompt(null) === true ? "accepted" : "refused" },
    primeSubmittedTurnAutoFollow() {}, submitDraftAfterPermission: async () => { sent.push("run"); return true }, cancelSubmittedTurnAutoFollow() {},
    isEditingQueuedPrompt: () => f.render().isEditingQueuedPrompt(),
  }
  return { sent, actions: createAgentChatSubmitEntryActions(ports) }
}
test("B-COMP-01: ordinary Send on a queued edit goes to that row despite the default Steer preference", async () => {
  const f = composerFixture()
  f.rows.current = f.chat.queuedPrompts = [queuedRow()]
  f.render().handleEditQueuedPrompt("queue-A"); f.chat.agentPrompt = "REVISED"
  const action = entry(f)
  assert.equal(await action.actions.handleRunAgentLoop({ preventDefault() {} } as never, null), "accepted")
  assert.deepEqual(action.sent, ["queue"])
  assert.equal(f.edited[0].id, "queue-A")
  assert.equal(f.edited[0].draft.body, "REVISED")
})
test("B-COMP-01 control: a new message under Steer still reaches the live run", async () => {
  const f = composerFixture(), action = entry(f)
  assert.equal(await action.actions.handleRunAgentLoop({ preventDefault() {} } as never, null), "accepted")
  assert.deepEqual(action.sent, ["steer"])
})
test("B-COMP-07: archived active entry refuses a retained draft without delivery or cleanup", async () => {
  const f = composerFixture(), action = entry(f, true)
  const original = f.chat.agentPrompt
  assert.equal(await action.actions.handleRunAgentLoop({ preventDefault() {} } as never, null), "refused")
  assert.deepEqual(action.sent, [])
  assert.equal(f.chat.agentPrompt, original)
})
test("B-COMP-07: real Send and live-keyboard gates honor read-only while editable controls remain enabled", async () => {
  const gatePath = path.resolve("app/studio/_components/containers/agentChatComposerAdmission.ts")
  const gate = fs.existsSync(gatePath) ? await import(pathToFileURL(gatePath).href) : {}
  for (const [file, name] of [
    ["app/studio/_components/CodevalancheStudioChatPanel.tsx", "canQueuePrompt"],
    ["app/studio/_components/useCodevalancheStudioComposerSubmitActions.ts", "canQueueLivePrompt"],
  ]) {
    const source = fs.readFileSync(file, "utf8")
    const statement = sliceSourceStatement(source, "const " + name + " =")
    const compiled = ts.transpileModule(statement + "\nreturn " + name, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
    for (const readonly of [true, false]) {
      const bindings = { input: { selectedWorkspace: { id: "workspace" }, isRunningAgent: true, agentPrompt: "retained draft" }, livePrompt: "retained draft", composerReadOnlyReason: readonly ? "archived" : null, hasUploadingAttachments: false, composerReferenceBlockingNotice: null, ...gate }
      const value = new Function(...Object.keys(bindings), compiled)(...Object.values(bindings))
      assert.equal(value, !readonly, file)
    }
  }
})
