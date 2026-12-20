import assert from "node:assert/strict"
import { composerStopTransport } from "../_helpers/composerStopTransport.mts"
import test, { mock } from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

/**
 * C0 (1.1.85.2 probe): Esc must hide Stop within 700 ms. The engine journals `run.cancelled`
 * 0.15-0.3 s after the press and the run's own stream carries it, but the Stop answer comes only
 * after the engine's bookkeeping for the turn, 0.3-0.75 s later; the composer waited for the answer
 * (measured 536, 1116 and 1415 ms). The run's durable `cancelled` is the same confirmation the
 * answer carries, so it ends the turn on screen at once. `cancel_requested` and `interrupted`
 * (a Stop whose effect is unknown) are not confirmations and keep waiting for the answer.
 */

registerRepositoryImportResolution()

const RUN = "run_c0-stopped"
const context = { workspaceId: "cws_c0", conversationId: "cwc_c0", conversationKey: "cws_c0:cwc_c0", selectedPath: null, projectContext: null }

const pending = { answer: null as null | ((value: unknown) => void) }
mock.module("../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts", {
  namedExports: { pauseAgentChatConversationQueue: async () => {} },
})
mock.method(globalThis, "fetch", composerStopTransport(() => new Promise((resolve) => { pending.answer = resolve })))

const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)) }

async function pressStop() {
  const { createAgentChatStopRunActions } = await import("../../app/studio/_components/containers/agentChatStopRunActions.ts")
  const { createAgentChatAdmissionCancelLatch } = await import("../../app/studio/_components/containers/agentChatRunReceipts.ts")
  const events: string[] = []
  const errors: unknown[] = []
  const controller = new AbortController()
  let journal: (() => void) | null = null
  let released = false
  const projection = { runId: RUN, status: "running", pendingApproval: null, pendingUserQuestion: null }
  const scope = { workspaceId: context.workspaceId, conversationId: context.conversationId, visitGeneration: 1 }
  pending.answer = null
  const stop = createAgentChatStopRunActions({
    captureGoalScope: () => scope,
    isGoalScopeCurrent: () => true,
    getActiveRunContext: () => context,
    input: { setError: (message: unknown) => { if (message) errors.push(message) } },
    activeStudioRunRegistry: {
      getServerRunId: () => RUN,
      getController: () => controller,
      abort: (_key: string, reason: unknown) => { events.push(`abort:${String(reason)}`); return true },
    } as never,
    activeConversationKey: context.conversationKey,
    desktopAgentProjection: projection as never,
    readDesktopAgentProjection: () => projection as never,
    setDesktopAgentProjection() {},
    dispatchChatActionForConversation: (_key, action) => { events.push(`${action.type}:${String((action as { isRunning?: unknown }).isRunning)}`) },
    router: { refresh() {} },
    admissionCancelLatchRef: { current: createAgentChatAdmissionCancelLatch() },
    watchDurableStop: (conversationKey, runId) => {
      assert.equal(conversationKey, context.conversationKey)
      assert.equal(runId, RUN)
      return { confirmed: new Promise<void>((resolve) => { journal = resolve }), release: () => { released = true } }
    },
  })
  const done = stop.handleStopAgentRun()
  for (let i = 0; i < 20 && !pending.answer; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(pending.answer, "the cancel request is on its way and has not answered")
  return {
    events, errors, done,
    get released() { return released },
    journalConfirms: () => journal?.(),
    answer: (value: unknown) => pending.answer?.(value),
  }
}

test("the run's durable cancelled ends the turn on screen before the Stop answer arrives", { timeout: 20_000 }, async () => {
  const press = await pressStop()
  assert.deepEqual(press.events, [], "nothing changes while the Stop is only requested")
  press.journalConfirms()
  await settle()
  assert.deepEqual(press.events, ["abort:user_cancelled", "chat/setRunning:false"], "confirmed by the journal, before the answer")
  assert.equal(press.released, true)
  press.answer({ ok: true, runId: RUN, state: { status: "cancelled" } })
  await press.done
  assert.deepEqual(press.events, ["abort:user_cancelled", "chat/setRunning:false"], "the answer does not present the Stop twice")
  assert.deepEqual(press.errors, [])
})

test("without the journal's confirmation the composer still waits for the answer", { timeout: 20_000 }, async () => {
  const press = await pressStop()
  await settle()
  assert.deepEqual(press.events, [])
  press.answer({ ok: true, runId: RUN, state: { status: "cancelled" } })
  await press.done
  assert.deepEqual(press.events, ["abort:user_cancelled", "chat/setRunning:false"])
  assert.equal(press.released, true, "the waiter is let go once the answer decided")
})

test("an answer that is only cancel_requested keeps the turn running until the journal confirms", { timeout: 20_000 }, async () => {
  const press = await pressStop()
  press.answer({ ok: true, runId: RUN, state: { status: "cancel_requested" } })
  await press.done
  assert.deepEqual(press.events, [], "a requested Stop is not a confirmed one")
  assert.deepEqual(press.errors, [])
})

test("a Stop the journal confirmed stays stopped when a late answer refuses it", { timeout: 20_000 }, async () => {
  const press = await pressStop()
  press.journalConfirms()
  await settle()
  press.answer({ ok: false, error: "cancel_refused" })
  await press.done
  assert.deepEqual(press.events, ["abort:user_cancelled", "chat/setRunning:false"])
  assert.deepEqual(press.errors, [], "no Stop error for a run the journal says was cancelled")
})

test("only the run's own durable cancelled confirms; requested, cut-off or another run's stop do not", { timeout: 20_000 }, async () => {
  const { isAgentChatRunDurablyCancelled, watchAgentChatDurableStop } = await import("../../app/studio/_components/containers/agentChatStopRunActions.ts")
  assert.equal(isAgentChatRunDurablyCancelled({ runId: RUN, status: "cancelled" } as never, RUN), true)
  assert.equal(isAgentChatRunDurablyCancelled({ runId: RUN, status: "cancel_requested", nativeRunStatus: "cancelled" } as never, RUN), true,
    "the engine's verdict owns the lifecycle")
  assert.equal(isAgentChatRunDurablyCancelled({ runId: RUN, status: "cancel_requested" } as never, RUN), false)
  assert.equal(isAgentChatRunDurablyCancelled({ runId: RUN, status: "running", nativeRunStatus: "interrupted" } as never, RUN), false,
    "a Stop whose effect is unknown is not confirmed")
  assert.equal(isAgentChatRunDurablyCancelled({ runId: RUN, status: "finished" } as never, RUN), false)
  assert.equal(isAgentChatRunDurablyCancelled({ runId: "run_other", status: "cancelled" } as never, RUN), false)
  assert.equal(isAgentChatRunDurablyCancelled(null, RUN), false)

  type Watch = { conversationKey: string; runId: string; confirm: () => void }
  const watches = new Set<Watch>()
  let projection: unknown = { runId: RUN, status: "cancel_requested" }
  const watch = watchAgentChatDurableStop(watches, context.conversationKey, RUN, () => projection as never)
  let confirmed = false
  void watch.confirmed.then(() => { confirmed = true })
  assert.equal(watches.size, 1)
  projection = { runId: RUN, status: "cancelled" }
  for (const waiting of [...watches]) {
    if (isAgentChatRunDurablyCancelled(projection as never, waiting.runId)) waiting.confirm()
  }
  await settle()
  assert.equal(confirmed, true)
  assert.equal(watches.size, 0)

  const already = watchAgentChatDurableStop(watches, context.conversationKey, RUN, () => projection as never)
  let alreadyConfirmed = false
  void already.confirmed.then(() => { alreadyConfirmed = true })
  await settle()
  assert.equal(alreadyConfirmed, true, "a run already read as cancelled confirms at once")
  assert.equal(watches.size, 0)

  const released = watchAgentChatDurableStop(watches, context.conversationKey, "run_other", () => projection as never)
  assert.equal(watches.size, 1)
  released.release()
  assert.equal(watches.size, 0)
})
