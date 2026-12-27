// B70 (26 Dec 2026): a reopened page lists a run before it has read it. Pause and Stop on the goal
// sent only the goal's change and said "Goal paused" while the agent went on working.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { createAgentChatGoalControlWiring } = await import("../../app/studio/_components/containers/agentChatGoalControlWiring.ts")
const { createAgentChatWorkingRunReader } = await import("../../app/studio/_components/containers/agentChatRunActivity.ts")
const { useCodevalancheDesktopAgentRunActions } = await import("../../app/studio/_components/containers/useCodevalancheDesktopAgentRunActions.ts")

type Answer = "cancelled" | "cancel_requested" | "refused"

/** The page just after it reopened: the engine lists `run-live`, and `shown` is what the page has read. */
async function press(t: test.TestContext, action: "pause" | "stop", answer: Answer, shown: Record<string, unknown> | null = null, listed: string | null = "run-live") {
  const cancelPath = agentMessageRoutes["runs.cancel"].path("run-live")
  const sent: string[] = [], toasts: string[] = [], errors: unknown[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (init?.method !== "POST") throw Object.assign(new Error("native_request_timeout"), { code: "native_request_timeout" })
    sent.push(new URL(url, "http://fixture").pathname)
    const { id } = JSON.parse(String(init.body)) as { id?: string }
    return Response.json(answer === "refused" ? { requestId: id, ok: false, runId: "run-live", error: "run_not_owned" }
      : { requestId: id, ok: true, runId: "run-live", state: { runId: "run-live", status: answer } })
  })
  const scope = { workspaceId: "w", conversationId: "c", visitGeneration: 1 }
  const chat = { isRunningAgent: false, runningElapsedMs: 0 }
  const registry = { isActive: () => false, hasBlocking: () => false, getServerRunId: () => null }
  let actions!: ReturnType<typeof useCodevalancheDesktopAgentRunActions>
  function Page() {
    actions = useCodevalancheDesktopAgentRunActions({
      workspace: { id: "w", rootDir: "/fixture" }, conversationId: "c", conversationKey: "w:c", modelAuthorityIdentity: "owner",
      getActiveConversationKey: () => "w:c", getConversationChatState: () => chat, dispatchChatActionForConversation() {}, setError: (error: unknown) => errors.push(error),
    } as never)
    return null
  }
  renderToStaticMarkup(createElement(Page))
  const readDesktopAgentProjection = () => shown as never
  const readWorkingRun = createAgentChatWorkingRunReader({
    conversationKey: "w:c", isCurrent: () => true, readPendingHandoffRunId: () => null, activeStudioRunRegistry: registry as never,
    getConversationChatState: () => chat as never, readDesktopAgentProjection, readRunningWorkReceipt: () => ({ runId: listed }),
  })
  const goal = createAgentChatGoalControlWiring({
    input: { selectedWorkspace: { id: "w" }, conversationId: "c", setError: (error: unknown) => { if (error) errors.push(error) } },
    goalControlState: { pendingOperationId: null, retryIntent: null }, captureGoalScope: () => scope, isGoalScopeCurrent: () => true,
    activeGoalRef: { current: { id: "goal", updatedAt: "2026-12-26T00:00:00.000Z", controlRevision: 1, runId: null } },
    readWorkingRun, readWorkingRunId: () => readWorkingRun().runId, activeStudioRunRegistry: registry, activeConversationKey: "w:c",
    getConversationChatState: () => chat, readDesktopAgentProjection, handleCancelDesktopAgentRun: actions.handleCancelDesktopAgentRun,
    readHandleStopAgentRun: () => async () => {}, setGoalActionPending() {}, setStudioFeedbackToast: (toast: { message: string }) => toasts.push(toast.message),
    chatInputRef: { current: null }, postGoalActionForConversation: async (_id: string, body: { action: string }) => { sent.push(body.action); return { ok: true } },
  } as never)
  await (action === "pause" ? goal.handlePauseActiveGoal() : goal.handleStopActiveGoal())
  return { sent, toasts, errors, cancelPath, read: () => actions.readDesktopAgentProjection("w:c") }
}

test("Pause and Stop on a goal stop the listed run before the page has read it", async t => {
  for (const [action, toast] of [["pause", "Goal paused"], ["stop", "Goal stopped"]] as const) {
    // Nothing read yet, or still an older run.
    for (const shown of [null, { runId: "run-old", status: "finished", nativeRunStatus: "finished" }]) {
      const page = await press(t, action, "cancelled", shown)
      assert.deepEqual(page.sent, [page.cancelPath, `${action}_goal`])
      assert.deepEqual(page.toasts, [toast])
    }
  }
})

test("a stop the engine only noted is not announced as done", async t => {
  const page = await press(t, "pause", "cancel_requested")
  assert.deepEqual(page.sent, [page.cancelPath, "pause_goal"])
  assert.equal(page.read()?.runId, "run-live")
  assert.deepEqual(page.toasts, ["Goal paused — the current run has not confirmed it stopped"])
})

test("a refused stop leaves the goal as it was and shows why", async t => {
  const page = await press(t, "stop", "refused")
  assert.deepEqual(page.sent, [page.cancelPath])
  assert.deepEqual(page.toasts, [])
  assert.ok(page.errors.some(Boolean))
  assert.equal(page.read(), null, "a run the page has not read stays unread")
})

test("with nothing at work only the goal changes", async t => {
  const page = await press(t, "pause", "cancelled", null, null)
  assert.deepEqual([page.sent, page.toasts], [["pause_goal"], ["Goal paused"]])
})
