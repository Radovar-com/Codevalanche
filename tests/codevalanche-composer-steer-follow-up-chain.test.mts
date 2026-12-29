import "./_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import type { CodevalancheComposerSteerDelivery } from "../lib/ai/codevalancheComposerFollowUpContract.ts"
import { registerRepositoryImportResolution } from "./_helpers/sessionTestHelpers.mts"
import { createAgentChatSubmitFixture } from "./_helpers/agentChatSubmitFixture.mts"

registerRepositoryImportResolution()
const { STEER_DEFINITE_REFUSALS } = await import("../lib/generated/contracts/wire-constants/wire-constants.ts")
const { classifyCodevalancheComposerSteerDelivery } = await import("../lib/ai/codevalancheComposerFollowUpContract.ts")
const { planAgentChatFollowUpSubmit, planAgentChatFollowUpAfterSteer } = await import("../app/studio/_components/containers/agentChatFollowUpSubmitPlan.ts")
const { countAgentChatRunnableQueuedPrompts } = await import("../app/studio/_components/containers/agentChatQueueClientModel.ts")
const { createAgentChatSteerUiRuntime } = await import("../app/studio/_components/containers/agentChatSteerUiRuntime.ts")
const { readAgentChatComposerSteerReceiptsForConversation, settleAgentChatComposerLocalSteerAttempt } =
  await import("../app/studio/_components/containers/agentChatComposerSteerReceiptState.ts")
const { buildCodevalancheStudioComposerFollowUpNotice, describeCodevalancheStudioComposerQueuedFollowUp } =
  await import("../app/studio/_components/codevalancheStudioComposerFollowUpNoticeModel.ts")
const { noteAgentChatPersonStop } = await import("../app/studio/_components/containers/agentChatReturnedFollowUp.ts")
const stopKey = createAgentChatSubmitFixture().entryPorts.activeConversationKey
const { SteerReceiptSchema } = await import("../lib/agent/codevalancheSteerWire.ts")
const { steerBodyHash, steerIntentKey } = await import("./_helpers/steerReceiptHash.mts")
const { createAgentChatHarnessTelemetry, recordAgentChatHarnessSteerDelivery } = await import("../lib/agent/codevalancheChatLiveState.ts")
const { presentCodevalancheStudioMidRunSteer } = await import("../app/studio/_components/codevalancheStudioMidRunMessageModel.ts")

const tick = () => new Promise((resolve) => setImmediate(resolve))
const STEER = { steerSupported: true, effectiveBehavior: "steer" as const, unsupportedReason: null }

// ---------------------------------------------------------------------------
// B5 / B4: what counts as a definite non-delivery
// ---------------------------------------------------------------------------

test("B5: every definite server refusal is refused (queue fallback); anything else stays indeterminate", () => {
  for (const error of ["steer_run_not_live", "steer_turn_rejected", "steer_stdin_closed", "steer_message_identity_conflict",
    "steer_message_empty", "steer_message_identity_required", "steer_materials_unsupported", "steer_body_identity_conflict"]) {
    assert.equal(classifyCodevalancheComposerSteerDelivery({ responseOk: false, status: 409, error }), "refused", error)
  }
  for (const error of ["steer_delivery_indeterminate", "steer_authorization_failed", "steer_receipt_commit_unknown", null]) {
    assert.equal(classifyCodevalancheComposerSteerDelivery({ responseOk: false, status: 409, error }), "indeterminate", String(error))
  }
  assert.equal(classifyCodevalancheComposerSteerDelivery({ responseOk: false, status: 503, error: "steer_stdin_closed" }), "indeterminate")
})

test("every refusal the host signs as definite is one here too, so its message is queued and not left unconfirmed", () => {
  const source = readFileSync(new URL("../desktop/native/rust/codevalanche-agent-control/src/steer.rs", import.meta.url), "utf8")
  const list = source.match(/const STEER_DEFINITE_REFUSALS:[^]*?\];/u)?.[0].replace(/\/\/.*$/gmu, "") ?? ""
  const codes = [...list.matchAll(/"([a-z_]+)"/gu)].map((match) => match[1]!)
  assert.ok(codes.includes("run_not_live") && codes.includes("actor_closed"), "the host's list is read")
  assert.deepEqual(codes, STEER_DEFINITE_REFUSALS)
  for (const code of codes) {
    const error = "steer_" + code
    assert.equal(classifyCodevalancheComposerSteerDelivery({ responseOk: false, status: 409, error }), "refused", code)
    assert.equal(classifyCodevalancheComposerSteerDelivery({ responseOk: false, status: 503, error }), "indeterminate", code)
  }
})

test("B5: Projects' queue_required / policy_refused are definite; queue_required queues with its own honest sentence", () => {
  assert.equal(classifyCodevalancheComposerSteerDelivery({ responseOk: false, status: 409, error: "steer_policy_refused" }), "refused")
  const required = classifyCodevalancheComposerSteerDelivery({ responseOk: false, status: 409, error: "steer_queue_required" })
  assert.equal(required, "refused_queue_required")
  assert.deepEqual(planAgentChatFollowUpAfterSteer(required), { kind: "queue", reason: "queue_required" })
  const sentence = describeCodevalancheStudioComposerQueuedFollowUp("queue_required")
  assert.ok(sentence)
  assert.notEqual(sentence, describeCodevalancheStudioComposerQueuedFollowUp("steer_refused"), "it does not blame the agent")
})

// ---------------------------------------------------------------------------
// B4 / B6 / B10: the plan
// ---------------------------------------------------------------------------

const live = { isRunning: true, runId: "run_A", followUpBehavior: "steer" as const, hasMessage: true, steerSupported: true }

test("B6: a steer never overtakes text rows still waiting in the queue; paused rows do not hold it", () => {
  assert.deepEqual(planAgentChatFollowUpSubmit({ ...live, pendingQueuedPromptCount: 1, runnableQueuedPromptCount: 1 }),
    { kind: "queue", reason: "queue_not_empty" })
  assert.deepEqual(planAgentChatFollowUpSubmit({ ...live, pendingQueuedPromptCount: 2, runnableQueuedPromptCount: 0 }),
    { kind: "steer", runId: "run_A" })
})

test("B10: with no run, a paused or failed queue does not swallow the next message; a runnable one still keeps order", () => {
  const rows = [{ queueDelivery: { state: "paused" } }, { queueDelivery: { state: "failed" } }] as never[]
  assert.equal(countAgentChatRunnableQueuedPrompts(rows), 0)
  assert.deepEqual(planAgentChatFollowUpSubmit({ isRunning: false, followUpBehavior: "steer", hasMessage: true,
    pendingQueuedPromptCount: 2, runnableQueuedPromptCount: countAgentChatRunnableQueuedPrompts(rows) }), { kind: "run" })
  assert.deepEqual(planAgentChatFollowUpSubmit({ isRunning: false, followUpBehavior: "steer", hasMessage: true,
    pendingQueuedPromptCount: 1, runnableQueuedPromptCount: 1 }), { kind: "queue", reason: "queue_not_empty" })
  // A retry of a failed send still goes first in a paused queue (it resumes it).
  assert.deepEqual(planAgentChatFollowUpSubmit({ isRunning: false, followUpBehavior: "steer", hasMessage: true,
    retryOfFailedSend: true, pendingQueuedPromptCount: 1, runnableQueuedPromptCount: 0 }), { kind: "queue", reason: "retry_first" })
})

test("B4: another model in the picker queues the message with its own sentence instead of steering", () => {
  assert.deepEqual(planAgentChatFollowUpSubmit({ ...live, pendingQueuedPromptCount: 0, selectedModelDiffersFromRun: true }),
    { kind: "queue", reason: "model_changed" })
  assert.ok(describeCodevalancheStudioComposerQueuedFollowUp("model_changed"))
})

// ---------------------------------------------------------------------------
// B1 / B2: the submit entry
// ---------------------------------------------------------------------------

function steerEntry(options: { box: { value: string }; steer: (message: string) => Promise<"delivered" | "refused" | "indeterminate">; queue?: (reason: string, message: string) => Promise<"accepted" | "refused"> }) {
  const seed = createAgentChatSubmitFixture()
  const phases: string[] = []
  // The automatic re-checks of an unconfirmed steer, run by the test when it says so.
  const rechecks: Array<() => void> = []
  let lastRetry: (() => void) | undefined
  let prompt = options.box.value
  const presentation = {
    project: (attempt: { message: string }, phase: string, retry?: () => void) => {
      phases.push(`${phase}:${attempt.message}`)
      lastRetry = retry
    },
    readPrompt: () => prompt,
    restorePrompt: (message: string) => { prompt = message },
    clearPrompt: () => { prompt = "" },
  }
  const fixture = createAgentChatSubmitFixture({ entry: {
    chat: { ...seed.entryPorts.chat, agentPrompt: options.box.value, isRunningAgent: true },
    chatInputRef: { current: { get value() { return prompt } } } as never,
    agentChatRunActivity: { isRunning: true },
    followUpCapability: STEER,
    activeStudioRunRegistry: { getServerRunId: () => "run_A" },
    steerRunningAgent: async (attempt) => options.steer(attempt.message),
    queueFollowUpPrompt: (async (reason: string, message: string) => (options.queue ?? (async () => "accepted"))(reason, message)) as never,
    steerPresentation: presentation,
    scheduleSteerRecheck: (run: () => void) => { rechecks.push(run) },
  } })
  return {
    phases,
    rechecks,
    lastRetry: () => lastRetry,
    box: { get value() { return prompt }, set value(next: string) { prompt = next } },
    send: () => fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null),
    entryActions: fixture.entryActions,
  }
}

test("B1/B2: a second Enter during an in-flight steer is its own message, the box empties at once, nothing is dropped", async () => {
  const steered: string[] = []
  const gates: Array<() => void> = []
  const h = steerEntry({ box: { value: "first" }, steer: (message) => {
    steered.push(message)
    return new Promise((resolve) => gates.push(() => resolve("delivered")))
  } })
  const first = h.send()
  await tick()
  assert.equal(h.box.value, "", "the steered words leave the box at Enter")
  assert.deepEqual(h.phases, ["sending:first"])
  h.box.value = "second"
  const second = h.send()
  await tick()
  assert.equal(h.box.value, "")
  assert.deepEqual(steered, ["first", "second"], "the second message is handed on, never answered busy")
  gates.forEach((release) => release())
  assert.equal(await first, "accepted")
  assert.equal(await second, "accepted")
  assert.deepEqual(h.phases, ["sending:first", "sending:second", "delivered:first", "delivered:second"])
})

function mixedFollowUps(confirmQueue: (message: string) => Promise<void> = async () => {}) {
  const seed = createAgentChatSubmitFixture()
  let prompt = "first"
  const chat = { ...seed.entryPorts.chat, isRunningAgent: true }
  const steerResult = Promise.withResolvers<CodevalancheComposerSteerDelivery>()
  const queueRequests: string[] = []
  const { entryActions } = createAgentChatSubmitFixture({
    followUp: {
      getConversationChatState: () => ({ ...chat, agentPrompt: prompt }),
      chatInputRef: { current: { get value() { return prompt } } as HTMLTextAreaElement },
      handleQueueAgentPrompt: async (_fastMode, message) => {
        queueRequests.push(message ?? "")
        await confirmQueue(message ?? "")
        return true
      },
    },
    ports: {
      dispatchChatActionForConversation: (_key, action) => {
        if (action.type === "chat/setPrompt") prompt = action.prompt
      },
    },
    entry: {
      chat,
      agentChatRunActivity: { isRunning: true },
      followUpCapability: STEER,
      readLiveRun: () => ({ isRunning: true, runId: "run_A" }),
      steerRunningAgent: ({ message }) => {
        assert.equal(message, "first")
        return steerResult.promise
      },
    },
  })
  return {
    send: (words: string, followUpAlternate = false) => {
      prompt = words
      return entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null, { followUpAlternate })
    },
    readPrompt: () => prompt,
    queueRequests,
    settleSteer: steerResult.resolve,
  }
}

test("P14: a refused live Steer enters the queue ahead of the later Queue sends", async t => {
  const firstQueueStarted = Promise.withResolvers<void>()
  const firstQueueConfirmed = Promise.withResolvers<void>()
  t.after(() => firstQueueConfirmed.resolve())
  const h = mixedFollowUps(async (message) => {
    if (message !== "first") return
    firstQueueStarted.resolve()
    await firstQueueConfirmed.promise
  })
  const first = h.send("first")
  assert.equal(h.readPrompt(), "", "Steer leaves the box immediately")
  const second = h.send("second", true)
  assert.equal(h.readPrompt(), "", "Queue leaves the box immediately, even while the previous send settles")
  const third = h.send("third", true)
  assert.equal(h.readPrompt(), "")
  h.settleSteer("refused_queue_required")
  await firstQueueStarted.promise
  assert.deepEqual(h.queueRequests, ["first"], "later sends wait for the queue to accept the first")
  firstQueueConfirmed.resolve()

  assert.deepEqual(await Promise.all([first, second, third]), ["accepted", "accepted", "accepted"])
  assert.deepEqual(h.queueRequests, ["first", "second", "third"])
})

test("P14: successful and indeterminate Steers release later Queue sends without a fallback row", async () => {
  for (const delivery of ["delivered", "indeterminate"] as const) {
    const h = mixedFollowUps()
    const first = h.send("first")
    const next = h.send("next", true)
    assert.deepEqual(h.queueRequests, [])
    h.settleSteer(delivery)

    assert.deepEqual(await Promise.all([first, next]), [delivery === "delivered" ? "accepted" : "refused", "accepted"])
    assert.deepEqual(h.queueRequests, ["next"])
  }
})

test("owner mockup (24 Oct): an unconfirmed steer keeps its faded bubble and is checked again by itself under the same identity", async () => {
  const outcomes: Array<"indeterminate" | "delivered"> = ["indeterminate", "delivered"]
  const sent: string[] = []
  const empty = steerEntry({ box: { value: "lost answer" }, steer: async (message) => { sent.push(message); return outcomes.shift()! } })
  assert.equal(await empty.send(), "refused")
  // RETIRED: the words went back into an empty box and the entry was withdrawn.
  assert.equal(empty.box.value, "", "the box stays free for the next message")
  assert.deepEqual(empty.phases, ["sending:lost answer", "unconfirmed:lost answer"])
  assert.equal(empty.lastRetry(), undefined, "while it is being checked there is no Send again: the bubble says Checking…")
  assert.equal(empty.rechecks.length, 1, "one automatic check is waiting")
  empty.rechecks.shift()!()
  await tick()
  assert.deepEqual(sent, ["lost answer", "lost answer"], "the check resends the same words")
  assert.deepEqual(empty.phases.slice(-1), ["delivered:lost answer"])

  let release!: () => void
  const typed = steerEntry({ box: { value: "lost answer" }, steer: () => new Promise((resolve) => { release = () => resolve("indeterminate") }) })
  const pending = typed.send()
  await tick()
  typed.box.value = "newer typing"
  release()
  assert.equal(await pending, "refused")
  assert.equal(typed.box.value, "newer typing", "newer typing is never overwritten or joined")
  assert.deepEqual(typed.phases, ["sending:lost answer", "unconfirmed:lost answer"])
})

test("owner mockup (24 Oct): once every automatic check comes back unknown, the bubble offers Send again", async () => {
  const h = steerEntry({ box: { value: "still unknown" }, steer: async () => "indeterminate" })
  assert.equal(await h.send(), "refused")
  let checks = 0
  while (h.rechecks.length > 0) {
    h.rechecks.shift()!()
    checks += 1
    await tick()
    await tick()
  }
  assert.ok(checks >= 2 && checks <= 6, `a bounded number of checks, got ${checks}`)
  assert.equal(typeof h.lastRetry(), "function", "the person decides: Send again")
  assert.deepEqual(h.phases.slice(-1), ["unconfirmed:still unknown"])
  assert.equal(h.box.value, "", "the words never come back into the box")
})

test("an unconfirmed steer is still checked, then offered Send again, after other words were sent while it said Checking…", async () => {
  // first: unknown, then unknown on every check; second: delivered at once.
  const sent: string[] = []
  const h = steerEntry({ box: { value: "first" }, steer: async (message) => {
    sent.push(message)
    return message === "second" ? "delivered" : "indeterminate"
  } })
  assert.equal(await h.send(), "refused")
  assert.deepEqual(h.phases, ["sending:first", "unconfirmed:first"])
  assert.equal(h.rechecks.length, 1, "first's check is waiting")
  h.box.value = "second"
  assert.equal(await h.send(), "accepted")
  assert.deepEqual(h.phases.slice(-2), ["sending:second", "delivered:second"])
  while (h.rechecks.length > 0) {
    h.rechecks.shift()!()
    await tick()
    await tick()
  }
  // RETIRED: the check saw "second" in first's place, did nothing, and the
  // bubble said Checking… for good -- no further check, no Send again.
  assert.ok(sent.filter((message) => message === "first").length >= 2, `first is checked again by itself: ${JSON.stringify(sent)}`)
  assert.deepEqual(h.phases.slice(-1), ["unconfirmed:first"])
  assert.equal(typeof h.lastRetry(), "function", "once the checks are spent, first's bubble offers Send again")
})

test("B2/B4: a definite non-delivery removes the entry and queues the words once", async () => {
  const queued: string[] = []
  const h = steerEntry({ box: { value: "take it" }, steer: async () => "refused",
    queue: async (reason, message) => { queued.push(`${reason}:${message}`); return "accepted" } })
  assert.equal(await h.send(), "accepted")
  assert.deepEqual(queued, ["steer_refused:take it"])
  assert.deepEqual(h.phases, ["sending:take it", "withdrawn:take it"])
})

test("N89: a message the ended turn refused stays on screen until its queued row, or its returned words, take its place", async () => {
  for (const ending of ["queued", "not queued", "failed"] as const) {
    const seed = createAgentChatSubmitFixture()
    const row = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>()
    const seen: string[] = []
    let prompt = "just late"
    const { entryActions } = createAgentChatSubmitFixture({
      followUp: {
        getConversationChatState: () => ({ ...seed.entryPorts.chat, isRunningAgent: true, agentPrompt: prompt }),
        chatInputRef: { current: { get value() { return prompt } } as HTMLTextAreaElement },
        handleQueueAgentPrompt: async (_fastMode, _message, _at, observe) => {
          asked.resolve()
          await row.promise
          if (ending === "failed") throw new Error("the answer was lost")
          if (ending === "not queued") return false
          seen.push("row")
          observe?.onAdmitted?.("row-1")
          return true
        },
      },
      entry: {
        chat: { ...seed.entryPorts.chat, agentPrompt: prompt, isRunningAgent: true },
        chatInputRef: { current: { get value() { return prompt } } } as never,
        agentChatRunActivity: { isRunning: true }, followUpCapability: STEER,
        activeStudioRunRegistry: { getServerRunId: () => "run_A" },
        steerRunningAgent: async () => "refused",
        steerPresentation: { project: (_attempt: unknown, phase: string) => { seen.push(phase) }, readPrompt: () => prompt,
          restorePrompt: (message: string) => { prompt = message }, clearPrompt: () => { prompt = "" } },
      },
    })
    const sent = entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null)
    await asked.promise
    await tick()
    assert.deepEqual(seen, ["sending"], `${ending}: while the queue answers, the message is still shown`)
    row.resolve()
    assert.equal(await sent, ending === "queued" ? "accepted" : "refused")
    assert.deepEqual(seen, ending === "queued" ? ["sending", "row", "withdrawn"] : ["sending", "withdrawn"], `${ending}: taken off once`)
  }
})

test("B2: Send again on an unconfirmed entry resends the same identity and settles it", async () => {
  const outcomes: Array<"indeterminate" | "delivered"> = ["indeterminate", "delivered"]
  const resends: string[] = []
  const h = steerEntry({ box: { value: "maybe" }, steer: async (message) => { resends.push(message); return outcomes.shift()! } })
  const pending = h.send()
  h.box.value = "typing on"
  assert.equal(await pending, "refused")
  assert.equal(await h.entryActions.retryUnconfirmedSteer({ runId: "run_A", messageId: "m", message: "maybe" }), "accepted")
  assert.deepEqual(resends, ["maybe", "maybe"])
  assert.deepEqual(h.phases.slice(-2), ["sending:maybe", "delivered:maybe"])
})

// ---------------------------------------------------------------------------
// B1 / B3 / B4: the steer runtime with the real outbox and receipt port
// ---------------------------------------------------------------------------

const identity = { authorityKey: "actor", tenantId: "tenant", userId: "user", workspaceId: "ws", conversationId: "conv",
  runId: "run_A", turnId: null, harnessId: "codex", driverId: "codex", accountKey: "acct", modelId: "m" }
const ns = JSON.stringify([identity.authorityKey, identity.tenantId, identity.userId, identity.workspaceId, identity.conversationId])

function receipt(runId: string, intentId: string, message: string) {
  const scope = { tenantId: "tenant", userId: "user", workspaceId: "ws", conversationId: "conv", runId, intentId }
  return SteerReceiptSchema.parse({ format: "codevalanche.steer_receipt.v1", scope, key: steerIntentKey(scope), bodySha256: steerBodyHash(message),
    message, materials: [], attemptId: randomUUID(), phase: "accepted", createdAt: "2026-10-15T00:00:00.000Z",
    native: { harnessId: "codex", acceptedAt: "2026-10-15T00:00:01.000Z" }, refusal: null, projection: "complete" })
}
function memoryStorage(seed: unknown[] = []) {
  const records = new Map<string, any>(seed.map((record: any) => [record.key, record]))
  const removed: string[] = []
  return { records, removed, storage: {
    async change(key: string, update: (value: any) => any) { const next = update(records.has(key) ? structuredClone(records.get(key)) : null); records.set(key, structuredClone(next)); return structuredClone(next) },
    async read(key: string) { return records.has(key) ? structuredClone(records.get(key)) : null },
    async page(namespace: string) { return { records: [...records.values()].filter((record) => record.namespace === namespace).map((record) => structuredClone(record)), next: null } },
    async remove(key: string) { removed.push(key); records.delete(key) },
  } }
}
function runtimeState(overrides: Record<string, unknown> = {}) {
  let box = ""
  return {
    identity, conversationKey: "ws:conv", canUseRun: () => true,
    captureContent: () => ({ revision: "r", isContentCurrent: () => true }),
    readComposer: () => ({ agentPrompt: box, localEntries: [] }),
    project: () => undefined, changePrompt: (message: string) => { box = message },
    rememberPending: () => undefined, forgetPending: () => undefined, onUnknown: () => undefined,
    ...overrides,
  } as never
}
type Call = { action: string; message: string; messageId: string; signal?: AbortSignal | null }
function fetchFixture(answer: (call: Call) => Promise<unknown>) {
  const calls: Call[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    const call = { ...body, runId: decodeURIComponent(url.split("/runs/")[1]!.split("/")[0]!), signal: init.signal }
    calls.push(call)
    const json = await answer(call)
    return Response.json(json)
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

test("B1: steers to one run go out one after another, in the order they were sent", async () => {
  const held: Array<() => void> = []
  const f = fetchFixture((call) => new Promise((resolve) => held.push(() => resolve({ ok: true, receipt: receipt("run_A", call.messageId, call.message) }))))
  const runtime = createAgentChatSteerUiRuntime({ current: () => runtimeState(), storage: memoryStorage().storage, fetchImpl: f.fetchImpl })
  const one = runtime.submit({ runId: "run_A", messageId: "m1", message: "one" })
  const two = runtime.submit({ runId: "run_A", messageId: "m2", message: "two" })
  while (f.calls.length === 0) await tick()
  for (let i = 0; i < 20; i++) await tick()
  assert.deepEqual(f.calls.map((call) => call.message), ["one"], "the second waits for the first's answer")
  held.shift()!()
  assert.equal(await one, "delivered")
  while (f.calls.length < 2) await tick()
  held.shift()!()
  assert.equal(await two, "delivered")
  assert.deepEqual(f.calls.map((call) => call.message), ["one", "two"])
  runtime.dispose()
})

/** The browser's hashes end in the order the test releases them, or fail. */
function holdHashes(t: TestContext) {
  const held = new Map<string, { release(): void; fail(): void }>()
  const digest = crypto.subtle.digest.bind(crypto.subtle)
  t.mock.method(crypto.subtle, "digest", async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
    const text = new TextDecoder().decode(data)
    const word = ["one", "two"].find((message) => text.includes(`"message":"${message}"`) && !held.has(message))
    if (word) await new Promise<void>((resolve, reject) => held.set(word, { release: resolve, fail: () => reject(new Error("hash failed")) }))
    return digest(algorithm, data)
  })
  return held
}

test("B1: two messages sent in the same instant keep their order when the second's hash ends first", async (t) => {
  const hashes = holdHashes(t)
  const f = fetchFixture(async (call) => ({ ok: true, receipt: receipt("run_A", call.messageId, call.message) }))
  const pending: string[] = []
  const runtime = createAgentChatSteerUiRuntime({ storage: memoryStorage().storage, fetchImpl: f.fetchImpl,
    current: () => runtimeState({ rememberPending: (attempt: { message: string }) => { pending.push(attempt.message) } }) })
  const one = runtime.submit({ runId: "run_A", messageId: "m1", message: "one" })
  const two = runtime.submit({ runId: "run_A", messageId: "m2", message: "two" })
  while (hashes.size < 2) await tick()
  hashes.get("two")!.release()
  for (let i = 0; i < 20; i++) await tick()
  assert.deepEqual(f.calls.map((call) => call.message), [], "the second waits for the first, whose hash is not ready")
  hashes.get("one")!.release()
  assert.deepEqual(await Promise.all([one, two]), ["delivered", "delivered"])
  assert.deepEqual(f.calls.map((call) => call.message), ["one", "two"])
  assert.deepEqual(pending, ["one", "two"], "the last message sent is the one remembered as pending")
  runtime.dispose()
})

test("B1: a message whose hash fails gives its place in line to the next one", async (t) => {
  const hashes = holdHashes(t)
  const f = fetchFixture(async (call) => ({ ok: true, receipt: receipt("run_A", call.messageId, call.message) }))
  const runtime = createAgentChatSteerUiRuntime({ current: () => runtimeState(), storage: memoryStorage().storage, fetchImpl: f.fetchImpl })
  const one = runtime.submit({ runId: "run_A", messageId: "m1", message: "one" })
  const two = runtime.submit({ runId: "run_A", messageId: "m2", message: "two" })
  while (hashes.size < 2) await tick()
  hashes.get("two")!.release()
  hashes.get("one")!.fail()
  assert.equal(await one, "indeterminate")
  assert.equal(await two, "delivered")
  assert.deepEqual(f.calls.map((call) => call.message), ["two"], "nothing is sent for the message that could not be prepared")
  runtime.dispose()
})

test("B1: a steer request that hangs is aborted at the timeout and answered indeterminate", async () => {
  const f = fetchFixture((call) => new Promise((_, reject) => call.signal?.addEventListener("abort", () => reject(new Error("aborted")))))
  const runtime = createAgentChatSteerUiRuntime({ current: () => runtimeState(), storage: memoryStorage().storage, fetchImpl: f.fetchImpl, requestTimeoutMs: 25 })
  // Node's AbortSignal.timeout does not hold the event loop open; a browser tab does.
  const keepAlive = setInterval(() => undefined, 5)
  try {
    assert.equal(await runtime.submit({ runId: "run_A", messageId: "m1", message: "slow" }), "indeterminate")
  } finally { clearInterval(keepAlive) }
  assert.ok(f.calls[0]?.signal, "every steer request carries an abort signal")
  runtime.dispose()
})

test("B4: a steer fenced before its send (model switched) is a definite non-delivery, never sent", async () => {
  const f = fetchFixture(async () => { throw new Error("must not send") })
  const runtime = createAgentChatSteerUiRuntime({ current: () => runtimeState({ canUseRun: () => false }), storage: memoryStorage().storage, fetchImpl: f.fetchImpl })
  assert.equal(await runtime.submit({ runId: "run_A", messageId: "m1", message: "for the old model" }), "refused")
  assert.equal(f.calls.length, 0)
  runtime.dispose()
})

/** The receipt the host signs when the turn closed between Send and the message: it never reached the agent. */
const refusedReceipt = (call: Call & { runId?: string }, refusal: string) =>
  ({ receipt: { ...receipt(call.runId!, call.messageId, call.message), phase: "refused", native: null, refusal, projection: "pending" } })

for (const refusal of ["actor_closed", "actor_handed_over"]) test(`a message sent as the turn closed (${refusal}) is queued once for the next turn, not left unconfirmed`, async () => {
  const f = fetchFixture(async (call) => refusedReceipt(call, refusal))
  const runtime = createAgentChatSteerUiRuntime({ current: () => runtimeState(), storage: memoryStorage().storage, fetchImpl: f.fetchImpl })
  const queued: string[] = []
  const h = steerEntry({ box: { value: "one more thing" }, steer: (message) => runtime.submit({ runId: "run_A", messageId: "m1", message }),
    queue: async (reason, message) => { queued.push(`${reason}:${message}`); return "accepted" } })
  assert.equal(await h.send(), "accepted")
  assert.deepEqual(queued, ["steer_refused:one more thing"])
  assert.deepEqual(h.phases, ["sending:one more thing", "withdrawn:one more thing"], "no bubble says it is unconfirmed")
  assert.equal(h.rechecks.length, 0, "nothing is left to send it a second time")
  assert.deepEqual(f.calls.map((call) => call.action), ["deliver"])
  runtime.dispose()
})

test("a turn closed whose receipt says nothing certain keeps the message unconfirmed, never queued", async () => {
  const f = fetchFixture(async (call: Call & { runId?: string }) =>
    ({ receipt: { ...receipt(call.runId!, call.messageId, call.message), phase: "dispatching", native: null, refusal: null, projection: "pending" } }))
  const runtime = createAgentChatSteerUiRuntime({ current: () => runtimeState(), storage: memoryStorage().storage, fetchImpl: f.fetchImpl })
  const queued: string[] = []
  const h = steerEntry({ box: { value: "maybe there" }, steer: (message) => runtime.submit({ runId: "run_A", messageId: "m1", message }),
    queue: async (_reason, message) => { queued.push(message); return "accepted" } })
  assert.equal(await h.send(), "refused")
  assert.deepEqual(queued, [])
  assert.deepEqual(h.phases, ["sending:maybe there", "unconfirmed:maybe there"])
  runtime.dispose()
})

test("a message refused because Stop was closing the turn comes back to the person, and starts nothing", async () => {
  const f = fetchFixture(async (call) => { noteAgentChatPersonStop(stopKey); return refusedReceipt(call, "actor_stopping") })
  const runtime = createAgentChatSteerUiRuntime({ current: () => runtimeState(), storage: memoryStorage().storage, fetchImpl: f.fetchImpl })
  const queued: string[] = []
  const h = steerEntry({ box: { value: "before Stop" }, steer: (message) => runtime.submit({ runId: "run_A", messageId: "m1", message }),
    queue: async (_reason, message) => { queued.push(message); return "accepted" } })
  assert.equal(await h.send(), "refused")
  assert.deepEqual(queued, [])
  assert.equal(h.box.value, "before Stop")
  runtime.dispose()
})

function stored(runId: string, intentId: string, phase: string, message = "old") {
  const id = { ...identity, runId, intentId }
  const done = phase === "consumed" || phase === "accepted"
  return { identity: id, draftRevision: "r", message, bodyIdentity: "body", materials: [], attachmentSnapshot: null,
    version: 1, key: JSON.stringify([ns, intentId]), namespace: ns, createdAt: "2026-10-15T00:00:00.000Z", phase,
    attemptId: phase === "prepared" ? null : randomUUID(), receipt: done ? { any: "receipt" } : null,
    reason: phase === "refused" ? "steer_run_not_live" : null }
}

test("B3: recovery skips terminal intents without a lookup and prunes those of other runs", async () => {
  const memory = memoryStorage([stored("run_old", "a", "consumed"), stored("run_old", "b", "refused"), stored("run_A", "c", "consumed")])
  const f = fetchFixture(async () => { throw new Error("no lookup for a terminal intent") })
  const runtime = createAgentChatSteerUiRuntime({ current: () => runtimeState(), storage: memory.storage, fetchImpl: f.fetchImpl })
  await runtime.recover()
  assert.equal(f.calls.length, 0)
  assert.deepEqual(memory.removed.sort(), [JSON.stringify([ns, "a"]), JSON.stringify([ns, "b"])])
  assert.ok(memory.records.has(JSON.stringify([ns, "c"])), "the current run's own records stay")
  runtime.dispose()
})

test("B3: a steer sent while recovery reconciles waits behind it instead of being refused", async () => {
  const memory = memoryStorage([stored("run_A", "unsure", "unknown", "unsure words")])
  let releaseLookup!: () => void
  const f = fetchFixture((call) => call.action === "reconcile"
    ? new Promise((resolve) => { releaseLookup = () => resolve({ ok: false }) })
    : Promise.resolve({ ok: true, receipt: receipt("run_A", call.messageId, call.message) }))
  const runtime = createAgentChatSteerUiRuntime({ current: () => runtimeState(), storage: memory.storage, fetchImpl: f.fetchImpl })
  const recovering = runtime.recover()
  while (f.calls.length === 0) await tick()
  const sent = runtime.submit({ runId: "run_A", messageId: "fresh", message: "new words" })
  for (let i = 0; i < 20; i++) await tick()
  assert.deepEqual(f.calls.map((call) => call.action), ["reconcile"], "the new steer waits for recovery")
  releaseLookup()
  await recovering
  assert.equal(await sent, "delivered")
  assert.deepEqual(f.calls.map((call) => call.action), ["reconcile", "deliver"])
  runtime.dispose()
})

// ---------------------------------------------------------------------------
// B13: the line under the message
// ---------------------------------------------------------------------------

test("recovering a native accepted Steer clears its local Send again without sending again", async () => {
  const conversation = "ws:conv", message = "Recovered steer words"
  const target = { runId: "run_A", messageId: "unknown-steer" }
  const record = { ...stored(target.runId, target.messageId, "unknown", message), bodyIdentity: steerBodyHash(message) }
  const memory = memoryStorage([record])
  const native = createAgentChatHarnessTelemetry()
  const attempts = settleAgentChatComposerLocalSteerAttempt(new Map(), conversation, target, { state: "unconfirmed", retry() {} })
  const presentation = () => {
    const [steer] = readAgentChatComposerSteerReceiptsForConversation(attempts, conversation, native.steers)
    assert.ok(steer)
    return presentCodevalancheStudioMidRunSteer(steer)
  }
  assert.equal(presentation().action, "send_again")
  const f = fetchFixture(async call => ({ ok: true, receipt: receipt(target.runId, call.messageId, call.message) }))
  const projected: Array<{ id: string; body: string }> = []
  const runtime = createAgentChatSteerUiRuntime({
    current: () => runtimeState({
      project: ({ id, body }: { id: string; body: string }) => projected.push({ id, body }),
      recordAcceptedSteer: (delivery: Parameters<typeof recordAgentChatHarnessSteerDelivery>[1]) =>
        recordAgentChatHarnessSteerDelivery(native, delivery),
    }),
    storage: memory.storage, fetchImpl: f.fetchImpl,
  })
  try { await runtime.recover() } finally { runtime.dispose() }
  assert.deepEqual(f.calls.map(({ action, messageId }) => [action, messageId]), [["reconcile", target.messageId]])
  assert.deepEqual(projected, [{ id: "desktop-run-steer:run_A:unknown-steer", body: message }])
  assert.deepEqual(readAgentChatComposerSteerReceiptsForConversation(attempts, conversation, native.steers),
    [{ ...target, conversationKey: conversation, state: "steering", sameTurn: null }])
  assert.equal(presentation().action, null, "native acceptance removes Send again")
  assert.equal(presentation().line, "", "delivery alone does not publish Read by the agent")
})

test("B13: sending keeps its receipt without an extra footer; a harness receipt is never overwritten", () => {
  const key = "ws:conv", target = { runId: "run_A", messageId: "m1" }
  const sending = settleAgentChatComposerLocalSteerAttempt(new Map(), key, target, { state: "sending" })
  const receipts = readAgentChatComposerSteerReceiptsForConversation(sending, key)
  assert.equal(receipts[0]?.state, "sending")
  const notice = buildCodevalancheStudioComposerFollowUpNotice({ isRunningAgent: false, capability: STEER, steers: receipts })
  assert.equal(notice?.sent[0]?.state, "sending", "a message on its way keeps its line after the run ends")
  // Owner contract, 3 Nov: the sent message stays full strength without an
  // extra status footer. Receipt authority remains independently testable.
  assert.equal(notice?.sent[0]?.text, "")
  const unknown = settleAgentChatComposerLocalSteerAttempt(sending, key, target, { state: "unconfirmed", retry() {} })
  const native = [{ ...target, state: "picked_up" as const, sameTurn: true,
    deliveredTurnId: "turn", turnId: "turn", deliveredAt: "2026-10-15T00:00:00.000Z", pickedUpAt: "2026-10-15T00:00:01.000Z" }]
  assert.ok(readAgentChatComposerSteerReceiptsForConversation(unknown, key)[0]?.retry)
  assert.deepEqual(readAgentChatComposerSteerReceiptsForConversation(unknown, key, native),
    [{ ...target, conversationKey: key, state: "picked_up", sameTurn: true }], "native pickup takes priority over local Retry")
  assert.deepEqual(readAgentChatComposerSteerReceiptsForConversation(settleAgentChatComposerLocalSteerAttempt(sending, key, target, null), key), [])
})
