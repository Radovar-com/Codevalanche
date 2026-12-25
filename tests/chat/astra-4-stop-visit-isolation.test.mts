import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { operationContracts } from "../../lib/generated/contracts/agent-actions/index.ts"
import { composerStopTransport } from "../_helpers/composerStopTransport.mts"
import { noteAgentChatPersonStop } from "../../app/studio/_components/containers/agentChatReturnedFollowUp.ts"
import { prepareCodevalancheAgentRunCancel, requestCodevalancheAgentRunCancel } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import test from "node:test"
import { isCodevalancheDesktopAgentRunLiveStatus } from "../../app/studio/_components/containers/codevalancheDesktopAgentRunStorage.ts"
import fs from "node:fs/promises"
import ts from "typescript"

// Execute the shipped owner with controlled transport responses. The owner,
// including its captured render closures, remains real; no DOM is required.
async function stopOwner() {
  const filename = "app/studio/_components/containers/agentChatStopRunActions.ts"
  const source = await fs.readFile(filename, "utf8")
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true)
  const factory = tree.statements.find(node => ts.isFunctionDeclaration(node)
    && node.name?.text === "createAgentChatStopRunActions")
  assert.ok(factory)
  const code = ts.transpileModule(factory.getText(tree).replace(/^export /, ""), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText
  const cancellation = Promise.withResolvers<{ stopped: boolean; error?: string }>()
  const pause = Promise.withResolvers<void>()
  const pauseStarted = Promise.withResolvers<void>()
  let pauseCalls = 0
  const feedback: string[] = []
  const errors: unknown[] = [], projections: unknown[] = [], effects: string[] = []
  const scope = { workspaceId: "workspace", conversationId: "A", visitGeneration: 1 }
  const shown = { runId: "run-A", status: "waiting_user_input", pendingUserQuestion: { requestId: "question-A" } }
  let visit = scope
  const bindings = {
    pauseAgentChatConversationQueue: () => {
      pauseCalls++
      pauseStarted.resolve()
      return pause.promise
    },
    prepareCodevalancheAgentRunCancel, requestCodevalancheAgentRunCancel,
    codevalancheRouteFetch: composerStopTransport(() => ({ ok: false, error: "controlled" })),
    noteAgentChatPersonStop,
    createRequestId: () => "request-A",
    stopAgentChatDesktopRun: ({ runId }: { runId: string }) => {
      effects.push(`cancel:${runId}`)
      return cancellation.promise
    },
    createCodevalancheStudioMessage: (key: string) => key,
    AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE: "stop-unconfirmed",
    operationContracts, isCodevalancheDesktopAgentRunLiveStatus,
    startTransition: (callback: () => void) => callback(),
    dispatchCodevalancheStudioWorkspaceFilesChanged: () => { effects.push("files") },
  }
  const createOwner = new Function(...Object.keys(bindings), `${code}; return createAgentChatStopRunActions`)(...Object.values(bindings))
  const owner = createOwner({
    captureGoalScope: () => scope,
    isGoalScopeCurrent: (candidate: typeof scope) => candidate.workspaceId === visit.workspaceId
      && candidate.conversationId === visit.conversationId && candidate.visitGeneration === visit.visitGeneration,
    getActiveRunContext: () => ({ workspaceId: "workspace", conversationId: "A", conversationKey: "workspace:A" }),
    input: { setError: (error: unknown) => { errors.push(error) } },
    activeStudioRunRegistry: {
      getServerRunId: () => "run-A", getController: () => null,
      abort: (key: string) => { effects.push(`abort:${key}`) },
    },
    activeConversationKey: "workspace:A",
    desktopAgentProjection: shown,
    beginStopFeedback: (runId: string) => {
      feedback.push(runId)
      return () => { feedback.push("end:" + runId) }
    },
    readDesktopAgentProjection: () => projections.at(-1) ?? shown,
    setDesktopAgentProjection: (value: unknown) => { projections.push(value) },
    dispatchChatActionForConversation: (key: string) => { effects.push(`dispatch:${key}`) },
    router: { refresh: () => { effects.push("refresh") } },
    admissionCancelLatchRef: { current: {
      inFlight: () => undefined,
      track: (_key: string, _runId: string, started: Promise<boolean>) => started,
      unconfirmedStopFor: () => undefined,
      forgetUnconfirmedStop: () => {},
    } },
  })
  return { owner, cancellation, pause, pauseStarted, feedback, errors, projections, effects,
    get pauseCalls() { return pauseCalls },
    navigate: (conversationId: string, visitGeneration: number) => { visit = { ...scope, conversationId, visitGeneration } },
  }
}

for (const destination of ["B", "A"]) {
  test(`a refused composer Stop cannot publish its error into a later ${destination} visit`, async () => {
    const probe = await stopOwner()
    const pending = probe.owner.handleStopAgentRun()
    probe.navigate(destination, 2)
    probe.pause.resolve()
    probe.cancellation.resolve({ stopped: false, error: "The old run refused Stop" })
    await pending
    assert.deepEqual(probe.effects, ["cancel:run-A"])
    assert.equal(probe.pauseCalls, 0)
    assert.deepEqual(probe.errors, [])
  })
}

test("a confirmed composer Stop cannot overwrite a newly opened visit with the captured question projection", async () => {
  const probe = await stopOwner()
  const pending = probe.owner.handleStopAgentRun()
  assert.deepEqual(probe.feedback, ["run-A"])
  assert.deepEqual(probe.projections, [])
  probe.navigate("A", 3)
  probe.pause.resolve()
  probe.cancellation.resolve({ stopped: true })
  await pending
  // Feedback is separate. Only the engine owns the status, including on a later visit.
  assert.deepEqual(probe.projections, [])
  assert.deepEqual(probe.effects, ["cancel:run-A"])
})

test("a delayed queue-pause failure from Stop cannot publish into another visit", { timeout: 5000 }, async () => {
  const probe = await stopOwner()
  const pending = probe.owner.handleStopAgentRun()
  // A legacy response missing queuePause starts the fallback only while A still owns the queue.
  probe.cancellation.resolve({ stopped: true })
  await probe.pauseStarted.promise
  probe.navigate("B", 2)
  probe.pause.reject(new Error("connection lost"))
  await pending
  assert.deepEqual(probe.errors, [])
})

test("the same queue-pause failure is visible when the owner is still current", { timeout: 5000 }, async () => {
  const probe = await stopOwner()
  const pending = probe.owner.handleStopAgentRun()
  probe.cancellation.resolve({ stopped: true })
  await probe.pauseStarted.promise
  probe.pause.reject(new Error("connection lost"))
  await pending
  assert.equal(probe.pauseCalls, 1)
  assert.deepEqual(probe.errors, ["studio.runRefusal.queuePauseFailed"])
})

test("a composer Stop that settles in its original visit still retires that run", async () => {
  const probe = await stopOwner()
  const pending = probe.owner.handleStopAgentRun()
  assert.deepEqual(probe.feedback, ["run-A"])
  assert.deepEqual(probe.projections, [])
  probe.pause.resolve()
  probe.cancellation.resolve({ stopped: true })
  await pending
  assert.deepEqual(probe.projections, [{
    runId: "run-A", status: "waiting_user_input", pendingUserQuestion: null, pendingApproval: null,
  }])
  assert.deepEqual(probe.effects, ["cancel:run-A", "abort:workspace:A", "dispatch:workspace:A", "files", "refresh"])
  assert.deepEqual(probe.errors, [])
})
