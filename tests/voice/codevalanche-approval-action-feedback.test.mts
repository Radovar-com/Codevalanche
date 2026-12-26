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
import type { CodevalancheAgentStudioPendingApproval } from "../../lib/agent/codevalancheAgentStudioProjectionTypes.ts"
registerRepositoryImportResolution()
const { createAgentChatRunHandoffOwner } = await import("../../app/studio/_components/containers/agentChatRunHandoff.ts")
const { createAgentChatDesktopRunControlActions } = await import("../../app/studio/_components/containers/agentChatDesktopRunControlActions.ts")
const guardPath = path.resolve("app/studio/_components/containers/agentChatApprovalActionFeedback.ts")
const guard = fs.existsSync(guardPath) ? await import(pathToFileURL(guardPath).href) : {}
const approval = {
  approvalId: "approval-A", scope: "terminal.exec", commandPreview: "echo fixture", cwd: null, timeoutMs: null,
} satisfies CodevalancheAgentStudioPendingApproval
function realContainerActions(withApproval: boolean) {
  let rendered = true
  const errors: unknown[] = [], projections: unknown[] = []
  const scope = createAgentChatRunPresentationScope({ runContext: { workspaceId: "ws", conversationId: "A", conversationKey: "ws:A" }, isRunContextRendered: () => rendered, setError: value => errors.push(value), setToast() {} })
  const ports = {
    input: { selectedWorkspace: { id: "ws", rootDir: null }, conversationId: "A", setError: (value: unknown) => errors.push(value) },
    activeConversationKey: "ws:A",
    desktopAgentProjection: {
      runId: "run-A", status: "waiting_approval",
      pendingApproval: withApproval ? approval : null,
      pendingUserQuestion: withApproval ? null : { requestId: "question-A" },
    },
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
  const source = fs.readFileSync("app/studio/_components/containers/useAgentChatRunStream.ts", "utf8")
  const statement = sliceSourceStatement(source, "const desktopRunControlActions =")
  const compiled = ts.transpileModule(statement + "\nreturn desktopRunControlActions;", { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const actions = new Function(...Object.keys(ports), compiled)(...Object.values(ports))
  return { actions, errors, projections, switchToB: () => { rendered = false } }
}
const operations = [
  ["Allow", (actions: any) => actions.handleApproveDesktopAgentApproval("approval-A", "terminal.exec")],
  ["Deny", (actions: any) => actions.handleDenyDesktopAgentApproval("approval-A", "terminal.exec")],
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
      const switched = realContainerActions(label !== "Question")
      const pending = invoke(switched.actions)
      switched.switchToB()
      release(Response.json({ ok: false, error: "run_terminal:run-A:run.cancelled" }, { status: 409 }))
      await pending
      assert.deepEqual(switched.errors, [], "A's asynchronous refusal must not write B's banner")
      const local = realContainerActions(label !== "Question")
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
      const local = realContainerActions(label !== "Question")
      await assert.doesNotReject(invoke(local.actions))
      assert.equal(local.errors.length, 1)
      assert.deepEqual(local.errors[0], { key: "studio.core.queuedFollowUpStateDeliveryUnknown" })
      const switched = realContainerActions(label !== "Question")
      const pending = invoke(switched.actions); switched.switchToB()
      await assert.doesNotReject(pending)
      assert.deepEqual(switched.errors, [])
    } finally { globalThis.fetch = original }
  })
}

test("approval feedback never sends a grant as scope or answers a missing or mismatched card", async () => {
  const original = globalThis.fetch
  let requests = 0
  globalThis.fetch = async () => { requests++; throw new Error("unexpected request") }
  try {
    for (const [present, id, scope] of [
      [true, "approval-A", "once"],
      [false, "approval-A", "once"],
      [false, "approval-A", "terminal.exec"],
      [true, "approval-B", "terminal.exec"],
      [true, "approval-A", "fs.write"],
    ] as const) {
      const { actions, errors, projections } = realContainerActions(present)
      await actions.handleApproveDesktopAgentApproval(id, scope)
      await actions.handleDenyDesktopAgentApproval(id, scope)
      assert.equal(requests, 0)
      assert.deepEqual(errors, [])
      assert.deepEqual(projections, [])
    }
  } finally { globalThis.fetch = original }
})
