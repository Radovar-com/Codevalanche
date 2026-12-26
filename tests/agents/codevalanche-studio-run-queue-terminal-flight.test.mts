import assert from "node:assert/strict"
import test from "node:test"
import {
  createAgentChatQueueClaimLedger,
  createAgentChatQueueSettlement,
  type AgentChatQueueSettlementPorts,
} from "../../app/studio/_components/containers/agentChatQueueSettlement.ts"

const context = {
  conversationKey: "ws:conv", workspaceId: "ws", conversationId: "conv", selectedPath: null, projectContext: null,
}
const key = context.conversationKey

function receipt() {
  return { entered: Promise.withResolvers<void>(), reply: Promise.withResolvers<boolean>() }
}

function windowWithQueue() {
  const ledger = createAgentChatQueueClaimLedger()
  const calls: string[] = []
  const outcomes: string[] = []
  const replies = new Map<string, ReturnType<typeof receipt>>()
  const ports: AgentChatQueueSettlementPorts = {
    input: {
      selectedWorkspace: {}, setError: () => assert.fail("unexpected error"),
      onConversationRunStateChange: (_, state) => outcomes.push(state),
    },
    queueClaimLedgerRef: { current: ledger },
    activeConversationKeyRef: { current: key },
    activeStudioRunRegistry: { isActive: () => false },
    beginModelAuthorityContinuation: () => null,
    isModelAuthorityTicketCurrent: () => true,
    getActiveRunContext: () => context,
    createRunPresentationScope: () => assert.fail("unexpected presentation"),
    dispatchChatActionForConversation: () => {},
    setDesktopAgentProjectionForConversation: () => assert.fail("unexpected projection"),
    setStudioFeedbackToast: () => assert.fail("unexpected toast"),
    applyObservedQueueSnapshot: () => "published",
    isQueueSnapshotCurrent: () => true,
    settleAgentChatQueueHeadClaim: async request => {
      assert.equal(request.action, "complete_claim")
      const id = request.claim.rowId
      assert.equal(request.serverRunId, "run-" + id)
      const pending = replies.get(id)
      assert.ok(pending)
      calls.push(id)
      pending.entered.resolve()
      return pending.reply.promise
    },
  }
  function hold(id: string) {
    ledger.adoptStarted(key, {
      claim: { rowId: id, claimId: "claim-" + id, claimantId: "window", snapshotSha256: id.repeat(64) },
      serverRunId: "run-" + id, serverRunKind: "desktop_agent",
    })
    return nextReply(id)
  }
  function nextReply(id: string) {
    const pending = receipt()
    replies.set(id, pending)
    return pending
  }
  // Each render rebuilds the settlement functions but keeps the window's ledger.
  function finished(id: string) {
    return createAgentChatQueueSettlement(ports).reportRunOutcome(context, true, undefined, { observedRunId: "run-" + id })
  }
  return { calls, outcomes, hold, nextReply, finished, current: () => ledger.get(key) }
}

test("four finished observations across renders share one outstanding completion of the same claim", async () => {
  const view = windowWithQueue()
  const a = view.hold("a")
  const first = view.finished("a")
  await a.entered.promise
  const rest = [view.finished("a"), view.finished("a"), view.finished("a")]
  a.reply.resolve(true)
  assert.deepEqual(await Promise.all([first, ...rest]), [true, true, true, true])
  assert.deepEqual(view.calls, ["a"])
  assert.deepEqual(view.outcomes, ["completed"])
  assert.equal(view.current(), null)
})

test("a refused completion reaches both observers and leaves the same claim free to retry", async () => {
  const view = windowWithQueue()
  const a = view.hold("a")
  const first = view.finished("a")
  await a.entered.promise
  const second = view.finished("a")
  a.reply.resolve(false)
  assert.deepEqual(await Promise.all([first, second]), [false, false])
  assert.equal(view.current()?.observingRun, false)
  assert.deepEqual(view.outcomes, [])
  const retry = view.nextReply("a")
  const retried = view.finished("a")
  await retry.entered.promise
  retry.reply.resolve(true)
  assert.equal(await retried, true)
  assert.deepEqual(view.calls, ["a", "a"])
  assert.deepEqual(view.outcomes, ["completed"])
  assert.equal(view.current(), null)
})

test("a late receipt for A neither blocks B nor drops B's outstanding completion", async () => {
  const view = windowWithQueue()
  const a = view.hold("a")
  const first = view.finished("a")
  await a.entered.promise
  const b = view.hold("b")
  const next = view.finished("b")
  await b.entered.promise
  assert.deepEqual(view.calls, ["a", "b"])
  a.reply.resolve(true)
  assert.equal(await first, true)
  assert.equal(view.current()?.serverRunId, "run-b")
  assert.deepEqual(view.outcomes, [])
  const repeated = view.finished("b")
  b.reply.resolve(true)
  assert.deepEqual(await Promise.all([next, repeated]), [true, true])
  assert.deepEqual(view.calls, ["a", "b"])
  assert.deepEqual(view.outcomes, ["completed"])
  assert.equal(view.current(), null)
})
