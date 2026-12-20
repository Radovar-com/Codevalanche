/**
 * Q60 and Q61 (lane MB, installed 0.2.7811, Codex, project qa-night-20260924).
 *
 * Q60. A prompt was sent; two seconds later "Queued A: …" + Enter, two seconds
 * later "Queued B: …" + Enter. Result: ONE queued row "Queued A: ….Queued B: …".
 * The words of a message handed to the queue stayed in the box until the queue
 * answered (the composer cleared them only on admission), and a message sent
 * while that hand-over was in flight was answered "busy" and left in the box.
 * Either way the next keystrokes were typed onto the earlier message.
 *
 * Q61. When the queued row's run started and answered, the conversation did
 * not follow its end although the person was at the bottom: every send primed
 * the transcript to wait for this window's own new turn, and a message that
 * went to the queue never became one, so the wait never ended.
 *
 * These drive the REAL submit and follow-up production factories, including
 * `handleRunAgentLoop`, the queue door and refusal handling, through typed
 * production ports. The external queue transport is modeled as the composer controller
 * really behaves: it clears the box only when the queue admits the row, and
 * only if the box still holds the words it was given.
 */
import assert from "node:assert/strict"
import test from "node:test"


import { createAgentChatSubmitFixture, type AgentChatSubmitEntryPorts, type AgentChatSubmitAdmissionPorts } from "./_helpers/agentChatSubmitFixture.mts"
import { readAgentChatLostFollowUps } from "../app/studio/_components/containers/agentChatLostFollowUps.ts"
import { describeCodevalancheStudioComposerFollowUpNotQueuedNotice } from "../app/studio/_components/codevalancheStudioComposerFollowUpNoticeModel.ts"
import { decideAgentChatTimelineScroll, resolveAgentChatAwaitingSubmittedTurn } from "../app/studio/_components/containers/agentChatTimelineAnchoring.ts"

type Model = NonNullable<ReturnType<AgentChatSubmitEntryPorts["resolveChatModelSelectionForSubmit"]>["selectedChatModel"]>
const MODEL: Model = {
  id: "openai:gpt-6-astra",
  label: "Codex 6 Astra",
  provider: "openai",
  tier: "advanced",
  providerStatus: "ready",
  reasoningEfforts: ["low", "medium", "high"],
  defaultReasoningEffort: "medium",
  modelChoice: { driverId: "openai", modelId: "gpt-6-astra", connectionId: "conn_openai" as NonNullable<Model["modelChoice"]>["connectionId"], harnessId: "codex" },
}
const A = "Queued A: list the npm scripts again."
const B = "Queued B: say which Vite version is installed."

type Admission = "admit" | "refuse"

function createStudio(options: { isRunning: boolean; runId?: string | null; directRunStarts?: boolean }) {
  let box = ""
  const queued: string[] = []
  const said: string[] = []
  const errorMessages: Array<NonNullable<Parameters<AgentChatSubmitAdmissionPorts["input"]["setError"]>[0]>> = []
  const directRuns: string[] = []
  const primes: string[] = []
  const pendingAnswers: Array<{ body: string; answer: (admission: Admission) => void }> = []
  let queueRequested = Promise.withResolvers<void>()
  const context = { workspaceId: "ws", conversationId: "conv", conversationKey: "ws:conv", selectedPath: null, projectContext: null }
  const seed = createAgentChatSubmitFixture({ context, model: MODEL })
  const chat = { ...seed.entryPorts.chat, get agentPrompt() { return box }, isRunningAgent: options.isRunning,
    attachmentBatchId: "batch_q60" }
  const activity = { isRunning: options.isRunning, source: options.isRunning ? "in_flight_request" : "idle" }
  const dispatch: typeof seed.ports.dispatchChatActionForConversation = (_key, action) => {
    if (action.type === "chat/setPrompt") box = action.prompt
  }
  const fixture = createAgentChatSubmitFixture({
    context, model: MODEL,
    ports: {
      dispatchChatActionForConversation: dispatch,
      input: { ...seed.ports.input, setError: (value) => {
            if (!value) return
            errorMessages.push(value)
            said.push(typeof value === "string" ? value : "key" in value ? value.key : value.sentence)
          } },
      finalizeNativePermissionForSubmit: options.directRunStarts === false ? async () => null : undefined,
      runCodevalancheDesktopAgentProtocolDraft: async (draft) => {
        directRuns.push(draft.body)
        box = ""
      },
    },
    followUp: {
      getConversationChatState: () => chat, agentChatRunActivity: activity,
      setStudioFeedbackToast: (toast) => { said.push(toast.message) },
      // External queue transport: admission clears only the words it received.
      handleQueueAgentPrompt: (_fast, prompt = box) => new Promise<boolean>((resolve) => {
        pendingAnswers.push({ body: prompt, answer: (admission) => {
          if (admission === "refuse") return resolve(false)
          queued.push(prompt)
          if (box === prompt) box = ""
          resolve(true)
        } })
        queueRequested.resolve()
      }),
    },
    entry: {
      chat, agentChatRunActivity: activity,
      primeSubmittedTurnAutoFollow: () => { primes.push("prime") },
      cancelSubmittedTurnAutoFollow: () => { primes.push("cancel") },
    },
  })
  if (options.runId) {
    fixture.ports.activeStudioRunRegistry.register(context, { kind: "exclusive", controller: null, serverRunId: options.runId })
  }
  const waitForQueueRequest = async () => {
    if (pendingAnswers.length === 0) await queueRequested.promise
  }
  return {
    queued, said, errorMessages, directRuns, primes, captureError: fixture.ports.input.setError,
    box: () => box,
    /** The person types into the box, after whatever is already there. */
    type: (text: string) => { box = `${box}${text}` },
    enter: () => fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as Parameters<typeof fixture.entryActions.handleRunAgentLoop>[0], null),
    currentHandOver: () => fixture.followUpPorts.queueHandOverChainRef.current.get(context.conversationKey),
    waitForQueueRequest,
    /** The queue answers the oldest hand-over still waiting for its answer. */
    answer: async (admission: Admission) => {
      await waitForQueueRequest()
      const next = pendingAnswers.shift()
      assert.ok(next, "a hand-over was waiting for the queue's answer")
      if (pendingAnswers.length === 0) queueRequested = Promise.withResolvers<void>()
      next.answer(admission)
      return next.body
    },
    /** The conversation's run ends (or starts) between two sends. */
    setRunning: (isRunning: boolean) => {
      activity.isRunning = isRunning
      activity.source = isRunning ? "in_flight_request" : "idle"
      chat.isRunningAgent = isRunning
    },
  }
}
test("Q60: two messages sent while the run is starting are two rows, in order — never one glued row", async () => {
  const studio = createStudio({ isRunning: true, runId: null })
  studio.type(A)
  const first = studio.enter()
  await studio.waitForQueueRequest()
  assert.equal(studio.box(), "", "the first message leaves the box the moment it is handed to the queue")

  studio.type(B)
  const firstHandOver = studio.currentHandOver()
  const second = studio.enter()
  assert.notEqual(studio.currentHandOver(), firstHandOver, "the second hand-over is registered before the first answer")
  assert.equal(studio.box(), "", "the second message is its own message too, not left for the next keystrokes")

  assert.equal(await studio.answer("admit"), A, "the queue is asked in the order the messages were sent")
  assert.equal(await studio.answer("admit"), B)
  assert.equal(await first, "accepted")
  assert.equal(await second, "accepted", "a message sent during an earlier hand-over is never answered \"busy\"")
  assert.deepEqual(studio.queued, [A, B])
  assert.ok(studio.queued.every((row) => !(row.includes(A) && row.includes(B))), `no glued row: ${JSON.stringify(studio.queued)}`)
  assert.equal(studio.box(), "")
})

test("a message the queue cannot take stays as the person's bubble; the next one typed stays alone in the box, and nothing pops up", async () => {
  const studio = createStudio({ isRunning: true, runId: null })
  studio.type(A)
  const first = studio.enter()
  await studio.waitForQueueRequest()
  studio.type(B)
  await studio.answer("refuse")
  assert.equal(await first, "refused")
  // Owner mockup, 24 Oct 2026, point 5. RETIRED HERE (Q60): the refused words
  // put back into the box beside the next message, with a "not queued" toast.
  assert.equal(studio.box(), B, "the box is the person's, as they left it")
  assert.equal(readAgentChatLostFollowUps("ws", "conv").at(-1)?.words, A, "the lost words stand in the conversation, untouched")
  assert.ok(!studio.said.includes(describeCodevalancheStudioComposerFollowUpNotQueuedNotice()), `said: ${studio.said.join(" | ")}`)
})

test("Q60: a message sent after the run ended, while an earlier one is still being queued, waits behind it instead of running first", async () => {
  const studio = createStudio({ isRunning: true, runId: null })
  studio.type(A)
  const first = studio.enter()
  await studio.waitForQueueRequest()
  // The run ends while the first message is still being handed to the queue.
  studio.setRunning(false)
  studio.type(B)
  const second = studio.enter()
  await studio.answer("admit")
  await studio.answer("admit")
  await Promise.all([first, second])
  assert.deepEqual(studio.directRuns, [], "nothing typed later starts a run ahead of a message still being queued")
  assert.deepEqual(studio.queued, [A, B])
})

test("Q61: a message that goes to the queue does not make the transcript wait for a turn of its own", async () => {
  const studio = createStudio({ isRunning: true, runId: null })
  studio.type(A)
  const outcome = studio.enter()
  await studio.answer("admit")
  assert.equal(await outcome, "accepted")
  assert.deepEqual(studio.primes, [], "only a send that starts a turn here may prime the wait")
})

test("Q61: a send that starts a run primes the wait, and one that fails to start releases it", async () => {
  const started = createStudio({ isRunning: false })
  started.type("Run this now.")
  assert.equal(await started.enter(), "accepted", started.said.join(" | "))
  assert.deepEqual(started.primes, ["prime"])
  assert.deepEqual(started.directRuns, ["Run this now."])

  const refused = createStudio({ isRunning: false, directRunStarts: false })
  refused.type("Run this now.")
  assert.equal(await refused.enter(), "refused")
  assert.deepEqual(refused.directRuns, [])
  assert.deepEqual(refused.primes, ["prime", "cancel"], "a turn that never started must not hold the transcript")
})

test("Q61: with no turn of its own on its way, the transcript follows the end — and still never yanks a reader who scrolled up", () => {
  assert.equal(resolveAgentChatAwaitingSubmittedTurn({ pendingPromptId: "d1", submittedMessageRendered: true, isRunningAgent: true }), "anchor")
  assert.equal(resolveAgentChatAwaitingSubmittedTurn({ pendingPromptId: "d1", submittedMessageRendered: false, isRunningAgent: true }), "hold")
  assert.equal(resolveAgentChatAwaitingSubmittedTurn({ pendingPromptId: null, submittedMessageRendered: false, isRunningAgent: true }), "hold",
    "a run of this window that is still starting keeps the wait")
  assert.equal(resolveAgentChatAwaitingSubmittedTurn({ pendingPromptId: null, submittedMessageRendered: false, isRunningAgent: false }), "stop-waiting",
    "nothing of this window's own is on its way: the wait ends")

  // What content does once the wait has ended: at the bottom it follows...
  const atBottom = decideAgentChatTimelineScroll({ mode: "following-end", event: "content", distanceFromBottom: 0, anchorMetrics: null })
  assert.equal(atBottom.action, "scroll-end")
  // ...scrolled up, it holds and offers the jump.
  const scrolledUp = decideAgentChatTimelineScroll({ mode: "free-scrolling", event: "content", distanceFromBottom: 2_000, anchorMetrics: null })
  assert.equal(scrolledUp.action, "hold")
  assert.equal(scrolledUp.showScrollToBottom, true)
})

test("queued hand-over fixture consumes localized and worded errors through the actual input port", () => {
  const studio = createStudio({ isRunning: false })
  studio.captureError(null)
  studio.captureError("literal failure")
  studio.captureError({ key: "studio.account.adoption.failed" })
  studio.captureError({ sentence: "The selected model refused the request.", code: "model_refused", detail: "synthetic detail" })
  assert.deepEqual(studio.said, ["literal failure", "studio.account.adoption.failed", "The selected model refused the request."])
  assert.deepEqual(studio.errorMessages, ["literal failure", { key: "studio.account.adoption.failed" }, { sentence: "The selected model refused the request.", code: "model_refused", detail: "synthetic detail" }])
})
