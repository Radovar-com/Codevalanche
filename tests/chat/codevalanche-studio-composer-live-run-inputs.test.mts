import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import ts from "typescript"
import type { StudioChatPendingAttachment } from "../../app/studio/_state/studioReducer.ts"
import { selectAgentChatFollowUpAttachments } from "../../app/studio/_components/containers/agentChatFollowUpAttachments.ts"
import { createAgentChatWorkingRunReader, resolveAgentChatRunActivity } from "../../app/studio/_components/containers/agentChatRunActivity.ts"
import type { CodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"

const sources = [
  new URL("../../app/studio/_components/containers/useAgentChatModelAccess.ts", import.meta.url),
  new URL("../../app/studio/_components/containers/useAgentChatDraftAttachments.ts", import.meta.url),
  new URL("../../app/studio/_components/containers/useAgentChatDelivery.ts", import.meta.url),
]
const tree = ts.createSourceFile("AgentChatContainer.tsx", (await Promise.all(sources.map(file => readFile(file, "utf8")))).join("\n"), ts.ScriptTarget.Latest, true)
let followUpAttachments: ts.Expression | undefined
let reportedRunId: ts.Expression | undefined
let queuedRunId: ts.Expression | undefined

function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(tree) === "readComposerFollowUpAttachments") {
    followUpAttachments = node.initializer
  }
  if (ts.isCallExpression(node) && node.expression.getText(tree) === "useAgentChatNativePermissionPreference") {
    const input = node.arguments[0]
    assert.ok(input && ts.isObjectLiteralExpression(input))
    const port = input.properties.find(property => property.name?.getText(tree) === "readReportedRunId")
    assert.ok(port && ts.isPropertyAssignment(port))
    reportedRunId = port.initializer
  }
  if (ts.isCallExpression(node) && node.expression.getText(tree) === "useAgentChatQueuedRowsIntoLiveRun") {
    const input = node.arguments[0]
    assert.ok(input && ts.isObjectLiteralExpression(input))
    const port = input.properties.find(property => property.name?.getText(tree) === "runId")
    assert.ok(port && ts.isPropertyAssignment(port))
    queuedRunId = port.initializer
  }
  ts.forEachChild(node, visit)
}
visit(tree)

function compileClosure<T>(expression: ts.Expression | undefined, bindings: object, deferExpression = false): () => T {
  assert.ok(expression, "exercise the actual container callback")
  const source = expression.getText(tree)
  const { outputText } = ts.transpileModule("const callback = " + (deferExpression ? `() => (${source})` : source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  })
  return new Function(...Object.keys(bindings), outputText + "\nreturn callback")(...Object.values(bindings))
}

const conversationKey = "workspace:A"
const projection = (runId: string) => ({
  status: "running", nativeRunStatus: "running", runId,
} as CodevalancheAgentStudioProjection)

function attachment(localId: string): StudioChatPendingAttachment {
  return {
    localId, id: localId, batchId: "batch", fileName: localId + ".png", mimeType: "image/png",
    sizeBytes: 10, kind: "image", previewUrl: null, status: "ready", error: null,
  }
}

test("composer attachment input excludes the active prompt files before React renders the run", () => {
  const submitted = attachment("submitted")
  const next = attachment("next-message")
  const chat = { isRunningAgent: false, pendingChatAttachments: [submitted, next], pendingPrompt: { attachments: [submitted] } }
  const getConversationChatState = (key: string) => {
    assert.equal(key, conversationKey)
    return chat
  }
  let confirmed: CodevalancheAgentStudioProjection | null = null
  const readWorkingRun = createAgentChatWorkingRunReader({
    conversationKey, isCurrent: () => true, readPendingHandoffRunId: () => null,
    activeStudioRunRegistry: { isActive: () => false, getServerRunId: () => null },
    getConversationChatState, readDesktopAgentProjection: key => key === conversationKey ? confirmed : null,
  })
  const read = compileClosure<StudioChatPendingAttachment[]>(followUpAttachments, {
    chat, runActiveRef: { current: false }, activeConversationKey: conversationKey,
    getConversationChatState, readWorkingRun, selectAgentChatFollowUpAttachments,
  })
  assert.deepEqual(read().map(file => file.localId), ["submitted", "next-message"])

  confirmed = projection("run-A")
  assert.deepEqual(readWorkingRun(), { isRunning: true, runId: "run-A" })
  assert.deepEqual(read().map(file => file.localId), ["next-message"])
})

test("native permission admission reads the newly published run from its own conversation", () => {
  let confirmed = projection("rendered-run")
  const read = compileClosure<string | null>(reportedRunId, {
    nativePermissionReportedRunIdRef: { current: "rendered-run" },
    activeConversationKey: conversationKey,
    readDesktopAgentProjection: (key: string) => {
      assert.equal(key, conversationKey)
      return confirmed
    },
  })
  assert.equal(read(), "rendered-run")

  confirmed = projection("newly-published-run")
  assert.equal(read(), "newly-published-run")
})

test("composer actions and automatic queue delivery follow the same turn while the previous request drains", () => {
  let published: CodevalancheAgentStudioProjection | null = null
  let localRunId = "run_previous"
  const activeStudioRunRegistry = { isActive: () => true, getServerRunId: () => localRunId }
  const readWorkingRun = createAgentChatWorkingRunReader({
    conversationKey, isCurrent: () => true, readPendingHandoffRunId: () => null,
    activeStudioRunRegistry,
    getConversationChatState: () => ({ isRunningAgent: true }),
    readDesktopAgentProjection: (key) => key === conversationKey ? published : null,
  })

  assert.deepEqual(readWorkingRun(), { isRunning: true, runId: "run_previous" })
  published = projection("run_from_engine")
  assert.deepEqual(readWorkingRun(), { isRunning: true, runId: "run_from_engine" })

  const readQueuedRun = compileClosure<string | null>(queuedRunId, {
    activeConversationKey: conversationKey, activeStudioRunRegistry, desktopAgentProjection: published,
    readWorkingRunId: () => readWorkingRun().runId,
  }, true)
  assert.equal(readQueuedRun(), "run_from_engine", "the queue records the attempt against the target that receives it")
  localRunId = "run_from_engine"
  assert.equal(readQueuedRun(), "run_from_engine", "local catch-up must not reset that attempt")
})

test("the streamed conversation receipt replaces the legacy run after an engine restart", () => {
  let engineRun: { runId: string | null } | null = { runId: "run-visible" }
  let ownsRequest = true
  let localRunId: string | null = "run-stale"
  const read = createAgentChatWorkingRunReader({
    conversationKey, isCurrent: () => true, readPendingHandoffRunId: () => null,
    activeStudioRunRegistry: { isActive: () => ownsRequest, getServerRunId: () => localRunId },
    getConversationChatState: () => ({ isRunningAgent: true }),
    readDesktopAgentProjection: () => projection("run-stale"),
    readRunningWorkReceipt: () => engineRun,
  })
  assert.deepEqual(read(), { isRunning: true, runId: "run-visible" })
  // A loaded receipt with no run ends the stale projection and run id, but not the request this tab
  // holds open: that request keeps Stop on the composer and has no target until the engine lists it.
  engineRun = { runId: null }
  assert.deepEqual(read(), { isRunning: true, runId: null })
  localRunId = null
  assert.deepEqual(read(), { isRunning: true, runId: null })
  ownsRequest = false
  assert.deepEqual(read(), { isRunning: false, runId: null })
})

// 1.1.78 (Maintainer's two-minute check): no Stop for a running agent, voice mode's start in its place.
// The composer read a running-work stream that had not listed the run (or had not loaded) as idle.
test("the composer keeps Stop while the running-work stream has not listed the run", () => {
  const live = projection("run-live")
  // Not loaded: the projection and the local flags still answer.
  assert.equal(resolveAgentChatRunActivity({ runningWorkReceipt: null, optimisticLocal: true, inFlightRequest: false, desktopProjection: live }).isRunning, true)
  assert.equal(resolveAgentChatRunActivity({ runningWorkReceipt: null, optimisticLocal: true, inFlightRequest: true, inFlightRunId: "run-live", desktopProjection: null }).isRunning, true)
  // Loaded, the run not listed yet: the request this tab holds open is running.
  assert.equal(resolveAgentChatRunActivity({ runningWorkReceipt: { runId: null }, optimisticLocal: true, inFlightRequest: true, inFlightRunId: "run-live", desktopProjection: live }).isRunning, true)
  // Loaded, nothing listed and nothing open: a stale local flag is over.
  assert.equal(resolveAgentChatRunActivity({ runningWorkReceipt: { runId: null }, optimisticLocal: true, inFlightRequest: false, desktopProjection: live }).isRunning, false)
  const read = createAgentChatWorkingRunReader({
    conversationKey, isCurrent: () => true, readPendingHandoffRunId: () => null,
    activeStudioRunRegistry: { isActive: () => false, getServerRunId: () => null },
    getConversationChatState: () => ({ isRunningAgent: false }),
    readDesktopAgentProjection: () => live,
    readRunningWorkReceipt: () => null,
  })
  assert.deepEqual(read(), { isRunning: true, runId: "run-live" })
})
