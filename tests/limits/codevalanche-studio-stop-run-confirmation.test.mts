import assert from "node:assert/strict"
import { composerStopTransport } from "../_helpers/composerStopTransport.mts"
import { noteAgentChatPersonStop } from "../../app/studio/_components/containers/agentChatReturnedFollowUp.ts"
import { prepareCodevalancheAgentRunCancel, requestCodevalancheAgentRunCancel } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { createRequestId } from "../../lib/observability/requestId.ts"
import test from "node:test"
import { isCodevalancheDesktopAgentRunLiveStatus } from "../../app/studio/_components/containers/codevalancheDesktopAgentRunStorage.ts"
import fs from "node:fs/promises"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import type { QueueAuthoritySnapshot } from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"
import { createCodevalancheStudioMessage, translateCodevalancheStudioDisplayMessage } from "../../lib/localization/codevalancheStudioLocalization.ts" // Lot G — G1 (UI-14 part 2)
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID, isDraftWorkspaceConversationId } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { agentChatDraftHasExactModelChoice, selectAgentChatRunRoute, selectAgentChatRunChoiceRoute } from "../../app/studio/_components/containers/agentChatRunRouteSelection.ts"
import { isCodevalancheAgentDefaultRunChoice, readCodevalancheAgentDefaultRunSelection } from "../../lib/agent/codevalancheAgentRunSelection.ts"

import {
  AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE,
  createAgentChatAdmissionCancelLatch,
  stopAgentChatDesktopRun,
} from "../../app/studio/_components/containers/agentChatRunReceipts.ts"
import { resolveAlternateModelContinuationGoal } from "../../app/studio/_components/containers/agentChatAlternateModelContinuation.ts"
import { startCodevalancheAgentStudioExternalRun } from "../../lib/agent/codevalancheAgentStudioClient.ts"

/**
 * Stop must not declare the UI idle until the server confirms the cancellation.
 *
 * The handler's own comment states the invariant it was breaking: "Aborting the
 * stream alone deliberately leaves a desktop run alive so navigation/reload can
 * reattach to it." The cancel POST was then launched fire-and-forget, with
 * `.catch(() => undefined)` and no branch on `!response.ok`, and the composer
 * was re-enabled unconditionally.
 *
 * So a failed or refused Stop left the agent executing tools and writing files
 * into the workspace while Studio showed an idle composer and no error. The
 * spinner stopping is a claim about the agent, not about the button.
 */

type CancelResponse = {
  ok: boolean
  state?: { status?: string | null } | null
  error?: string | null
}

function harness(cancel: () => Promise<CancelResponse>) {
  const disposed: string[] = []
  return {
    disposed,
    run: () =>
      stopAgentChatDesktopRun({
        runId: "run_1",
        response: cancel(),
        disposeQueue: async (runId: string) => {
          disposed.push(runId)
        },
      }),
  }
}

test("a confirmed cancellation stops the run and disposes its queue", async () => {
  // Mandate C contract revision: only terminal cancellation proves this UI end.
  // The former cancel_requested expectation now has the stronger pending case below.
  for (const status of ["cancelled"]) {
    const h = harness(async () => ({ ok: true, state: { status } }))
    const outcome = await h.run()
    assert.equal(outcome.stopped, true, `${status} must count as confirmed`)
    assert.equal(outcome.error, undefined)
    assert.deepEqual(h.disposed, ["run_1"])
  }
})

test("an accepted cancellation request is pending and retains its queue", async () => {
  const h = harness(async () => ({ ok: true, state: { status: "cancel_requested" } }))
  const outcome = await h.run()
  assert.equal(outcome.error, undefined, "an acknowledged Stop is not an unconfirmed error")
  assert.deepEqual(outcome, { stopped: false, pending: true })
  assert.deepEqual(h.disposed, [], "acceptance is not terminal and cannot dispose a live run's queue")
})

// Run-owner cancel race (#53 follow-up, 11 Oct 2026): a Stop that found the
// answer complete leaves the run to finish with it. The press is accepted, and
// the Studio waits for the run's own end, as for any accepted Stop -- never
// "Stop could not be confirmed" over an answer that stays.
test("a Stop that kept a complete answer is pending, whether the run is still settling or already finished", async () => {
  for (const status of ["running", "finished"]) {
    const h = harness(async () => ({ ok: true, state: { status }, answerKept: true }) as CancelResponse)
    assert.deepEqual(await h.run(), { stopped: false, pending: true }, status)
    assert.deepEqual(h.disposed, [])
  }
})

type LegacyFallbackOwner = "same owner" | "changed visit" | "successor"

async function assertPendingComposerStop(nativeReceipt: boolean, fallbackOwner?: LegacyFallbackOwner) {
  registerRepositoryImportResolution()
  const { createAgentChatStopRunActions } = await import("../../app/studio/_components/containers/agentChatStopRunActions.ts")
  const { createStudioActiveRunRegistry } = await import("../../app/studio/_components/containers/useStudioRunController.ts")
  const { useAgentChatQueueAuthority } = await import("../../app/studio/_components/containers/agentChatQueueAuthorityHook.ts")
  const { buildCodevalancheAgentStudioProjection } = await import("../../lib/agent/codevalancheAgentStudioProjection.ts")
  const { createEmptyCodevalancheChatKernelState: createEmptyCodevalancheAgentRunState } = await import("../../lib/agent/codevalancheAgentRunStateHelpers.ts")
  const context = { workspaceId: "workspace", conversationId: "A", conversationKey: "workspace:A", selectedPath: null, projectContext: null }
  let visit = { workspaceId: context.workspaceId, conversationId: context.conversationId, visitGeneration: 1 }
  const runId = nativeReceipt ? "run-7" : "run-pending"
  let currentRunId = runId
  const ownerChanged = fallbackOwner === "changed visit" || fallbackOwner === "successor"
  const cancelUrl = `/api/codevalanche-desktop/agent/runs/${runId}/cancel`
  const queueUrl = "/api/codevalanche/workspaces/workspace/prompt-queue"
  const pressedAt = "2026-10-01T00:00:01.000Z"
  const requestId = "req_0123456789ab"
  const runningState = { ...createEmptyCodevalancheAgentRunState(), runId, status: "running" as const,
    workspace: { id: context.workspaceId, rootRef: "local:C:/synthetic/workspace", conversationId: context.conversationId } }
  const projection = nativeReceipt || fallbackOwner
    ? { ...buildCodevalancheAgentStudioProjection({ state: runningState }), nativeRunStatus: runningState.status }
    : null
  const controller = new AbortController()
  let currentController = controller
  const registry = createStudioActiveRunRegistry()
  assert.equal(registry.isAwaitingServerRun(context.conversationKey), false)
  assert.equal(registry.register(context, { kind: "exclusive", controller }), true)
  assert.equal(registry.isAwaitingServerRun(context.conversationKey), true)
  assert.equal(registry.setServerRunId(context.conversationKey, runId), true)
  assert.equal(registry.isAwaitingServerRun(context.conversationKey), false)
  const row: QueueAuthoritySnapshot["rows"][number] = {
    rowId: "pqr_next", revision: 1, snapshotSha256: "b".repeat(64), actor: "fixture-actor",
    createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z", idempotencyKey: "fixture-next",
    payload: { id: "draft-next", body: "Keep this follow-up", createdAt: "2026-10-01T00:00:00.000Z",
      attachments: [], modelId: "codex:fixture-model", reasoningEffort: null, mode: "write" },
  }
  const snapshot: QueueAuthoritySnapshot = { workspaceId: "workspace", conversationId: "A", queueGeneration: "pqg_a1", sequence: 1,
    dispatchPaused: false, rows: [row], claims: [], steering: [], migration: null, capabilities: { liveInterjection: false } }
  const cancelResponse = Promise.withResolvers<Response>()
  const refreshStarted = Promise.withResolvers<void>(), refreshReply = Promise.withResolvers<void>()
  let cancels = 0, refreshes = 0, receiptReleased = false
  let holdNextQueueRead = fallbackOwner !== undefined, stopSettled = false
  let readQueue: (() => Promise<void>) | undefined
  let refreshResult: Promise<void> | undefined, stopCompletion: Promise<void> | undefined
  const actions: Array<{ type: string; isRunning?: boolean }> = []
  const errors: unknown[] = [], queueIntents: string[] = [], posts: string[] = []
  const queueReadsAfterReceipt: Array<string | null> = []
  const queueSnapshots: QueueAuthoritySnapshot[] = []
  function QueueFixture() {
    readQueue = useAgentChatQueueAuthority({ workspaceId: context.workspaceId, conversationId: context.conversationId,
      applySnapshot: value => { queueSnapshots.push(value) } }).refresh
    return null
  }
  const queueRefreshPort = {
    refreshQueue: () => {
      assert.ok(readQueue)
      holdNextQueueRead = true
      refreshResult = readQueue()
      return refreshResult
    },
  }
  let visible: Parameters<typeof createAgentChatStopRunActions>[0]["desktopAgentProjection"] = projection
  let feedbackRunId: string | null = null
  const commitQueuePause = () => {
    if (snapshot.dispatchPaused) return
    snapshot.sequence += 1
    snapshot.dispatchPaused = true
    snapshot.dispatchPauseReason = "stopped"
  }
  const assertStillRunning = () => {
    assert.equal(controller.signal.aborted, false, "the actual SSE AbortController stays live until terminal truth")
    assert.equal(currentController.signal.aborted, false)
    assert.equal(registry.isActive(context.conversationKey), true)
    assert.equal(registry.getServerRunId(context.conversationKey), currentRunId)
    assert.equal(actions.some((action) => action.type === "chat/setRunning" && action.isRunning === false), false)
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (resource, init) => {
    const url = typeof resource === "string" ? resource : resource instanceof URL ? resource.href : resource.url
    if (init?.method === "POST") posts.push(url)
    if (url === cancelUrl) {
      assert.equal(init?.method, "POST")
      if (nativeReceipt) assert.deepEqual(JSON.parse(String(init?.body)), { id: requestId, pressedAt, reason: "user", autoCancelIfSafe: true })
      cancels += 1
      return cancelResponse.promise
    }
    const request = new URL(url, "http://fixture")
    if (request.pathname === queueUrl) {
      if ((init?.method ?? "GET") === "GET") {
        if (receiptReleased) queueReadsAfterReceipt.push(request.searchParams.get("conversationId"))
        if (holdNextQueueRead) {
          holdNextQueueRead = false
          refreshStarted.resolve()
          await refreshReply.promise
        }
      }
      if (init?.method === "POST") {
        const intent = JSON.parse(String(init.body)) as { kind: string; conversationId: string; expectedSequence: number }
        queueIntents.push(intent.kind)
        assert.equal(intent.kind, "pause", "Stop may pause dispatch, but never cancel/remove queued rows")
        assert.equal(intent.conversationId, context.conversationId)
        if (intent.expectedSequence !== snapshot.sequence) return Response.json({ ok: false, reason: "stale_sequence" }, { status: 409 })
        commitQueuePause()
      }
      return Response.json({ ok: true, snapshot })
    }
    throw new Error(`unexpected controlled transport ${url}`)
  }
  try {
    if (nativeReceipt) renderToStaticMarkup(createElement(QueueFixture))
    const ports: Parameters<typeof createAgentChatStopRunActions>[0] = {
      captureGoalScope: () => visit,
      isGoalScopeCurrent: (scope) => scope === visit, getActiveRunContext: () => context, input: { setError: (message) => { errors.push(message) } },
      activeStudioRunRegistry: registry, activeConversationKey: context.conversationKey, desktopAgentProjection: projection,
      readDesktopAgentProjection: () => visible,
      setDesktopAgentProjection: (next) => {
        assert.ok(projection && next, "pending cancellation must not fabricate a projection")
        visible = next
      },
      beginStopFeedback: (id) => {
        feedbackRunId = id
        return () => { feedbackRunId = null }
      },
      dispatchChatActionForConversation: (_key, action) => { actions.push(action) },
      router: { refresh: () => { refreshes += 1 } }, admissionCancelLatchRef: { current: createAgentChatAdmissionCancelLatch() },
      ...(nativeReceipt ? queueRefreshPort : {}),
    }
    const owner = createAgentChatStopRunActions(ports)
    const first = nativeReceipt
      ? owner.handleStopAgentRun(undefined, { runId, pressedAtMs: Date.parse(pressedAt), requestId })
      : owner.handleStopAgentRun()
    const second = nativeReceipt || fallbackOwner ? undefined : owner.handleStopAgentRun()
    stopCompletion = Promise.all([first, second]).then(() => { stopSettled = true })
    assert.equal(cancels, 1, "the exact in-flight run cancellation is shared")
    assertStillRunning()
    if (nativeReceipt) {
      assert.equal(feedbackRunId, runId, "the composer shows Canceling before the reply")
      assert.equal(visible, projection, "the press leaves the motor projection alone")
      commitQueuePause()
    }
    receiptReleased = true
    cancelResponse.resolve(Response.json(nativeReceipt ? {
      requestId, ok: true, runId, stoppedRunId: runId,
      state: { ...runningState, status: "cancel_requested", cancelRequested: true },
      queuePause: { attempted: true, paused: true, error: null },
    } : { ok: true, ...(fallbackOwner ? { runId } : {}), state: { status: "cancel_requested" } }))
    await Promise.race([stopCompletion, refreshStarted.promise])
    if (fallbackOwner) {
      assert.deepEqual(queueReadsAfterReceipt, [context.conversationId], "the fallback read targets the captured conversation")
      assert.deepEqual(posts, [cancelUrl], "the authority GET is still pending")
      assert.equal(stopSettled, false)
      if (fallbackOwner === "changed visit") visit = { ...visit, conversationId: "B", visitGeneration: 2 }
      if (fallbackOwner === "successor") {
        registry.unregister(context, controller)
        currentController = new AbortController()
        currentRunId = "run-successor"
        assert.equal(registry.register(context, { kind: "exclusive", controller: currentController }), true)
        assert.equal(registry.setServerRunId(context.conversationKey, currentRunId), true)
        visible = buildCodevalancheAgentStudioProjection({ state: { ...runningState, runId: currentRunId } })
      }
      refreshReply.resolve()
      await stopCompletion
    } else {
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(stopSettled, true, "the native Stop acknowledgement does not wait on a pending queue read")
    }
    assertStillRunning()
    assert.deepEqual(snapshot.rows, [row])
    assert.ok(queueIntents.every((kind) => kind === "pause"))
    assert.deepEqual(errors, [])
    assert.equal(refreshes, 0, "an acknowledgement must not detach by refreshing the route")
    if (nativeReceipt) {
      assert.equal(visible, projection, "the motor will publish the next state")
      assert.deepEqual(posts, [cancelUrl], "the motor already paused the queue in its Stop acknowledgement")
      assert.deepEqual(queueIntents, [], "the native receipt needs no queue pause POST")
      assert.deepEqual(queueReadsAfterReceipt, [context.conversationId], "one authorized queue refresh follows the receipt")
      assert.deepEqual(queueSnapshots, [], "the renderer waits for the motor's queue snapshot")
      refreshReply.resolve()
      await refreshResult
      assert.deepEqual(queueSnapshots, [snapshot], "the queue authority applies the paused snapshot with the same rows")
      assertStillRunning()
    } else if (fallbackOwner) {
      assert.deepEqual(posts, ownerChanged ? [cancelUrl] : [cancelUrl, queueUrl],
        "only the same run in the same visit may post a pause after the GET")
    } else {
      assert.ok(queueIntents.includes("pause"), "an older engine without the receipt still needs the queue pause")
    }
    assert.equal(snapshot.dispatchPaused, !ownerChanged)
  } finally {
    refreshReply.resolve()
    cancelResponse.resolve(Response.json({ ok: true, state: { status: "cancel_requested" } }))
    await Promise.allSettled([stopCompletion, refreshResult])
    globalThis.fetch = originalFetch
    registry.unregister(context, currentController)
  }
}

test("the real Stop owner keeps its stream, registry and queued rows through a shared pending acknowledgement", async () => {
  await assertPendingComposerStop(false)
})

test("a native pending composer Stop uses the motor's queue pause receipt without a second POST", async () => {
  await assertPendingComposerStop(true)
})

for (const owner of ["same owner", "changed visit", "successor"] as const) {
  test(`a legacy composer Stop rechecks the ${owner} after its held queue read`, async () => {
    await assertPendingComposerStop(false, owner)
  })
}

test("a REFUSED cancellation does not stop the run", async () => {
  const h = harness(async () => ({ ok: false, error: "run_not_found" }))
  const outcome = await h.run()
  assert.equal(outcome.stopped, false, "the UI must not go idle on a refused cancel")
  // Lot G — G1 (UI-14 part 2): a machine code is not a cause a person can read;
  // the Studio sentence says the run is still active (a server's words would follow it).
  assert.equal(outcome.error, AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE)
  assert.deepEqual(h.disposed, [], "a queue must not be disposed for a run that is still alive")
})

test("a THROWN cancellation does not stop the run", async () => {
  const h = harness(async () => {
    throw new Error("network down")
  })
  const outcome = await h.run()
  assert.equal(outcome.stopped, false, "a transport failure is not a cancellation")
  // Lot G — G1 (UI-14 part 2): the transport's cause follows the Studio sentence.
  const english = createCodevalancheTranslator("en")
  assert.equal(translateCodevalancheStudioDisplayMessage(outcome.error!, english), english.t("studio.controls.failureWithReason", { message: english.t("studio.runRefusal.stopUnreachable"), reason: "network down" }))
  assert.deepEqual(h.disposed, [])
})

test("an ok response in an UNEXPECTED state does not stop the run", async () => {
  // The dangerous case: the server answered, so `ok` is true, but it did not
  // say the run is cancelling. Reading that as success is how a live agent gets
  // reported as stopped.
  for (const status of ["running", "awaiting_approval", null, undefined]) {
    const h = harness(async () => ({ ok: true, state: { status: status ?? null } }))
    const outcome = await h.run()
    assert.equal(outcome.stopped, false, `status ${String(status)} is not a confirmed stop`)
    assert.equal(outcome.error, AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE)
    assert.deepEqual(h.disposed, [])
  }
})

test("a missing state block is unconfirmed, not confirmed", async () => {
  const h = harness(async () => ({ ok: true }))
  const outcome = await h.run()
  assert.equal(outcome.stopped, false, "absent evidence is not evidence of a stop")
  assert.equal(outcome.error, AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE)
})

test("the unconfirmed message tells the user the run is still active", async () => {
  // The message is the whole user-facing value of this change, so it is pinned.
  // Lot G — G1 (UI-14 part 2): it is a Studio message now, read in the reader's language.
  assert.match(translateCodevalancheStudioDisplayMessage(AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE), /still active/i)
  assert.match(translateCodevalancheStudioDisplayMessage(AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE), /try stop again/i)
})

test("Stop during admission is consumed once by the exact conversation's server run", async () => {
  const latch = createAgentChatAdmissionCancelLatch()
  const cancelled: string[] = []
  latch.request("workspace:conversation-a", async (runId) => {
    cancelled.push(runId)
    return true
  })

  assert.equal(await latch.consume("workspace:conversation-b", "run-b"), false)
  assert.equal(await latch.consume("workspace:conversation-a", "run-a"), true)
  assert.equal(await latch.consume("workspace:conversation-a", "run-a-again"), false)
  assert.deepEqual(cancelled, ["run-a"])
})

test("a second Stop shares the admission cancellation already in flight", async () => {
  const latch = createAgentChatAdmissionCancelLatch()
  let release!: (value: boolean) => void
  const pending = new Promise<boolean>((resolve) => { release = resolve })
  let cancelCalls = 0
  const cancel = async () => {
    cancelCalls += 1
    return pending
  }
  latch.request("workspace:conversation-a", cancel)

  const admitted = latch.consume("workspace:conversation-a", "run-a")
  const secondStop = latch.cancel("workspace:conversation-a", "run-a", cancel)
  assert.equal(cancelCalls, 1)
  release(true)
  assert.deepEqual(await Promise.all([admitted, secondStop]), [true, true])
  assert.equal(cancelCalls, 1)
})

test("one pending Send attempt carries double Escape across conversation materialization", async () => {
  const latch = createAgentChatAdmissionCancelLatch()
  const attempt = Symbol("draft-to-conversation")
  const otherAttempt = Symbol("unrelated-conversation")
  const cancelled: string[] = []
  let release!: (confirmed: boolean) => void
  const confirmation = new Promise<boolean>((resolve) => { release = resolve })
  const cancel = async (runId: string) => {
    cancelled.push(runId)
    return confirmation
  }
  latch.markAttempt("workspace:draft-new", attempt)
  latch.requestAttempt(attempt, cancel)
  latch.markAttempt("workspace:materialized", attempt)
  assert.equal(latch.attemptFor("workspace:draft-new"), attempt)
  assert.equal(latch.attemptFor("workspace:materialized"), attempt)
  assert.equal(latch.hasPendingStop(attempt), true, "adding an alias preserves the queued Stop")
  assert.equal(latch.hasPendingInitialStart("workspace:draft-new"), true)
  assert.equal(latch.hasPendingInitialStart("workspace:materialized"), true)
  const scope = { workspaceId: "workspace", conversationId: "materialized", conversationKey: "workspace:materialized" }
  latch.requestAttempt(attempt, cancel)
  assert.equal(await latch.consumeAttempt(otherAttempt, "run-other", scope), false)
  const admitted = latch.consumeAttempt(attempt, "run-admitted", scope)
  assert.equal(latch.hasPendingInitialStart("workspace:draft-new"), false)
  assert.equal(latch.hasPendingInitialStart("workspace:materialized"), false)
  const retargeted = latch.consumeAttempt(attempt, "run-retargeted", scope)
  const repeated = latch.requestAttempt(attempt, cancel)
  release(true)
  assert.deepEqual(await Promise.all([admitted, retargeted, repeated]), [true, false, true])
  assert.equal(await latch.consumeAttempt(attempt, "run-admitted", scope), false)
  assert.deepEqual(cancelled, ["run-admitted"], "the repeated Stop shares the first exact run's cancellation")
})

test("a failed initial start retires its Stop intent before another attempt", async () => {
  const latch = createAgentChatAdmissionCancelLatch()
  const failed = Symbol("failed")
  const next = Symbol("next")
  const cancelled: string[] = []
  latch.markAttempt("workspace:draft-new", failed)
  latch.requestAttempt(failed, async (runId) => { cancelled.push(runId); return true })
  latch.clearAttempt(failed)
  assert.equal(latch.hasPendingInitialStart("workspace:draft-new"), false)
  const scope = { workspaceId: "workspace", conversationId: "materialized", conversationKey: "workspace:materialized" }
  assert.equal(await latch.consumeAttempt(failed, "run-late-failed", scope), false)
  latch.markAttempt("workspace:draft-new", next)
  latch.requestAttempt(next, async (runId) => { cancelled.push(runId); return true })
  assert.equal(await latch.consumeAttempt(next, "run-next", scope), true)
  assert.deepEqual(cancelled, ["run-next"])
})

test("Stop after the start ID is known still targets that attempt before conversation navigation", async () => {
  const latch = createAgentChatAdmissionCancelLatch()
  const attempt = Symbol("materialized-but-not-navigated")
  latch.markAttempt("workspace:draft-new", attempt)
  const scope = { workspaceId: "workspace", conversationId: "materialized", conversationKey: "workspace:materialized" }
  assert.equal(await latch.consumeAttempt(attempt, "run-exact", scope), false)
  const cancelled: string[] = []
  const result = latch.requestAttempt(attempt, async (runId) => { cancelled.push(runId); return true })
  assert.equal(await result, true)
  assert.deepEqual(cancelled, ["run-exact"])
  latch.clearAttempt(attempt)
  assert.equal(await latch.consumeAttempt(attempt, "run-other", scope), false)
})

test("Stop during draft admission pauses only the materialized conversation and cancels its exact run", async () => {
  const filename = "app/studio/_components/containers/agentChatStopRunActions.ts"
  const source = await fs.readFile(filename, "utf8")
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let declaration = ""
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "handleStopAgentRun") declaration = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  const latch = createAgentChatAdmissionCancelLatch()
  const attempt = Symbol("draft-start")
  latch.markAttempt("workspace:draft-new", attempt)
  let activeContext = { workspaceId: "workspace", conversationId: "draft-new", conversationKey: "workspace:draft-new" }
  const paused: unknown[] = [], cancelled: string[] = [], aborted: string[] = [], stopped: string[] = []
  const draftProjection = { runId: "unrelated-previous-run", status: "running" }
  const bindings = {
    // 12 Nov 2026: a Stop whose run had ended may stop the run going instead; none here.
    readRunningRuns: undefined, now: undefined, selectAgentChatStopSuccessorRun: () => null, isCodevalancheDesktopAgentRunLiveStatus,
    // The local Stop feedback is covered by the presentation probe.
    beginStopFeedback: undefined,
    setDesktopAgentProjection: () => {},
    captureGoalScope: () => ({ workspaceId: "workspace", conversationId: "draft-new", visitGeneration: 1 }),
    isGoalScopeCurrent: () => true,
    activeConversationKey: "workspace:draft-new",
    getActiveRunContext: () => activeContext,
    pauseAgentChatConversationQueue: async (scope: unknown) => { paused.push(scope) },
    activeStudioRunRegistry: { getServerRunId: () => null, getController: () => null, abort: (key: string) => aborted.push(key) },
    desktopAgentProjection: draftProjection,
    readDesktopAgentProjection: (key = "workspace:draft-new") => key === "workspace:draft-new" ? draftProjection : null,
    readPendingHandoffRunId: () => null,
    runningWorkReceipt: undefined,
    viewFor: () => undefined,
    // C0: no journal watch here; the cancel answer confirms the Stop.
    watchDurableStop: undefined,
    prepareCodevalancheAgentRunCancel, requestCodevalancheAgentRunCancel,
    recovery: undefined,
    admissionCancelLatchRef: { current: latch },
    noteAgentChatPersonStop,
    createRequestId,
    codevalancheRouteFetch: composerStopTransport(async ({ runId }) => {
      cancelled.push(runId)
      return { ok: true, state: { status: "cancelled" } }
    }),
    stopAgentChatDesktopRun, fetch: () => {}, dispatchChatActionForConversation: (key: string) => { stopped.push(key) },
    startTransition: (callback: () => void) => callback(), router: { refresh() {} },
    dispatchCodevalancheStudioWorkspaceFilesChanged: () => {},
    input: { setError: (message: string) => { throw new Error(message) } },
  }
  const code = ts.transpileModule(declaration, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const handle = new Function(...Object.keys(bindings), `${code}; return handleStopAgentRun`)(...Object.values(bindings))
  await handle()
  assert.deepEqual(paused, [], "the draft is not a durable queue scope")
  assert.deepEqual(cancelled, [], "Stop intent is not a confirmed Stop")
  assert.deepEqual(stopped, [], "the UI cannot claim Stopped before server confirmation")
  activeContext = { workspaceId: "workspace", conversationId: "other", conversationKey: "workspace:other" }
  await latch.consumeAttempt(attempt, "run-materialized", {
    workspaceId: "workspace", conversationId: "conversation-new", conversationKey: "workspace:conversation-new",
  })
  assert.deepEqual(paused, [{ workspaceId: "workspace", conversationId: "conversation-new" }])
  assert.deepEqual(cancelled, ["run-materialized"])
  assert.deepEqual(aborted, ["workspace:conversation-new"])
  assert.deepEqual(stopped, ["workspace:conversation-new"])
})

test("production submit, protocol start, and Stop preserve one attempt across materialization", async () => {
  const ownerFiles = [
    ["agentChatSubmitAdmissionActions.ts", "createAgentChatSubmitAdmissionActions", "readStartedSends", "startedSendsByOwner",
      "openSubmissionSlot", "releaseSubmissionSlotIfIdle"],
    ["agentChatDesktopProtocolDraftActions.ts", "createAgentChatDesktopProtocolDraftActions"],
    ["agentChatStopRunActions.ts", "createAgentChatStopRunActions"],
  ] as const
  const declarations: string[] = []
  for (const [name, ...dependencies] of ownerFiles) {
    const filename = `app/studio/_components/containers/${name}`
    const tree = ts.createSourceFile(filename, await fs.readFile(filename, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    for (const dependency of dependencies) {
      const declaration = tree.statements.find(node => {
        if (ts.isFunctionDeclaration(node)) return node.name?.text === dependency
        return ts.isVariableStatement(node) && node.declarationList.declarations.some(binding =>
          ts.isIdentifier(binding.name) && binding.name.text === dependency)
      })
      assert.ok(declaration, `${dependency} exists in the production module`)
      declarations.push(declaration.getText(tree).replace(/^export\s+/, ""))
    }
  }
  // Mock only the dynamic lifecycle boundary. Admission, token forwarding,
  // onServerRunStarted, Stop, and latch bookkeeping run from production source.
  const code = ts.transpileModule(declarations.join("\n").replace(
    'await import("./agentChatDesktopProtocolRunLifecycle")', "await loadLifecycle()",
  ), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  assert.ok(code.includes("loadLifecycle()"))

  async function scenario(stopBeforeMaterialization: boolean, startAccepted: boolean) {
    const draftContext = { workspaceId: "workspace", conversationId: "draft-new", conversationKey: "workspace:draft-new" }
    const actualContext = { workspaceId: "workspace", conversationId: "conversation-new", conversationKey: "workspace:conversation-new" }
    const ticket = { conversationKey: draftContext.conversationKey, modelAuthorityIdentity: "account" }
    const latch = createAgentChatAdmissionCancelLatch()
    const paused: unknown[] = [], cancelled: string[] = [], aborted: string[] = [], started: string[] = []
    let releaseMaterialization!: () => void
    const materialization = new Promise<{ draft: unknown; runContext: typeof actualContext }>((resolve) => {
      releaseMaterialization = () => resolve({ draft, runContext: actualContext })
    })
    let protocolSettled: Promise<void> | null = null
    const draft = { id: "draft-1", conversationId: "draft-new", body: "Ship it", attachments: [], mode: "agent",
      modelChoice: { connectionId: "connection", modelId: "test", harnessId: "codex" } }
    const registry = {
      hasBlocking: () => false,
      getServerRunId: () => null,
      getController: () => null,
      abort: (key: string) => { aborted.push(key) },
    }
    const input = {
      selectedWorkspace: { id: "workspace", rootDir: "C:/fixture", name: "Fixture" },
      conversationId: "draft-new", setError: () => {}, onConversationRunStateChange: () => {},
    }
    const bindings = {
      loadLifecycle: async () => ({ runAgentChatDesktopProtocolLifecycle: async (ports: {
        onServerRunStarted: (input: { runContext: typeof actualContext; runId: string }) => Promise<void>
      }) => {
        if (startAccepted) {
          started.push("run-final")
          await ports.onServerRunStarted({ runContext: actualContext, runId: "run-final" })
        }
      } }),
      beginAgentChatSubmissionPresentation: () => null,
      settleAgentChatSubmissionPresentation: () => null,
      isDraftWorkspaceConversationId,
      beginStudioConversationChatDraftAuthorityHandoff: () => true,
      retargetStudioConversationChatDraftAuthority: () => true,
      buildStudioConversationHref: () => "/fixture/conversation-new",
      isCodevalancheDesktopRunnableLocalChatModel: () => false,
      resolveCodevalancheDesktopStudioWorkspaceRoot: () => "C:/fixture",
      readCodevalancheDesktopModeFromGlobal: () => ({ enabled: true }),
      agentChatDraftHasExactModelChoice,
      selectAgentChatRunRoute,
      // Connections: a captured Automatic choice routes through its own selection (real production helpers).
      selectAgentChatRunChoiceRoute, isCodevalancheAgentDefaultRunChoice, readCodevalancheAgentDefaultRunSelection,
      resolveStudioSubmittedDraftActiveRunKind: () => "exclusive",
      studioT: (key: string) => key,
      DRAFT_WORKSPACE_CONVERSATION_ID,
      CHAT_RESET: "chat/resetRunningProgress", CHAT_PENDING: "chat/setPendingPrompt",
      emitCodevalancheDesktopUserQuestionNotification: () => {},
      pauseAgentChatConversationQueue: async (scope: unknown) => { paused.push(scope) },
      noteAgentChatPersonStop,
      createRequestId, isCodevalancheDesktopAgentRunLiveStatus, createCodevalancheStudioMessage,
      AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE,
      codevalancheRouteFetch: composerStopTransport(async ({ runId }) => {
        cancelled.push(runId)
        return { ok: true, state: { status: "cancelled" } }
      }),
      stopAgentChatDesktopRun,
      startTransition: (fn: () => void) => fn(),
      dispatchCodevalancheStudioWorkspaceFilesChanged: () => {},
      prepareCodevalancheAgentRunCancel, requestCodevalancheAgentRunCancel,
      startCodevalancheAgentStudioExternalRun,
      resolveAlternateModelContinuationGoal,
    }
    const factories = new Function(...Object.keys(bindings), `${code}; return {
      createAgentChatSubmitAdmissionActions, createAgentChatDesktopProtocolDraftActions, createAgentChatStopRunActions
    }`)(...Object.values(bindings))
    const protocol = factories.createAgentChatDesktopProtocolDraftActions({
      input, directRunServerRunIdsRef: { current: new Map() }, getActiveRunContext: () => draftContext,
      createRunPresentationScope: () => ({ setError: () => {}, setToast: () => {} }),
      captureComposerDraftHydrationState: () => ({ isContentCurrent: () => true }),
      clearDesktopAgentProjectionForNewRun: () => {}, isRunModelAuthorityCurrent: () => true,
      beginModelAuthorityContinuation: () => ({ controller: new AbortController(), finish: () => {} }),
      resolveRunnableActiveGoalForRun: () => null, activeStudioRunRegistry: registry,
      getConversationChatState: () => ({}), dispatchChatActionForConversation: () => {},
      admissionCancelLatchRef: { current: latch }, markQueuedClaimStarted: async () => {},
    })
    const submit = factories.createAgentChatSubmitAdmissionActions({
      input, router: { push: () => {}, refresh: () => {} },
      isSubmittingRef: { current: new Map() }, admissionCancelLatchRef: { current: latch },
      setSubmissionPresentation: () => {}, materializingDraftsRef: { current: { open: () => ({ settle: () => {} }) } },
      activeStudioRunRegistry: registry, adoptActiveRunContext: () => {}, getActiveRunContext: () => draftContext,
      activeConversationKeyRef: { current: draftContext.conversationKey }, dispatchChatActionForConversation: () => {},
      latestModelAuthorityIdentityRef: { current: "account" }, latestModelAuthoritySurfaceRef: { current: ticket },
      captureCurrentModelAuthorityTicket: () => ticket, isModelAuthorityTicketCurrent: () => true,
      isRunModelAuthorityCurrent: () => true, runWithCurrentModelAuthority: () => ({ started: true }),
      beginModelAuthorityContinuation: () => ({ finish: () => {} }), patchActiveComposerDraft: () => {},
      createRunPresentationScope: () => ({ setError: () => {} }),
      materializeDraftConversationForSubmit: () => materialization,
      restoreSubmittedDraftToComposer: () => {},
      runCodevalancheDesktopAgentProtocolDraft: (...args: unknown[]) => {
        protocolSettled = protocol.runCodevalancheDesktopAgentProtocolDraft(...args)
        return protocolSettled
      },
    })
    const stop = factories.createAgentChatStopRunActions({
      captureGoalScope: () => ({ workspaceId: "workspace", conversationId: "draft-new", visitGeneration: 1 }),
      isGoalScopeCurrent: () => true, getActiveRunContext: () => draftContext, input,
      activeStudioRunRegistry: registry, activeConversationKey: draftContext.conversationKey,
      desktopAgentProjection: null, readDesktopAgentProjection: () => null, setDesktopAgentProjection: () => {},
      dispatchChatActionForConversation: () => {}, router: { refresh: () => {} },
      admissionCancelLatchRef: { current: latch },
    })
    const submitted = submit.submitDraftAfterPermission({
      isPermissionPolicyCurrent: () => true, draft, submittedModelId: "codex/test",
      submittedModel: null, modelAuthorityTicket: ticket,
    })
    assert.equal(latch.hasPendingInitialStart(draftContext.conversationKey), true)
    if (stopBeforeMaterialization) {
      await stop.handleStopAgentRun()
      assert.deepEqual(paused, [], "draft queue cannot be paused")
      assert.deepEqual(cancelled, [], "Stop waits for a proven run ID")
    }
    releaseMaterialization()
    assert.equal(await submitted, true)
    assert.ok(protocolSettled, "production admission forwarded into the protocol owner")
    await protocolSettled
    assert.equal(latch.hasPendingInitialStart(draftContext.conversationKey), false,
      "the real protocol finally retires the attempt")
    return { paused, cancelled, aborted, started }
  }

  const stopped = await scenario(true, true)
  assert.deepEqual(stopped.started, ["run-final"])
  assert.deepEqual(stopped.paused, [{ workspaceId: "workspace", conversationId: "conversation-new" }])
  assert.deepEqual(stopped.cancelled, ["run-final"])
  assert.deepEqual(stopped.aborted, ["workspace:conversation-new"])
  const failedStart = await scenario(true, false)
  assert.deepEqual(failedStart.cancelled, [])
  assert.deepEqual(failedStart.paused, [])
  const ordinaryStart = await scenario(false, true)
  assert.deepEqual(ordinaryStart.cancelled, [])
  assert.deepEqual(ordinaryStart.paused, [])
})

test("the actual composer Stop handler cancels a restored server run without an admission registry entry", async () => {
  const filename = "app/studio/_components/containers/agentChatStopRunActions.ts"
  const source = await fs.readFile(filename, "utf8")
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let declaration = ""
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "handleStopAgentRun") declaration = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(declaration)
  const cancelled: string[] = [], aborted: string[] = [], disposed: string[] = []
  const shown = { runId: "restored-A", status: "running" }
  const bindings = {
    // 12 Nov 2026: a Stop whose run had ended may stop the run going instead; none here.
    readRunningRuns: undefined, now: undefined, selectAgentChatStopSuccessorRun: () => null, isCodevalancheDesktopAgentRunLiveStatus,
    // The local Stop feedback is covered by the presentation probe.
    beginStopFeedback: undefined,
    setDesktopAgentProjection: () => {},
    captureGoalScope: () => ({ workspaceId: "workspace", conversationId: "A", visitGeneration: 1 }),
    isGoalScopeCurrent: () => true,
    activeConversationKey: "workspace:A",
    getActiveRunContext: () => ({ workspaceId: "workspace", conversationId: "A", conversationKey: "workspace:A" }),
    queueAuthority: { captureExpectation: () => ({ sequence: 1 }) },
    pauseAgentChatConversationQueue: async () => {},
    activeStudioRunRegistry: { getServerRunId: () => null, getController: () => null, abort: (key: string) => aborted.push(key) },
    desktopAgentProjection: shown,
    readDesktopAgentProjection: () => shown,
    readPendingHandoffRunId: () => null,
    runningWorkReceipt: undefined,
    viewFor: () => undefined,
    // C0: no journal watch here; the cancel answer confirms the Stop.
    watchDurableStop: undefined,
    prepareCodevalancheAgentRunCancel, requestCodevalancheAgentRunCancel,
    recovery: undefined,
    noteAgentChatPersonStop,
    createRequestId,
    codevalancheRouteFetch: composerStopTransport(async ({ runId }) => { cancelled.push(runId); return { ok: true, state: { status: "cancelled" } } }),
    cancelAgentChatConversationQueueForRun: async ({ serverRunId }: { serverRunId: string }) => { disposed.push(serverRunId) },
    admissionCancelLatchRef: { current: createAgentChatAdmissionCancelLatch() },
    stopAgentChatDesktopRun, fetch: () => {}, dispatchChatActionForConversation: () => {},
    startTransition: (callback: () => void) => callback(), router: { refresh() {} },
    dispatchCodevalancheStudioWorkspaceFilesChanged: () => {},
    input: { setError: (message: string) => { throw new Error(message) } },
  }
  const code = ts.transpileModule(declaration, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const handle = new Function(...Object.keys(bindings), `${code}; return handleStopAgentRun`)(...Object.values(bindings))
  await handle()
  assert.deepEqual(cancelled, ["restored-A"])
  // Stop ends the turn, never the queue behind it (owner, 0.2.7055).
  assert.deepEqual(disposed, [])
  assert.deepEqual(aborted, ["workspace:A"], "another task's controller is never aborted")
})

test("Stop persists the captured queue scope while admission has no server run ID", async () => {
  const filename = "app/studio/_components/containers/agentChatStopRunActions.ts"
  const source = await fs.readFile(filename, "utf8")
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let declaration = ""
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "handleStopAgentRun") declaration = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(declaration)
  const scopes: unknown[] = [], latched: symbol[] = []
  const attempt = Symbol("pending-admission-A")
  let finishPause!: () => void
  const pending = new Promise<void>((resolve) => { finishPause = resolve })
  const bindings = {
    // 12 Nov 2026: a Stop whose run had ended may stop the run going instead; none here.
    readRunningRuns: undefined, now: undefined, selectAgentChatStopSuccessorRun: () => null, isCodevalancheDesktopAgentRunLiveStatus,
    // The local Stop feedback is covered by the presentation probe.
    beginStopFeedback: undefined,
    setDesktopAgentProjection: () => {},
    captureGoalScope: () => ({ workspaceId: "workspace", conversationId: "A", visitGeneration: 1 }),
    isGoalScopeCurrent: () => true,
    activeConversationKey: "workspace:A",
    getActiveRunContext: () => ({ workspaceId: "workspace", conversationId: "A", conversationKey: "workspace:A" }),
    pauseAgentChatConversationQueue: (scope: unknown) => { scopes.push(scope); return pending },
    noteAgentChatPersonStop,
    createRequestId,
    activeStudioRunRegistry: { getServerRunId: () => null }, desktopAgentProjection: null, readDesktopAgentProjection: () => null,
    readPendingHandoffRunId: () => null,
    runningWorkReceipt: undefined,
    viewFor: () => undefined,
    // C0: no journal watch here; the cancel answer confirms the Stop.
    watchDurableStop: undefined,
    recovery: undefined,
    admissionCancelLatchRef: { current: {
      attemptFor: () => attempt,
      requestAttempt: (token: symbol) => { latched.push(token) },
    } },
    input: { setError: (message: string) => { throw new Error(message) } },
  }
  const code = ts.transpileModule(declaration, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const handle = new Function(...Object.keys(bindings), `${code}; return handleStopAgentRun`)(...Object.values(bindings))
  const stopping = handle()
  assert.deepEqual(scopes, [{ workspaceId: "workspace", conversationId: "A" }])
  assert.deepEqual(latched, [attempt], "run cancellation targets the exact admission without waiting for the queue roundtrip")
  finishPause()
  await stopping
})

async function bindRetryHandler(options: {
  retry?: () => Promise<boolean>
  refresh?: () => Promise<void>
  hasTicket?: boolean
} = {}) {
  const filename = "app/studio/_components/containers/AgentChatContainer.tsx"
  const source = await fs.readFile(filename, "utf8")
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let declaration = ""
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "handleRetryQueuedPrompt") declaration = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(declaration, "exercise the actual composer Retry handler")
  const calls: string[] = []
  const errors: unknown[] = []
  const ticket = { conversationKey: "workspace:A" }
  let current = true
  const bindings = {
    createCodevalancheStudioMessage,
    captureCurrentModelAuthorityTicket: () => options.hasTicket === false ? null : ticket,
    isModelAuthorityTicketCurrent: (candidate: unknown) => current && candidate === ticket,
    queueAuthority: {
      retryByPromptId: async (id: string) => { calls.push(`retry:${id}`); return options.retry ? options.retry() : true },
      promoteByPromptId: () => assert.fail("Retry must not split promotion from resume"),
      resume: () => assert.fail("Retry must not resume separately"),
      refresh: async () => { calls.push("refresh"); await options.refresh?.() },
    },
    exhaustedQueueHeadKeys: new Set(["workspace:A:first", "workspace:A:chosen"]),
    isQueueHeadRowKeyFor: (key: string, id: string) => key.endsWith(`:${id}`),
    queueHydrationDrainCoordinatorRef: { current: { forgetHead: (key: string) => calls.push(`forget:${key}`) } },
    input: { setError: (message: unknown) => { errors.push(message); calls.push(message === null ? "clear-error" : "unconfirmed-error") } },
  }
  const code = ts.transpileModule(declaration, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const handle = new Function(...Object.keys(bindings), `${code}; return handleRetryQueuedPrompt`)(...Object.values(bindings))
  return { handle, calls, errors, leaveConversation: () => { current = false } }
}

test("confirmed atomic Retry leaves renderer drain bookkeeping retired", async () => {
  const probe = await bindRetryHandler()
  await probe.handle("chosen")
  assert.deepEqual(probe.calls, ["retry:chosen", "clear-error", "refresh"])
  assert.deepEqual(probe.errors, [null])
})

for (const outcome of ["refused", "response-lost"] as const) {
  test(`Retry ${outcome} refreshes without claiming success or resetting the drain budget`, async () => {
    const probe = await bindRetryHandler({ retry: async () => {
      if (outcome === "response-lost") throw new Error("response lost after possible commit")
      return false
    } })
    await probe.handle("chosen")
    assert.deepEqual(probe.calls, ["retry:chosen", "refresh", "unconfirmed-error"])
    assert.deepEqual(probe.errors, [createCodevalancheStudioMessage("studio.core.queueRetryUnconfirmed")])
  })
}

test("Retry settling after navigation cannot reset another conversation's budget or feedback", async () => {
  for (const accepted of [true, false]) {
    let settle!: (accepted: boolean) => void
    const pending = new Promise<boolean>((resolve) => { settle = resolve })
    const probe = await bindRetryHandler({ retry: () => pending })
    const action = probe.handle("chosen")
    probe.leaveConversation()
    settle(accepted)
    await action
    assert.deepEqual(probe.calls, ["retry:chosen"])
    assert.deepEqual(probe.errors, [])
  }
})

test("navigation during an unconfirmed Retry refresh fences its delayed error", async () => {
  let finishRefresh!: () => void
  let startedRefresh!: () => void
  const started = new Promise<void>((resolve) => { startedRefresh = resolve })
  const pending = new Promise<void>((resolve) => { finishRefresh = resolve })
  const probe = await bindRetryHandler({ retry: async () => false, refresh: () => {
    startedRefresh()
    return pending
  } })
  const action = probe.handle("chosen")
  await started
  probe.leaveConversation()
  finishRefresh()
  await action
  assert.deepEqual(probe.calls, ["retry:chosen", "refresh"])
  assert.deepEqual(probe.errors, [])
})

test("Retry without a current conversation ticket performs no queue command", async () => {
  const probe = await bindRetryHandler({ hasTicket: false })
  await probe.handle("chosen")
  assert.deepEqual(probe.calls, [])
  assert.deepEqual(probe.errors, [])
})

for (const confirmed of [true, false]) test(`the actual goal Stop response cannot mutate a new visit (${confirmed ? "confirmed" : "refused"})`, async () => {
  const filename = "app/studio/_components/containers/agentChatStopRunActions.ts"
  const source = await fs.readFile(filename, "utf8")
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let declaration = ""
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "handleStopAgentRun") declaration = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  let resolveCancel!: (value: unknown) => void
  const response = new Promise(resolve => { resolveCancel = resolve })
  let current = true
  let currentRunId = "run-A"
  const cancellations: string[] = [], mutations: string[] = []
  const shown = { runId: "run-A", status: "running" }
  const bindings = {
    // 12 Nov 2026: a Stop whose run had ended may stop the run going instead; none here.
    readRunningRuns: undefined, now: undefined, selectAgentChatStopSuccessorRun: () => null, isCodevalancheDesktopAgentRunLiveStatus,
    // The local Stop feedback is covered by the presentation probe.
    beginStopFeedback: undefined,
    setDesktopAgentProjection: () => {},
    isGoalScopeCurrent: () => current,
    activeConversationKey: "workspace:A",
    getActiveRunContext: () => ({ workspaceId: "workspace", conversationId: "A", conversationKey: "workspace:A" }),
    pauseAgentChatConversationQueue: async () => {},
    activeStudioRunRegistry: { getServerRunId: () => currentRunId, getController: () => null, abort: () => mutations.push("abort") },
    desktopAgentProjection: shown,
    readDesktopAgentProjection: () => shown,
    readPendingHandoffRunId: () => null,
    runningWorkReceipt: undefined,
    viewFor: () => undefined,
    // C0: no journal watch here; the cancel answer confirms the Stop.
    watchDurableStop: undefined,
    prepareCodevalancheAgentRunCancel, requestCodevalancheAgentRunCancel,
    recovery: undefined,
    noteAgentChatPersonStop,
    createRequestId,
    codevalancheRouteFetch: composerStopTransport(async ({ runId }) => { cancellations.push(runId); return response }),
    admissionCancelLatchRef: { current: createAgentChatAdmissionCancelLatch() },
    stopAgentChatDesktopRun, fetch: () => {}, dispatchChatActionForConversation: () => mutations.push("dispatch"),
    startTransition: (callback: () => void) => callback(), router: { refresh() { mutations.push("refresh") } },
    dispatchCodevalancheStudioWorkspaceFilesChanged: () => mutations.push("files"),
    input: { setError: () => mutations.push("error") },
    AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE: "unconfirmed",
  }
  const code = ts.transpileModule(declaration, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const handle = new Function(...Object.keys(bindings), `${code}; return handleStopAgentRun`)(...Object.values(bindings))
  const pending = handle({ scope: { workspaceId: "workspace", conversationId: "A", visitGeneration: 1 }, desktopRunId: "run-A", runId: "run-A" })
  current = false
  currentRunId = "run-B"
  resolveCancel(confirmed ? { ok: true, state: { status: "cancelled" } } : { ok: false, error: "refused" })
  await pending
  assert.deepEqual(cancellations, ["run-A"])
  assert.deepEqual(mutations, [], "the captured run may be cancelled, but a new visit owns its own UI and running state")
})
