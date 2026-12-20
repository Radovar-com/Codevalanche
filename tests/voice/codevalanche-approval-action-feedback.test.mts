import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import test from "node:test"
import ts from "typescript"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { sliceSourceStatement } from "../helpers/agentChatContainerSources.mts"
import { createAgentChatRunPresentationScope } from "../../app/studio/_components/containers/agentChatRunPresentationScope.ts"
registerRepositoryImportResolution()
const { createAgentChatRunHandoffOwner } = await import("../../app/studio/_components/containers/agentChatRunHandoff.ts")
const { createAgentChatDesktopRunControlActions } = await import("../../app/studio/_components/containers/agentChatDesktopRunControlActions.ts")
const guardPath = path.resolve("app/studio/_components/containers/agentChatApprovalActionFeedback.ts")
const guard = fs.existsSync(guardPath) ? await import(pathToFileURL(guardPath).href) : {}
function realContainerActions() {
  let rendered = true
  const errors: unknown[] = [], projections: unknown[] = []
  const scope = createAgentChatRunPresentationScope({ runContext: { workspaceId: "ws", conversationId: "A", conversationKey: "ws:A" }, isRunContextRendered: () => rendered, setError: value => errors.push(value), setToast() {} })
  const ports = {
    input: { selectedWorkspace: { id: "ws", rootDir: null }, conversationId: "A", setError: (value: unknown) => errors.push(value) },
    activeConversationKey: "ws:A",
    desktopAgentProjection: { runId: "run-A", status: "waiting_approval", pendingUserQuestion: { requestId: "question-A" } },
    activeStudioRunRegistry: { getServerRunId: () => "run-A", getController: () => null, isActive: () => true },
    captureModelAuthorityTicket: () => ({}), isModelAuthorityTicketCurrent: () => rendered,
    setDesktopAgentProjection: (value: unknown) => projections.push(value),
    requestSettledRunRefresh() {}, refreshDesktopAgentRunHistory() {}, dispatch() {},
    desktopAgentRunPollReadRef: { current: null },
    getConversationChatState: () => ({ localEntries: [] }), chat: { selectedChatModelId: "synthetic" },
    dispatchChatActionForConversation() {}, reportRunOutcome() {}, getActiveRunContext: () => ({ workspaceId: "ws", conversationId: "A", conversationKey: "ws:A" }),
    desktopAgentActionPresentation: scope,
    readDesktopAgentProjection: () => ports.desktopAgentProjection,
    runHandoff: createAgentChatRunHandoffOwner().forScope("ws:A"),
    answerReadScope: { current: new AbortController().signal },
    createAgentChatDesktopRunControlActions, ...guard,
  }
  const source = fs.readFileSync("app/studio/_components/containers/AgentChatContainer.tsx", "utf8")
  const statement = sliceSourceStatement(source, "const desktopRunControlActions =")
  const compiled = ts.transpileModule(statement + "\nreturn desktopRunControlActions;", { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const actions = new Function(...Object.keys(ports), compiled)(...Object.values(ports))
  return { actions, errors, projections, switchToB: () => { rendered = false } }
}
const operations = [
  ["Allow", (actions: any) => actions.handleApproveDesktopAgentApproval("approval-A", "once")],
  ["Deny", (actions: any) => actions.handleDenyDesktopAgentApproval("approval-A", "once")],
  ["Question", (actions: any) => actions.handleSubmitDesktopAgentUserQuestion({ answers: {} })],
] as const
for (const [label, invoke] of operations) {
  test("B-PERM-01 " + label + ": a delayed A refusal cannot replace B feedback; staying-A still reports", async () => {
    const original = globalThis.fetch
    let release!: (response: Response) => void
    globalThis.fetch = ((_url, options) => options?.method === "POST"
      ? new Promise<Response>(resolve => { release = resolve })
      : Promise.resolve(Response.json({ ok: false, error: "synthetic_restore_unavailable" }, { status: 503 }))) as typeof fetch
    try {
      const switched = realContainerActions()
      const pending = invoke(switched.actions)
      switched.switchToB()
      release(Response.json({ ok: false, error: "run_terminal:run-A:run.cancelled" }, { status: 409 }))
      await pending
      assert.deepEqual(switched.errors, [], "A's asynchronous refusal must not write B's banner")
      const local = realContainerActions()
      const localPending = invoke(local.actions)
      release(Response.json({ ok: false, error: "run_terminal:run-A:run.cancelled" }, { status: 409 }))
      await localPending
      assert.equal(local.errors.length, 1)
    } finally { globalThis.fetch = original }
  })
  test("B-PERM-02 " + label + ": transport rejection is handled and reports delivery uncertainty in its conversation", async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async () => { throw new Error("synthetic transport outage") }) as typeof fetch
    try {
      const local = realContainerActions()
      await assert.doesNotReject(invoke(local.actions))
      assert.equal(local.errors.length, 1)
      assert.deepEqual(local.errors[0], { key: "studio.core.queuedFollowUpStateDeliveryUnknown" })
      const switched = realContainerActions()
      const pending = invoke(switched.actions); switched.switchToB()
      await assert.doesNotReject(pending)
      assert.deepEqual(switched.errors, [])
    } finally { globalThis.fetch = original }
  })
}
