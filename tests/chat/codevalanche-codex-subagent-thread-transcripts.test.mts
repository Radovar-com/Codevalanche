/**
 * Owner, 11 Oct 2026: a Codex subagent's detail is its TRANSCRIPT, live too --
 * as Claude Code's already is. The app-server streams the subagents' own
 * threads on the run's connection (every v2 notification names its
 * `threadId`); the run used to drop them.
 *
 * Runs the REAL notification owner and the REAL output batch over the pinned
 * protocol's shapes (`ItemStartedNotification`, `TurnCompletedNotification`,
 * `ThreadTokenUsageUpdatedNotification`, `Thread.parentThreadId` / `source`
 * / `agentNickname` / `agentRole`, `collabAgentToolCall.receiverThreadIds`)
 * into a journal, then reads that journal with the turn's steps fold and the
 * subagent transcript fold. The parent turn's answer, usage, identity and end
 * must not move by one byte because a subagent worked.
 */
import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { createCodexNotificationHandler } = await import("../../lib/desktop/codexCliRunNotificationOwner.ts")
const { createCodexRunOutputCoalescer } = await import("../../lib/desktop/codexCliRunOutputCoalescer.ts")
const { createCodexSubagentThreadForwarder } = await import("../../lib/desktop/codexCliSubagentThreadForwarder.ts")
const { foldCodevalancheAgentRunSteps } = await import("../../lib/agent/codevalancheAgentRunSteps.ts")
const {
  createCodevalancheAgentSubagentTranscriptFold,
  foldCodevalancheAgentSubagentSummaries,
  foldCodevalancheAgentSubagentTranscript,
} = await import("../../lib/agent/codevalancheAgentSubagentTranscripts.ts")
const { CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_FORMAT } = await import("../../lib/agent/codevalancheAgentCodexSubagentThreadEvents.ts")

const PROJECT = "C:\\Users\\me\\projects\\shop"
const BASE_MS = Date.parse("2026-10-11T09:00:00.000Z")
const SECRET = "sk-proj-SyntheticKeyForRedaction0123456789abcdef"
const ROOT = "thread_root"
const TURN = "turn_root"
const CHILD = "thread_child_ada"
const CHILD_TURN = "turn_child_1"
const CHILD_ANSWER = "child-only-answer: the refresh path resets the discount."

/** The run as the provider wires it: notifications -> owner -> output batch -> journal. */
function codexRun(runId = "run_codex_sub") {
  const journal: CodevalancheAgentEvent[] = []
  let seq = 0
  const push = (kind: CodevalancheAgentEvent["kind"], payload: unknown) => {
    seq += 1
    journal.push({ v: 1, runId, seq, ts: new Date(BASE_MS + seq * 1000).toISOString(), kind, payloadV: 1, payload } as CodevalancheAgentEvent)
  }
  push("run.started", { actor: { id: "u", kind: "local_user" }, workspace: { id: "w1", rootRef: `local:${PROJECT}` } })
  const stdout: string[] = []
  const calls = { terminal: [] as unknown[], tokenUsage: 0, turnEnded: 0, steerPickups: [] as unknown[], errors: [] as unknown[], protocol: [] as string[] }
  const coalescer = createCodexRunOutputCoalescer({
    emit: {
      stdout: (chunk: string) => { stdout.push(chunk); push("tool.stdout", { toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", chunk }) },
      evidence: (evidence: Record<string, unknown>) => push("evidence.added", { toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", ...evidence }),
    } as never,
    streamedAnswer: { text: "", itemId: null },
    onEvidence: () => {},
    onError: (error) => { throw error },
    knownSecrets: [SECRET],
  })
  const state = {
    threadId: null, turnId: null, planSteps: [], planCurrentStepId: null, activePlanActivityItemId: null, planActivity: null,
    assistantMessage: "", attachmentAcknowledged: true, usage: null, contextWindow: null, terminalSettled: false,
  } as Parameters<typeof createCodexNotificationHandler>[1]
  const handle = createCodexNotificationHandler({
    apiKey: SECRET, pendingFileChangePaths: new Map(),
    readNestedId: (value: unknown) => (value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string" ? (value as { id: string }).id : null),
    emitProtocolEvent: (method: string, params: unknown) => { calls.protocol.push(method); coalescer.push(method, params) },
    observePluginMcpStartup: () => {}, startPrefillWaiting: () => {}, stopPrefillWaiting: () => {}, emitAgentPlan: () => {}, itemCounts: {},
    emitSteerPickups: (turnId: string | null) => { calls.steerPickups.push(turnId) },
    attachments: [], hasExactAttachmentAcknowledgement: () => true,
    steerPickups: { noteTurnEnded() { calls.turnEnded += 1 } } as never,
    selectedModelId: "codex:gpt-5.6-sol", choice: { connectionId: "c" }, readLocalEngineContextWindow: () => null,
    credentialRoute: "local_engine", usageEnv: {}, signInScope: null, observedRateLimitWindows: { current: [] },
    onTokenUsage: () => { calls.tokenUsage += 1 }, onTransportError: (value: unknown) => { calls.errors.push(value) },
    terminalResolve: (value: unknown) => { calls.terminal.push(value) },
  } as never, state)
  const send = (method: string, params: unknown) => { handle(method, params); coalescer.flush() }
  return { journal, stdout, calls, state, send, done: () => coalescer.dispose() }
}

const usage = (totalTokens: number) => ({
  total: { totalTokens, inputTokens: totalTokens - 300, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 0 },
  last: { totalTokens, inputTokens: totalTokens - 300, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 0 },
  modelContextWindow: 258000,
})
const spawn = (status: "inProgress" | "completed", receivers: string[], states: Record<string, unknown> = {}) => ({
  threadId: ROOT, turnId: TURN, [status === "inProgress" ? "startedAtMs" : "completedAtMs"]: BASE_MS,
  item: { type: "collabAgentToolCall", id: "call_spawn", tool: "spawnAgent", status, senderThreadId: ROOT, receiverThreadIds: receivers, prompt: "Find why the discount disappears in src/", model: null, reasoningEffort: null, agentsStates: states },
})
const command = (status: "inProgress" | "completed") => ({
  threadId: CHILD, turnId: CHILD_TURN, [status === "inProgress" ? "startedAtMs" : "completedAtMs"]: BASE_MS,
  item: {
    type: "commandExecution", id: "cmd_child_1", command: "rg -n discount src", cwd: PROJECT, processId: null, source: "agent", status,
    commandActions: [{ type: "search", command: "rg -n discount src", query: "discount", path: "src" }],
    aggregatedOutput: status === "completed" ? `src/cart.ts:14: discount = 0\nOPENAI_API_KEY=${SECRET}` : null,
    exitCode: status === "completed" ? 0 : null, durationMs: status === "completed" ? 900 : null,
  },
})

/** The parent spawns Ada, Ada works in her own thread, the parent waits and answers. */
function delegatedRun(run: ReturnType<typeof codexRun>, until: "child_working" | "child_done" | "all" = "all") {
  run.send("thread/started", { thread: { id: ROOT } })
  run.send("turn/started", { threadId: ROOT, turn: { id: TURN, status: "inProgress", items: [] } })
  run.send("item/agentMessage/delta", { threadId: ROOT, turnId: TURN, itemId: "msg_root", delta: "Delegating " })
  run.send("item/started", spawn("inProgress", []))
  run.send("thread/started", { thread: {
    id: CHILD, parentThreadId: ROOT, agentNickname: "Ada", agentRole: "explorer", preview: "Find why the discount disappears in src/",
    source: { subAgent: { thread_spawn: { parent_thread_id: ROOT, depth: 1, agent_path: null, agent_nickname: "Ada", agent_role: "explorer" } } },
  } })
  run.send("item/completed", spawn("completed", [CHILD], { [CHILD]: { status: "running", message: null } }))
  run.send("turn/started", { threadId: CHILD, turn: { id: CHILD_TURN, status: "inProgress", items: [], error: null } })
  run.send("item/completed", { threadId: CHILD, turnId: CHILD_TURN, completedAtMs: BASE_MS, item: { type: "userMessage", id: "child_prompt", content: [{ type: "text", text: "Find why the discount disappears in src/" }] } })
  run.send("item/started", command("inProgress"))
  run.send("item/commandExecution/outputDelta", { threadId: CHILD, turnId: CHILD_TURN, itemId: "cmd_child_1", delta: "src/cart.ts:14" })
  if (until === "child_working") return
  run.send("item/completed", command("completed"))
  run.send("item/agentMessage/delta", { threadId: CHILD, turnId: CHILD_TURN, itemId: "msg_child", delta: CHILD_ANSWER })
  run.send("item/completed", { threadId: CHILD, turnId: CHILD_TURN, completedAtMs: BASE_MS, item: { type: "agentMessage", id: "msg_child", text: CHILD_ANSWER } })
  run.send("thread/tokenUsage/updated", { threadId: CHILD, turnId: CHILD_TURN, tokenUsage: usage(5300) })
  run.send("error", { threadId: CHILD, turnId: CHILD_TURN, willRetry: false, error: { message: "child-only-failure" } })
  run.send("turn/completed", { threadId: CHILD, turn: { id: CHILD_TURN, status: "completed", items: [], error: null, durationMs: 4200 } })
  if (until === "child_done") return
  run.send("item/completed", {
    threadId: ROOT, turnId: TURN, completedAtMs: BASE_MS,
    item: { type: "collabAgentToolCall", id: "call_wait", tool: "wait", status: "completed", senderThreadId: ROOT, receiverThreadIds: [CHILD], prompt: null, model: null, reasoningEffort: null, agentsStates: { [CHILD]: { status: "completed", message: CHILD_ANSWER } } },
  })
  run.send("item/completed", { threadId: ROOT, turnId: TURN, completedAtMs: BASE_MS, item: { type: "agentMessage", id: "msg_root", text: "Delegating done: the parent answer." } })
  run.send("thread/tokenUsage/updated", { threadId: ROOT, turnId: TURN, tokenUsage: usage(900) })
  run.send("turn/completed", { threadId: ROOT, turn: { id: TURN, status: "completed", items: [], error: null, durationMs: 9000 } })
  run.journal.push({ ...run.journal.at(-1)!, seq: run.journal.at(-1)!.seq + 1, kind: "run.finished", payload: {} } as CodevalancheAgentEvent)
}

const evidenceLines = (journal: readonly CodevalancheAgentEvent[]) => journal
  .filter((event) => event.kind === "evidence.added")
  .map((event) => String((event.payload as { content?: unknown }).content ?? ""))

test("a subagent's own thread never completes, interrupts or appends to the parent turn", () => {
  const run = codexRun()
  try {
    delegatedRun(run, "child_done")
    // The child worked, answered, reported its size, erred and ended its turn: the parent did not move.
    assert.deepEqual(run.calls.terminal, [], "a subagent's turn/completed never settles the parent")
    assert.equal(run.state.terminalSettled, false)
    assert.equal(run.state.threadId, ROOT, "the run's identity stays the parent's thread")
    assert.equal(run.state.turnId, TURN)
    assert.equal(run.state.assistantMessage, "", "the subagent's message is not the parent's answer")
    assert.equal(run.state.usage, null, "the subagent's size is not the parent's usage")
    assert.equal(run.calls.tokenUsage, 0)
    assert.equal(run.calls.turnEnded, 0, "no turn boundary for the parent's steers")
    assert.deepEqual(run.calls.steerPickups, [])
    assert.deepEqual(run.calls.errors, [], "a subagent's error is not the run's transport error")
    // Nothing of the subagent on the parent's stream (the parent's own spawn call names it, as before).
    assert.ok(run.stdout.every((chunk) => !chunk.includes("child-only") && !chunk.includes("cmd_child_1") && !chunk.includes(CHILD_TURN)), "no subagent line on stdout")
    const deltas = run.stdout.map((chunk) => JSON.parse(chunk) as Record<string, unknown>).filter((line) => line.format === "codevalanche.assistant_delta.v1")
    assert.deepEqual(deltas.map((line) => [line.itemId, line.text]), [["msg_root", "Delegating "]], "the parent's answer is not appended to, nor closed")
    // No root semantic line ever names the subagent's thread.
    for (const line of evidenceLines(run.journal).filter((content) => content.startsWith("{\"schema\""))) {
      const raw = (JSON.parse(line) as { raw: Record<string, unknown> }).raw
      assert.notEqual(raw.threadId, CHILD, `root line for ${String(raw.type)}`)
      assert.notEqual((raw.thread as { id?: unknown } | undefined)?.id, CHILD)
    }

    // The parent goes on and ends exactly as before.
    run.send("item/completed", {
      threadId: ROOT, turnId: TURN, completedAtMs: BASE_MS,
      item: { type: "collabAgentToolCall", id: "call_wait", tool: "wait", status: "completed", senderThreadId: ROOT, receiverThreadIds: [CHILD], prompt: null, model: null, reasoningEffort: null, agentsStates: { [CHILD]: { status: "completed", message: CHILD_ANSWER } } },
    })
    run.send("item/completed", { threadId: ROOT, turnId: TURN, completedAtMs: BASE_MS, item: { type: "agentMessage", id: "msg_root", text: "Delegating done: the parent answer." } })
    run.send("thread/tokenUsage/updated", { threadId: ROOT, turnId: TURN, tokenUsage: usage(900) })
    run.send("turn/completed", { threadId: ROOT, turn: { id: TURN, status: "completed", items: [], error: null, durationMs: 9000 } })
    assert.equal(run.calls.terminal.length, 1)
    assert.equal((run.calls.terminal[0] as { id?: unknown }).id, TURN, "settled by the parent's own turn")
    assert.equal(run.state.assistantMessage, "Delegating done: the parent answer.")
    assert.equal(run.calls.tokenUsage, 1)
    assert.equal(run.calls.turnEnded, 1)
    assert.equal(run.state.usage?.input_tokens, 600, "the parent's usage is the parent's numbers")
  } finally {
    run.done()
  }
})

test("the subagent's own items, turns and size are journaled as its own lines, redacted and without deltas", () => {
  const run = codexRun()
  try {
    delegatedRun(run)
    const own = evidenceLines(run.journal)
      .filter((content) => content.startsWith(`{"format":"${CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_FORMAT}"`))
      .map((content) => JSON.parse(content) as Record<string, unknown>)
    assert.deepEqual(own.map((line) => [line.threadId, line.method, (line.item as { type?: unknown } | undefined)?.type ?? null]), [
      [CHILD, "thread/started", null],
      [CHILD, "turn/started", null],
      [CHILD, "item/completed", "userMessage"],
      [CHILD, "item/started", "commandExecution"],
      [CHILD, "item/completed", "commandExecution"],
      [CHILD, "item/completed", "agentMessage"],
      [CHILD, "thread/tokenUsage/updated", null],
      [CHILD, "turn/completed", null],
    ], "items, turns and size; never a delta, never its error notification")
    assert.deepEqual(own[0]!.thread, { parentThreadId: ROOT, agentNickname: "Ada", agentRole: "explorer" })
    assert.deepEqual(own[6]!.tokenUsage, { total: { totalTokens: 5300 } }, "the thread's own total, nothing guessed")
    assert.deepEqual(own[7]!.turn, { id: CHILD_TURN, status: "completed", durationMs: 4200 })
    const whole = JSON.stringify(own)
    assert.ok(!whole.includes(SECRET), "redacted like the parent's lines")
    assert.ok(whole.includes("src/cart.ts:14: discount = 0"))
    assert.ok(!run.calls.protocol.includes("error"), "the subagent's error is not a protocol event")
  } finally {
    run.done()
  }
})

test("the parent turn's steps and words stay the parent's; the subagent's are its transcript", () => {
  const run = codexRun()
  try {
    delegatedRun(run)
    const turn = foldCodevalancheAgentRunSteps(run.journal)
    assert.ok(turn.steps.every((step) => !step.id.includes("cmd_child_1")), "the subagent's command is not a step of the turn")
    assert.ok(turn.narration.every((item) => !item.text.includes("child-only")), "the subagent's words are not the turn's")
    // The parent's last message is its answer (not narration); a subagent message that leaked would be narration.
    assert.deepEqual(turn.narration.map((item) => item.text), [])
    assert.deepEqual(turn.steps.map((step) => [step.id, step.kind]), [[`subagent:${CHILD}`, "subagent"]], "the turn's one row for Ada, as before")

    const transcript = foldCodevalancheAgentSubagentTranscript(run.journal, CHILD)
    assert.ok(transcript)
    assert.equal(transcript.source, "codex")
    assert.equal(transcript.label, "Ada", "the name its thread was given")
    assert.equal(transcript.role, "explorer")
    assert.equal(transcript.prompt, "Find why the discount disappears in src/")
    assert.equal(transcript.status, "finished")
    assert.equal(transcript.report, CHILD_ANSWER)
    assert.equal(transcript.tokens, 5300)
    assert.equal(transcript.tokensEstimated, false, "Codex's own count for its thread")
    assert.equal(transcript.durationMs, 4200, "its turns' own durations")
    assert.ok(transcript.steps, "a Codex agent now has steps")
    assert.deepEqual(transcript.steps.steps.map((step) => [step.id, step.status]), [["codex:cmd_child_1", "done"]])
    assert.ok(!JSON.stringify(transcript).includes(SECRET))
    assert.deepEqual(transcript.steps.narration.map((item) => item.text), [], "its last words are its report, not repeated")

    const summaries = foldCodevalancheAgentSubagentSummaries(run.journal)
    assert.deepEqual(summaries.map(({ childId, source, label, role, status, tokens, tokensEstimated, durationMs }) => ({ childId, source, label, role, status, tokens, tokensEstimated, durationMs })), [
      { childId: CHILD, source: "codex", label: "Ada", role: "explorer", status: "finished", tokens: 5300, tokensEstimated: false, durationMs: 4200 },
    ])
  } finally {
    run.done()
  }
})

test("an active Codex agent's transcript grows live, event by event", () => {
  const run = codexRun()
  try {
    delegatedRun(run, "child_working")
    const fold = createCodevalancheAgentSubagentTranscriptFold()
    for (const event of run.journal) fold.accept(event)
    const working = fold.get(CHILD)
    assert.ok(working)
    assert.equal(working.status, "working")
    assert.deepEqual(working.steps?.steps.map((step) => [step.id, step.status]), [["codex:cmd_child_1", "running"]], "its running command, before it ends")
    assert.equal(working.tokens, null, "no size until Codex reports one")
    assert.equal(fold.get(CHILD), working, "unchanged: the same object")

    const seen = run.journal.length
    run.send("item/completed", command("completed"))
    run.send("thread/tokenUsage/updated", { threadId: CHILD, turnId: CHILD_TURN, tokenUsage: usage(2100) })
    const version = fold.version
    for (const event of run.journal.slice(seen)) fold.accept(event)
    assert.ok(fold.version > version)
    const later = fold.get(CHILD)
    assert.notEqual(later, working)
    assert.deepEqual(later?.steps?.steps.map((step) => [step.id, step.status]), [["codex:cmd_child_1", "done"]])
    assert.equal(later?.tokens, 2100)
    assert.equal(later?.status, "working", "still working until Codex says it ended")
  } finally {
    run.done()
  }
})

test("only the parent's agents are kept: Codex's own helper threads are not, and an agent's first lines wait until it is known", () => {
  const sent: Array<[string, string]> = []
  const forwarder = createCodexSubagentThreadForwarder({ emit: (event) => { sent.push([event.threadId, event.method]) } })
  // A review Codex runs for itself: never a subagent of the run.
  forwarder.forward("thread/started", { thread: { id: "thread_review", parentThreadId: ROOT, source: { subAgent: "review" } } }, "thread_review")
  forwarder.forward("item/completed", { threadId: "thread_review", turnId: "t", item: { type: "agentMessage", id: "r1", text: "looks fine" } }, "thread_review")
  // A thread that does not say where it came from waits for the parent to name it.
  forwarder.forward("thread/started", { thread: { id: "thread_bob" } }, "thread_bob")
  forwarder.forward("item/completed", { threadId: "thread_bob", turnId: "t", item: { type: "agentMessage", id: "b1", text: "hi" } }, "thread_bob")
  forwarder.forward("item/agentMessage/delta", { threadId: "thread_bob", turnId: "t", itemId: "b1", delta: "hi" }, "thread_bob")
  forwarder.forward("item/completed", { threadId: "thread_stranger", turnId: "t", item: { type: "agentMessage", id: "s1", text: "?" } }, "thread_stranger")
  assert.deepEqual(sent, [])
  forwarder.observeRoot("item/completed", { item: { type: "collabAgentToolCall", id: "c", tool: "spawnAgent", receiverThreadIds: ["thread_bob"] } })
  assert.deepEqual(sent, [["thread_bob", "thread/started"], ["thread_bob", "item/completed"]], "in order, without the delta")
  // Bob's own spawn names his agent.
  forwarder.forward("item/completed", { threadId: "thread_bob", turnId: "t", item: { type: "collabAgentToolCall", id: "c2", tool: "spawnAgent", receiverThreadIds: ["thread_carol"] } }, "thread_bob")
  forwarder.forward("turn/started", { threadId: "thread_carol", turn: { id: "tc" } }, "thread_carol")
  assert.deepEqual(sent.slice(2), [["thread_bob", "item/completed"], ["thread_carol", "turn/started"]])
  assert.ok(sent.every(([threadId]) => threadId !== "thread_review" && threadId !== "thread_stranger"))
})
