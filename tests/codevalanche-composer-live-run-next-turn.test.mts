/**
 * Owner, 11 Oct 2026, with a screenshot of the "+" menu greyed out while an
 * agent ran: "NU este normal să fiu blocat dacă rulează un agent." In Claude
 * Code and the Claude desktop app nothing in the composer waits for a live
 * run: what is typed, attached or picked is steered or queued.
 *
 * What a send during a run does with the two things that change WHERE the
 * session goes, driven through the REAL submit entry (`handleRunAgentLoop`),
 * the real follow-up plan and the real queue door, with only the transports
 * (steer, queue, run start) recorded:
 *
 *  - A command that rewrites the session itself (`/compact`, `/clear`) never
 *    interleaves with the live turn: it waits in the queue and runs as the next
 *    turn, as Claude Code does with input typed while it works. Any other
 *    harness command is a message like any other and takes the same door.
 *  - A folder added while the agent works stays on the conversation's draft.
 *    The running turn is never handed it (a steer carries words only, and no
 *    run is stopped or started); the next turn -- queued or direct -- carries it.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { createAgentChatSubmitFixture, type AgentChatSubmitEntryPorts } from "./_helpers/agentChatSubmitFixture.mts"
import { planAgentChatFollowUpSubmit } from "../app/studio/_components/containers/agentChatFollowUpSubmitPlan.ts"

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
const EXTRA_FOLDER = { additionalFolderPaths: ["C:/synthetic/extra"], environment: null }

function createConversation(options: { followUpBehavior: "steer" | "queue"; isRunning: boolean }) {
  let box = ""
  const record = {
    steered: [] as Array<Record<string, unknown>>,
    queued: [] as Array<{ body: string; executionContext: unknown }>,
    ran: [] as Array<{ body: string; executionContext: unknown }>,
    draftPatches: [] as Array<Record<string, unknown>>,
    said: [] as string[],
  }
  const context = { workspaceId: "ws", conversationId: "conv", conversationKey: "ws:conv", selectedPath: null, projectContext: null }
  const seed = createAgentChatSubmitFixture({ context, model: MODEL })
  const chat = { ...seed.entryPorts.chat, get agentPrompt() { return box }, isRunningAgent: options.isRunning }
  const activity = { isRunning: options.isRunning, source: options.isRunning ? "in_flight_request" : "idle" }
  const fixture = createAgentChatSubmitFixture({
    context, model: MODEL,
    ports: {
      dispatchChatActionForConversation: (_key, action) => { if (action.type === "chat/setPrompt") box = action.prompt },
      input: { ...seed.ports.input, setError: (value) => { if (value) record.said.push(typeof value === "string" ? value : value.key) } },
    },
    followUp: {
      getConversationChatState: () => chat, agentChatRunActivity: activity,
      setStudioFeedbackToast: (toast) => { record.said.push(toast.message) },
      handleQueueAgentPrompt: async (_fast, prompt = box, _capturedAt, observe) => {
        record.queued.push({ body: prompt, executionContext: observe?.executionContext ?? null })
        if (box === prompt) box = ""
        return true
      },
    },
    entry: {
      chat, agentChatRunActivity: activity,
      followUpCapability: { steerSupported: true, effectiveBehavior: options.followUpBehavior, unsupportedReason: null },
      steerRunningAgent: async (attempt) => {
        record.steered.push({ ...attempt })
        return "delivered"
      },
      patchActiveComposerDraft: (patch) => { record.draftPatches.push({ ...patch }) },
      submitDraftAfterPermission: async (submission) => {
        record.ran.push({ body: submission.draft.body, executionContext: submission.draft.executionContext ?? null })
        box = ""
        return true
      },
    },
  })
  if (options.isRunning) {
    fixture.ports.activeStudioRunRegistry.register(context, { kind: "exclusive", controller: null, serverRunId: "run_live" })
  }
  return {
    record,
    send: (text: string, executionContext?: typeof EXTRA_FOLDER) => {
      box = text
      return fixture.entryActions.handleRunAgentLoop(
        { preventDefault() {} } as Parameters<typeof fixture.entryActions.handleRunAgentLoop>[0],
        null,
        executionContext ? { executionContext, capturedAt: "2026-10-11T09:00:00.000Z" } : undefined,
      )
    },
  }
}

test("the plan: a session command waits for the live turn; every other message keeps its door", () => {
  const live = { isRunning: true, runId: "run_live", followUpBehavior: "steer" as const, pendingQueuedPromptCount: 0, hasMessage: true }
  assert.deepEqual(planAgentChatFollowUpSubmit({ ...live, message: "/compact" }), { kind: "queue", reason: "run_live" })
  assert.deepEqual(planAgentChatFollowUpSubmit({ ...live, message: "/clear" }), { kind: "queue", reason: "run_live" })
  // Claude Code reads instructions after /compact: still the session command.
  assert.deepEqual(planAgentChatFollowUpSubmit({ ...live, message: "/compact keep the API notes" }), { kind: "queue", reason: "run_live" })
  // Any other harness command is a message like any other: Steer takes it now.
  assert.deepEqual(planAgentChatFollowUpSubmit({ ...live, message: "/review the diff" }), { kind: "steer", runId: "run_live" })
  assert.deepEqual(planAgentChatFollowUpSubmit({ ...live, message: "/compactness is a word" }), { kind: "steer", runId: "run_live" })
  // A leading space makes it words (R3 FB1), and words may be steered.
  assert.deepEqual(planAgentChatFollowUpSubmit({ ...live, message: " /compact" }), { kind: "steer", runId: "run_live" })
  // Queue setting: queued like any follow-up. No run going: it simply runs.
  assert.deepEqual(planAgentChatFollowUpSubmit({ ...live, followUpBehavior: "queue", message: "/compact" }), { kind: "queue", reason: "run_live" })
  assert.deepEqual(planAgentChatFollowUpSubmit({ ...live, isRunning: false, runId: null, message: "/compact" }), { kind: "run" })
})

test("/compact sent while the agent works is queued for after the turn -- never steered into it, never refused", async () => {
  const conversation = createConversation({ followUpBehavior: "steer", isRunning: true })
  assert.equal(await conversation.send("/compact"), "accepted")
  assert.deepEqual(conversation.record.steered, [], "a session command must not interleave with the live turn")
  assert.deepEqual(conversation.record.queued.map((row) => row.body), ["/compact"])
  assert.deepEqual(conversation.record.ran, [])
  assert.deepEqual(conversation.record.said, [], "nothing refused, nothing to explain: the queue row is the answer")
})

test("any other slash command sent while the agent works takes the same door as any message", async () => {
  const conversation = createConversation({ followUpBehavior: "steer", isRunning: true })
  assert.equal(await conversation.send("/review the diff"), "accepted")
  assert.deepEqual(conversation.record.steered.map((attempt) => attempt.message), ["/review the diff"])
  assert.deepEqual(conversation.record.queued, [])
  assert.deepEqual(conversation.record.said, [])
})

test("a folder added while the agent works never reaches the live run, and the next turn carries it", async () => {
  // Steer: the live run gets the words only; nothing is stopped or started.
  const steering = createConversation({ followUpBehavior: "steer", isRunning: true })
  assert.equal(await steering.send("keep going", EXTRA_FOLDER), "accepted")
  assert.equal(steering.record.steered.length, 1)
  assert.deepEqual(Object.keys(steering.record.steered[0]!).sort(), ["message", "messageId", "runId"])
  assert.deepEqual(steering.record.ran, [], "no second run, no restart")
  assert.deepEqual(steering.record.queued, [])
  // The folder stays on the conversation's draft for the turn after this one.
  assert.ok(steering.record.draftPatches.some((patch) => JSON.stringify(patch.executionContext) === JSON.stringify(EXTRA_FOLDER)))

  // Queue: the queued next turn carries the folder.
  const queueing = createConversation({ followUpBehavior: "queue", isRunning: true })
  assert.equal(await queueing.send("then add the tests", EXTRA_FOLDER), "accepted")
  assert.deepEqual(queueing.record.steered, [])
  assert.deepEqual(queueing.record.queued, [{ body: "then add the tests", executionContext: EXTRA_FOLDER }])

  // The run has ended: the next turn is a direct run, and it carries the folder.
  const idle = createConversation({ followUpBehavior: "steer", isRunning: false })
  assert.equal(await idle.send("now the docs", EXTRA_FOLDER), "accepted")
  assert.deepEqual(idle.record.ran, [{ body: "now the docs", executionContext: EXTRA_FOLDER }])
})

test("New task while another conversation runs: its send starts its own run, and the running one is not touched", async () => {
  // Conversations are independent (owner, 11 Oct 2026). Run activity is read
  // per conversation key, exactly as the container derives it.
  const { resolveAgentChatRunActivity } = await import("../app/studio/_components/containers/agentChatRunActivity.ts")
  const { clearAgentChatDraftSubmissionOnNavigation } = await import("../app/studio/_components/containers/agentChatSubmitAdmissionActions.ts")
  const running = { workspaceId: "ws", conversationId: "conv", conversationKey: "ws:conv", selectedPath: null, projectContext: null }
  const newTask = { ...running, conversationId: "draft-new", conversationKey: "ws:draft-new" }
  let box = ""
  const record = { steered: [] as unknown[], queued: [] as string[], ran: [] as string[] }
  const activity = { isRunning: false, source: "idle" }
  const seed = createAgentChatSubmitFixture({ context: newTask, model: MODEL })
  const chat = { ...seed.entryPorts.chat, get agentPrompt() { return box }, isRunningAgent: false }
  const fixture = createAgentChatSubmitFixture({
    context: newTask, model: MODEL,
    ports: { dispatchChatActionForConversation: (_key, action) => { if (action.type === "chat/setPrompt") box = action.prompt } },
    followUp: {
      getConversationChatState: () => chat, agentChatRunActivity: activity,
      handleQueueAgentPrompt: async (_fast, prompt = box) => { record.queued.push(prompt); return true },
    },
    entry: {
      chat, agentChatRunActivity: activity,
      followUpCapability: { steerSupported: true, effectiveBehavior: "steer", unsupportedReason: null },
      steerRunningAgent: async (attempt) => { record.steered.push(attempt); return "delivered" },
      submitDraftAfterPermission: async (submission) => { record.ran.push(submission.draft.body); box = ""; return true },
    },
  })
  const registry = fixture.ports.activeStudioRunRegistry
  registry.register(running, { kind: "exclusive", controller: null, serverRunId: "run_A" })
  Object.assign(activity, resolveAgentChatRunActivity({
    optimisticLocal: false, inFlightRequest: registry.isActive(newTask.conversationKey), desktopProjection: null,
  }))
  assert.equal(activity.isRunning, false, "the other conversation's run is not New task's run")

  box = "start the landing page"
  assert.equal(await fixture.entryActions.handleRunAgentLoop(
    { preventDefault() {} } as Parameters<typeof fixture.entryActions.handleRunAgentLoop>[0], null), "accepted")
  assert.deepEqual(record.ran, ["start the landing page"], "its own run")
  assert.deepEqual(record.steered, [], "never steered into the running conversation")
  assert.deepEqual(record.queued, [], "never queued behind it")
  assert.equal(registry.isActive(running.conversationKey), true, "the running conversation keeps its run")
  assert.equal(registry.getServerRunId(running.conversationKey), "run_A")

  // Leaving New task resets only New task's own mirrored submission.
  const touched: string[] = []
  clearAgentChatDraftSubmissionOnNavigation(newTask.conversationKey, running.conversationKey, (key) => { touched.push(key) })
  assert.ok(touched.length > 0 && touched.every((key) => key === newTask.conversationKey))
  touched.length = 0
  clearAgentChatDraftSubmissionOnNavigation(running.conversationKey, newTask.conversationKey, (key) => { touched.push(key) })
  assert.deepEqual(touched, [], "leaving a running conversation for New task changes nothing in it")
})
