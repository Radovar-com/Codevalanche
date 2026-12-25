// n10-NATIV A1 (Maintainer, 15 Nov 2026): with Steer, a message typed while the agent works reaches it in
// the same turn, as in Claude Code / Codex CLI. Before this, a message sent while the composer did not
// know the run's id yet (the first seconds of a run, or a run this tab did not start: another tab, a
// restart) was queued for the NEXT turn with no steer intent, and every later message of that turn was
// queued behind it (B6) -- so everything typed waited for the task to end.
// Now, in Steer mode, such a message shows as "sending…" and goes into the run once its id is known;
// only a run whose id never comes (or that ends meanwhile) queues it, as before. Queue is unchanged.
import "./_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import type { StudioChatPendingAttachment } from "../app/studio/_state/studioReducer.ts"
import { createAgentChatSubmitFixture, createAgentChatSubmitEntryActions, type AgentChatSubmitEntryPorts } from "./_helpers/agentChatSubmitFixture.mts"

const { buildCodevalancheAgentStudioProjection } = await import("../lib/agent/codevalancheAgentStudioProjection.ts")
const { createEmptyCodevalancheAgentRunState } = await import("../lib/agent/codevalancheAgentRunStateReducer.ts")
const { noteAgentChatPersonStop } = await import("../app/studio/_components/containers/agentChatReturnedFollowUp.ts")
const { createAgentChatWorkingRunReader } = await import("../app/studio/_components/containers/agentChatRunActivity.ts")

const STEER = { steerSupported: true, effectiveBehavior: "steer" as const, unsupportedReason: null }
const QUEUE = { steerSupported: true, effectiveBehavior: "queue" as const, unsupportedReason: null }

function starting(options: {
  behavior?: typeof STEER | typeof QUEUE
  waitMs?: number
  renderedProjection?: AgentChatSubmitEntryPorts["desktopAgentProjection"]
} = {}) {
  const seed = createAgentChatSubmitFixture()
  // What the chat shows; each change re-renders it, and a render rebuilds the submit actions,
  // which tells a waiting Steer to look again.
  const rerender = () => { createAgentChatSubmitEntryActions(seed.entryPorts as never) }
  const shown = { isRunning: true, runId: null as string | null }
  let reads = 0
  const live = {
    get isRunning() { return shown.isRunning }, set isRunning(value: boolean) { shown.isRunning = value; rerender() },
    get runId() { return shown.runId }, set runId(value: string | null) { shown.runId = value; rerender() },
  }
  const known = { registry: null as string | null }
  const steered: Array<[string, string]> = [], queued: Array<[string, string]> = [], phases: string[] = []
  const waiting = new Map<string, () => void>()
  let prompt = ""
  const fixture = createAgentChatSubmitFixture({ entry: {
    chat: { ...seed.entryPorts.chat, agentPrompt: "", isRunningAgent: true },
    chatInputRef: { current: { get value() { return prompt } } } as never,
    agentChatRunActivity: { isRunning: true },
    followUpCapability: options.behavior ?? STEER,
    activeStudioRunRegistry: { getServerRunId: () => known.registry },
    desktopAgentProjection: options.renderedProjection ?? null,
    // What the app knows NOW (the registry, or the run's projection once it arrives).
    readLiveRun: () => { reads += 1; return { isRunning: shown.isRunning, runId: shown.runId } },
    startingRunWaitMs: options.waitMs ?? 2_000,
    steerRunningAgent: async (attempt) => { steered.push([attempt.runId, attempt.message]); return "delivered" },
    queueFollowUpPrompt: (async (reason: string, message: string) => { queued.push([reason, message]); return "accepted" }) as never,
    steerPresentation: {
      project: (attempt: { message: string; runId: string }, phase: string) => {
        phases.push(`${phase}:${attempt.message}`)
        if (attempt.runId === "starting" && phase === "sending") waiting.get(attempt.message)?.()
      },
      readPrompt: () => prompt, restorePrompt: (message: string) => { prompt = message }, clearPrompt: () => { prompt = "" },
    },
  } as never })
  const send = (followUpAlternate = false) => fixture.entryActions.handleRunAgentLoop(
    { preventDefault() {} } as never, null, { followUpAlternate },
  )
  return {
    live, known, steered, queued, phases, reads: () => reads,
    rerender,
    type: (words: string) => { prompt = words },
    send,
    sendWhileStarting: (message: string) => {
      prompt = message
      const projected = Promise.withResolvers<void>()
      waiting.set(message, projected.resolve)
      const sent = send()
      const awaitingRunId = Promise.race([
        projected.promise,
        sent.then(() => assert.fail(`Steer never waited for the run id: ${message}`)),
      ]).finally(() => waiting.delete(message))
      return { sent, awaitingRunId }
    },
  }
}

test("steer: a message sent before the run's id is known goes into the run once it is, not to the next turn", async () => {
  const h = starting()
  const { sent, awaitingRunId } = h.sendWhileStarting("first")
  await awaitingRunId
  assert.deepEqual(h.queued, [], "not queued for the next turn")
  assert.deepEqual(h.phases, ["sending:first"], "shown as sending while the run gets its id")
  assert.equal(h.steered.length, 0)
  h.live.runId = "run_1"
  assert.equal(await sent, "accepted")
  assert.deepEqual(h.steered, [["run_1", "first"]])
  assert.deepEqual(h.queued, [])
  assert.equal(h.phases.at(-1), "delivered:first")
})

test("steer: two messages sent in that window both go into the run, in the order they were sent", async () => {
  const h = starting()
  const one = h.sendWhileStarting("first")
  await one.awaitingRunId
  const two = h.sendWhileStarting("second")
  await two.awaitingRunId
  assert.deepEqual(h.queued, [], "the second is not queued behind the first (B6 had nothing to wait behind)")
  h.live.runId = "run_1"
  assert.deepEqual([await one.sent, await two.sent], ["accepted", "accepted"])
  assert.deepEqual(h.steered, [["run_1", "first"], ["run_1", "second"]])
})

test("steer: a run this tab did not start (another tab, a restart) takes the message once its id is read", async () => {
  // The registry never learns it; only the run's projection, read after Enter, names it.
  const h = starting()
  const { sent, awaitingRunId } = h.sendWhileStarting("from another window")
  await awaitingRunId
  h.live.runId = "run_elsewhere"
  assert.equal(await sent, "accepted")
  assert.deepEqual(h.steered, [["run_elsewhere", "from another window"]])
})

test("steer: an earlier render sends to the currently observed native run", async () => {
  const renderedProjection = buildCodevalancheAgentStudioProjection({
    state: { ...createEmptyCodevalancheAgentRunState(), runId: "run_A", status: "running" },
  })
  const h = starting({ renderedProjection })
  h.live.runId = "run_B"
  h.type("Apply this change to the current run.")
  assert.equal(await h.send(), "accepted")
  assert.deepEqual(h.steered, [["run_B", "Apply this change to the current run."]])
  assert.deepEqual(h.queued, [])
})

// The conversation stream can still list A when the native snapshot already closed it.
async function submitAcrossFinish(options: {
  owned?: boolean
  receipt?: string
  nextReceipt?: string
  previousQueued?: boolean
  native?: "finished" | "running" | null
  redirect?: boolean
}) {
  const seed = createAgentChatSubmitFixture()
  const chat = { ...seed.entryPorts.chat, isRunningAgent: true, agentPrompt: "Next message" }
  const { conversationKey } = seed.ports.getActiveRunContext()
  const projection = buildCodevalancheAgentStudioProjection({
    state: { ...createEmptyCodevalancheAgentRunState(), runId: "run_A", status: "finished" },
  })
  let reads = 0
  const activeStudioRunRegistry = {
    isActive: () => !!options.owned || !!options.nextReceipt,
    getServerRunId: () => options.owned ? "run_A" : null,
  }
  const readLiveRun = createAgentChatWorkingRunReader({
    conversationKey, isCurrent: () => true, readPendingHandoffRunId: () => null,
    activeStudioRunRegistry, getConversationChatState: () => chat,
    readDesktopAgentProjection: key => key === conversationKey
      ? { ...projection, nativeRunStatus: options.native === null ? undefined : options.native ?? "finished" } : null,
    readRunningWorkReceipt: () => ({ runId: reads++ > 0 && options.nextReceipt ? options.nextReceipt : options.receipt ?? "run_A" }),
  })
  const routes: string[] = []
  const h = createAgentChatSubmitFixture({ entry: {
    chat, activeStudioRunRegistry, agentChatRunActivity: { isRunning: true }, readLiveRun, followUpCapability: STEER,
    readQueuedPrompts: () => options.previousQueued ? [seed.draft] : [],
    steerRunningAgent: async attempt => { routes.push("steer " + attempt.runId); return "delivered" },
    queueFollowUpPrompt: async (reason, message) => { routes.push(reason + " " + message); return "accepted" },
    submitDraftAfterPermission: async ({ draft }) => { routes.push("start " + draft.body); return true },
    startingRunWaitMs: 1,
  } })
  const result = await h.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null, { redirect: options.redirect })
  assert.equal(result, "accepted")
  return routes
}

test("Enter starts once when the matching native run finished before its removal from the stream", async () => {
  assert.deepEqual(await submitAcrossFinish({}), ["start Next message"])
})

test("Enter queues once while the tab still owns that finished request", async () => {
  assert.deepEqual(await submitAcrossFinish({ owned: true }), ["run_live Next message"])
})

test("the finished target cannot overtake the queue or consume the successor's input", async () => {
  assert.deepEqual(await submitAcrossFinish({ previousQueued: true }), ["queue_not_empty Next message"])
  assert.deepEqual(await submitAcrossFinish({ nextReceipt: "run_B" }), ["steer run_B"])
})

test("a presentation, another run's finish and Stop do not retire a live target", async () => {
  assert.deepEqual(await submitAcrossFinish({ native: null }), ["steer run_A"])
  assert.deepEqual(await submitAcrossFinish({ native: "running" }), ["steer run_A"])
  assert.deepEqual(await submitAcrossFinish({ receipt: "run_B" }), ["steer run_B"])
  assert.deepEqual(await submitAcrossFinish({ redirect: true }), ["steer run_A"])
})

test("steer: files for a newly active native run wait in the queue; the live run gets neither them nor the words alone", async () => {
  const seed = createAgentChatSubmitFixture()
  const attachment = (id: string): StudioChatPendingAttachment => ({
    id, localId: id, batchId: "batch_fixture", fileName: id + ".png", mimeType: "image/png",
    sizeBytes: 10, kind: "image", previewUrl: null, status: "ready", error: null,
  })
  const alreadySubmitted = attachment("already-submitted")
  const next = attachment("next-message")
  const chat = {
    ...seed.entryPorts.chat, agentPrompt: "Send the next image.",
    pendingChatAttachments: [alreadySubmitted, next], pendingPrompt: { ...seed.draft, attachments: [alreadySubmitted] },
  }
  const context = seed.ports.getActiveRunContext()
  const confirmed = buildCodevalancheAgentStudioProjection({
    state: { ...createEmptyCodevalancheAgentRunState(), runId: "run_B", status: "running" },
  })
  const getConversationChatState = (key: string) => {
    assert.equal(key, context.conversationKey)
    return chat
  }
  let liveReads = 0
  const readWorkingRun = createAgentChatWorkingRunReader({
    conversationKey: context.conversationKey, isCurrent: () => true, readPendingHandoffRunId: () => null,
    activeStudioRunRegistry: seed.ports.activeStudioRunRegistry, getConversationChatState,
    readDesktopAgentProjection: key => key === context.conversationKey ? confirmed : null,
  })
  const steered: Array<{ runId: string; message: string; materials: unknown }> = []
  const queued: string[] = []
  const h = createAgentChatSubmitFixture({ followUp: { getConversationChatState }, entry: {
    chat, agentChatRunActivity: { isRunning: false }, followUpCapability: STEER,
    readLiveRun: () => { liveReads += 1; return readWorkingRun() },
    steerRunningAgent: async ({ runId, message, materials }) => {
      steered.push({ runId, message, materials })
      return "delivered"
    },
    queueFollowUpPrompt: async (reason) => { queued.push(reason); return "accepted" },
  } })
  assert.equal(await h.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null), "accepted")
  assert.equal(liveReads, 1)
  assert.deepEqual(queued, ["attachments_queued"])
  assert.deepEqual(steered, [])
})

test("queue: a background hold belongs only to the exact current run", async () => {
  const seed = createAgentChatSubmitFixture()
  const rendered = buildCodevalancheAgentStudioProjection({
    state: { ...createEmptyCodevalancheAgentRunState(), runId: "run_A", status: "running" },
  })
  const chat = { ...seed.entryPorts.chat, agentPrompt: "Handle this when free.", pendingPrompt: seed.draft }
  const renderedActivity = { isRunning: true, heldAfterAnswer: true }
  async function send(runId: string) {
    const steered: Array<[string, boolean]> = []
    const queued: Array<[string, string]> = []
    const entry = {
      chat, desktopAgentProjection: rendered, agentChatRunActivity: renderedActivity,
      followUpCapability: QUEUE, readLiveRun: () => ({ isRunning: true, runId }),
      readRunHeldAfterAnswer: (candidate: string) => candidate === "run_A",
      steerRunningAgent: async (attempt, options) => {
        steered.push([attempt.runId, options?.heldAfterAnswer === true])
        return "delivered"
      },
      queueFollowUpPrompt: async (reason, message) => { queued.push([reason, message]); return "accepted" },
    } satisfies Partial<AgentChatSubmitEntryPorts> & { readRunHeldAfterAnswer: (runId: string) => boolean }
    const h = createAgentChatSubmitFixture({ entry })
    assert.equal(await h.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null), "accepted")
    return { steered, queued }
  }
  assert.deepEqual(await send("run_A"), { steered: [["run_A", true]], queued: [] })
  assert.deepEqual(await send("run_B"), { steered: [], queued: [["run_live", "Handle this when free."]] })
})

test("steer: when the id never comes the message is queued as before, with the same reason; the sending line goes", async () => {
  const h = starting({ waitMs: 150 })
  h.type("late")
  assert.equal(await h.send(), "accepted")
  assert.deepEqual(h.steered, [])
  assert.deepEqual(h.queued, [["run_starting", "late"]])
  assert.deepEqual(h.phases, ["sending:late", "withdrawn:late"])
})

test("steer: a run that ends while it waits stops the wait at once and the message is queued", async () => {
  const h = starting({ waitMs: 10_000 })
  const { sent, awaitingRunId } = h.sendWhileStarting("after the end")
  await awaitingRunId
  h.live.isRunning = false
  const started = Date.now()
  assert.equal(await sent, "accepted")
  assert.ok(Date.now() - started < 2_000, "not the whole wait")
  assert.deepEqual(h.queued, [["run_starting", "after the end"]])
})

test("steer: a message sent while an earlier one waits joins that wait, even once this tab knows the id (RV1 N1)", async () => {
  // The first message waits for the id; this tab's registry learns it before the wait's next look.
  // Steered at once, the second would reach the agent BEFORE the first.
  const h = starting()
  const one = h.sendWhileStarting("first")
  await one.awaitingRunId
  h.known.registry = "run_1"
  const two = h.sendWhileStarting("second")
  await two.awaitingRunId
  assert.deepEqual(h.steered, [], "nothing jumps ahead of the waiting message")
  h.live.runId = "run_1"
  assert.deepEqual([await one.sent, await two.sent], ["accepted", "accepted"])
  assert.deepEqual(h.steered, [["run_1", "first"], ["run_1", "second"]], "in the order they were sent")
  assert.deepEqual(h.queued, [])
})

test("steer: when the run ends during that wait, the message that joined it is queued too, after the first", async () => {
  const h = starting({ waitMs: 10_000 })
  const one = h.sendWhileStarting("first")
  await one.awaitingRunId
  h.known.registry = "run_1"
  const two = h.sendWhileStarting("second")
  await two.awaitingRunId
  h.live.isRunning = false
  assert.deepEqual([await one.sent, await two.sent], ["accepted", "accepted"])
  assert.deepEqual(h.steered, [], "a run that ended takes nothing")
  assert.deepEqual(h.queued.map(([, message]) => message), ["first", "second"])
})

test("P14: a Queue override waits behind the earlier Steer when both need the queue", async () => {
  const h = starting()
  const first = h.sendWhileStarting("first")
  await first.awaitingRunId
  h.type("second")
  const second = h.send(true)
  h.live.isRunning = false

  assert.deepEqual(await Promise.all([first.sent, second]), ["accepted", "accepted"])
  assert.deepEqual(h.steered, [])
  assert.deepEqual(h.queued, [["run_starting", "first"], ["run_live", "second"]])
})

test("queue: nothing changes, the message is queued at once", async () => {
  const h = starting({ behavior: QUEUE })
  h.type("queued")
  assert.equal(await h.send(), "accepted")
  assert.deepEqual(h.queued, [["run_live", "queued"]])
  assert.deepEqual(h.phases, [])
})

test("drumul zilei: the wait for the run id does not look every 100 ms; it looks when the chat changes", async () => {
  const h = starting({ waitMs: 10_000 })
  const { sent, awaitingRunId } = h.sendWhileStarting("patient")
  await awaitingRunId
  const before = h.reads()
  await new Promise((resolve) => setTimeout(resolve, 1_000))
  assert.ok(h.reads() - before <= 1, `looked ${h.reads() - before} times in 1 s with nothing changed`)
  h.live.runId = "run_1"
  assert.equal(await sent, "accepted")
  assert.deepEqual(h.steered, [["run_1", "patient"]])
})

test("P10: each render burst wakes an admission wait once and its settled reader is released", async () => {
  const h = starting({ waitMs: 10_000 })
  const { sent, awaitingRunId } = h.sendWhileStarting("the message waiting for admission")
  await awaitingRunId
  const before = h.reads()
  for (let render = 0; render < 30; render++) h.rerender()
  await Promise.resolve()
  const readsForBurst = h.reads() - before

  h.live.runId = "run_1"
  assert.equal(await sent, "accepted")
  assert.deepEqual(h.steered, [["run_1", "the message waiting for admission"]])
  assert.deepEqual(h.queued, [])
  assert.equal(readsForBurst, 1)

  const settledReads = h.reads()
  h.rerender()
  h.rerender()
  await Promise.resolve()
  assert.equal(h.reads(), settledReads, "a settled wait no longer reads its conversation")
})

test("Stop before the run's id is known gives the message back at once, not at the end of the wait", async () => {
  const chat = starting({ waitMs: 20_000 })
  const { sent, awaitingRunId } = chat.sendWhileStarting("sent just before Stop")
  await awaitingRunId
  noteAgentChatPersonStop("ws:conv")
  chat.rerender()
  assert.equal(await Promise.race([sent, new Promise(resolve => setImmediate(() => setImmediate(resolve, "still waiting")))]), "refused")
  assert.deepEqual([chat.steered, chat.queued], [[], []])
  assert.equal(chat.phases.at(-1), "withdrawn:sent just before Stop")
})
