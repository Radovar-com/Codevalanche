import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs/promises"

import {
  createCodevalancheAgentRunOwner,
  type CodevalancheAgentEventStore,
  type CodevalancheAgentProviderExecutor,
} from "../lib/agent/codevalancheAgentRunOwner.ts"
import { buildCodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { createClaudeCliStreamCollector } from "../compat/motor-node/retained-claude/lib/desktop/claudeCliStreamCollector.ts"

test("run-owner question leaf clones answer selections without sharing mutable arrays", async () => {
  const leaf = await import("../lib/agent/codevalancheAgentRunOwnerUserQuestion.ts").catch(() => null)
  assert.ok(leaf, "run-owner question leaf is missing")
  const answers = { question_1: { selectedOptionIds: ["option_1"], freeText: "literal" } }
  const copied = leaf.cloneUserQuestionAnswers(answers)
  assert.deepEqual(copied, answers)
  assert.notEqual(copied.question_1.selectedOptionIds, answers.question_1.selectedOptionIds)
})

const RUNTIME_IDENTITY = {
  ownerId: "codevalanche-agent-run-owner",
  runtimeInstanceId: "11111111-1111-4111-8111-111111111111",
} as const

function createStore(): CodevalancheAgentEventStore {
  const events: import("../lib/agent/codevalancheAgentPlatformKernel.ts").CodevalancheAgentEvent[] = []
  return {
    append(event) { events.push(structuredClone(event)) },
    list(runId) {
      return events
        .filter((event) => !runId || event.runId === runId)
        .map((event) => structuredClone(event))
    },
  }
}

function questionInterruption() {
  return {
    kind: "ask_user_question" as const,
    request: {
      requestId: "ask_1",
      questions: [{
        id: "question_1",
        header: "Framework",
        prompt: "Which framework should I use?",
        multiSelect: false,
        allowOther: true,
        options: [
          { id: "option_1", label: "React", description: "Use React." },
          { id: "option_2", label: "Vue", description: "Use Vue." },
        ],
      }],
    },
  }
}

function createHarness() {
  const store = createStore()
  const requests: Array<import("../lib/agent/codevalancheAgentPlatformKernel.ts").CodevalancheAgentProviderRequest> = []
  const provider: CodevalancheAgentProviderExecutor = {
    id: "external-agent",
    transport: "in_process",
    async execute(request) {
      requests.push(structuredClone(request))
      if (requests.length === 1) {
        return {
          ok: true,
          output: { assistantMessage: "" },
          interruption: questionInterruption(),
        }
      }
      return {
        ok: true,
        output: { assistantMessage: "Continuing with React." },
      }
    },
  }
  let id = 0
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: { "external-agent": provider },
    now: () => "2026-08-09T12:00:00.000Z",
    newId: (prefix) => `${prefix}_${++id}`,
    runtimeIdentity: RUNTIME_IDENTITY,
  })
  owner.startRun({
    runId: "run_exact",
    actor: { id: "user", kind: "local_user" },
    workspace: { id: "workspace_exact", rootRef: "local:C:/workspace", conversationId: "conversation_exact" },
    engine: { selectedModelId: "claude:claude-sonnet-4-5", source: "manual" },
    permissionMode: "ask",
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "fs.read_file",
    providerId: "external-agent",
    toolCallId: "tool_exact",
    toolInput: { relativePath: "app/page.tsx" },
  })
  return { owner, requests, store }
}

test("AskUserQuestion pauses the exact provider tool and resumes it once with bound answers", async () => {
  const { owner, requests } = createHarness()

  const waiting = await owner.runNextActions()
  assert.equal(waiting.status, "waiting_user_input")
  assert.deepEqual(waiting.pendingUserQuestion, {
    requestId: "ask_1",
    toolCallId: "tool_exact",
    providerId: "external-agent",
    status: "waiting",
    requestedAt: "2026-08-09T12:00:00.000Z",
    // A century out: the question is answered on the user's clock, never timed out.
    expiresAt: "2126-07-16T12:00:00.000Z",
    questions: questionInterruption().request.questions,
    answers: null,
  })
  assert.equal(waiting.toolCalls[0]?.status, "running")

  owner.answerUserQuestion({
    requestId: "ask_1",
    answers: { question_1: { selectedOptionIds: ["option_1"], freeText: "Use TypeScript." } },
  })
  const resumed = await owner.runNextActions()

  assert.equal(requests.length, 2)
  assert.equal(requests[1]?.runId, "run_exact")
  assert.equal(requests[1]?.providerId, "external-agent")
  assert.equal(requests[1]?.operation?.payload.operationId, "tool_exact")
  assert.equal(requests[1]?.verifiedPermission?.verified, true)
  assert.deepEqual(requests[1]?.userQuestionResume, {
    requestId: "ask_1",
    questions: questionInterruption().request.questions,
    answers: { question_1: { selectedOptionIds: ["option_1"], freeText: "Use TypeScript." } },
  })
  assert.equal(resumed.pendingUserQuestion?.status, "resumed")
  assert.equal(resumed.toolCalls[0]?.status, "resolved")

  assert.throws(() => owner.answerUserQuestion({
    requestId: "ask_1",
    answers: { question_1: { selectedOptionIds: ["option_2"] } },
  }), /ask_user_question_already_settled/)
  await owner.runNextActions()
  assert.equal(requests.length, 2, "a settled answer must never invoke the provider again")
})

test("AskUserQuestion answer refuses mismatched request and invalid options without mutating the log", async () => {
  const { owner } = createHarness()
  await owner.runNextActions()
  const before = owner.events()

  assert.throws(() => owner.answerUserQuestion({
    requestId: "ask_other",
    answers: { question_1: { selectedOptionIds: ["option_1"] } },
  }), /ask_user_question_identity_mismatch/)
  assert.throws(() => owner.answerUserQuestion({
    requestId: "ask_1",
    answers: { question_1: { selectedOptionIds: ["option_unknown"] } },
  }), /ask_user_question_answer_invalid/)
  assert.deepEqual(owner.events(), before)
})

test("restart reconciliation preserves a waiting question but never replays a started one-shot resume", async () => {
  const { owner, store, requests } = createHarness()
  await owner.runNextActions()

  const restartedWaiting = createCodevalancheAgentRunOwner({
    store,
    providers: {},
    now: () => "2026-08-09T12:30:00.000Z",
    newId: (prefix) => `${prefix}_restart`,
    runtimeIdentity: RUNTIME_IDENTITY,
  })
  restartedWaiting.resumeRun("run_exact")
  assert.equal(restartedWaiting.reconcileInterruptedExternalAgentRun({ workerActive: false }).status, "waiting_user_input")
  assert.equal(requests.length, 1)

  restartedWaiting.answerUserQuestion({
    requestId: "ask_1",
    answers: { question_1: { selectedOptionIds: ["option_1"] } },
  })
  const resumeProvider: CodevalancheAgentProviderExecutor = {
    id: "external-agent",
    transport: "in_process",
    async execute() { throw new Error("simulated restart during resume") },
  }
  const resumeOwner = createCodevalancheAgentRunOwner({
    store,
    providers: { "external-agent": resumeProvider },
    now: () => "2026-08-09T12:31:00.000Z",
    newId: (prefix) => `${prefix}_resume`,
    runtimeIdentity: RUNTIME_IDENTITY,
  })
  resumeOwner.resumeRun("run_exact")
  await resumeOwner.runNextActions()

  const afterResumeRestart = createCodevalancheAgentRunOwner({
    store,
    providers: { "external-agent": resumeProvider },
    now: () => "2026-08-09T12:32:00.000Z",
    newId: (prefix) => `${prefix}_after`,
    runtimeIdentity: RUNTIME_IDENTITY,
  })
  assert.throws(() => afterResumeRestart.resumeRun("run_exact"), /run_terminal/)
  assert.equal(requests.length, 1, "restart must not replay the original provider request")
})

test("a waiting AskUserQuestion keeps waiting across restarts and cancel reaches a cancelled terminal", async () => {
  // The question is answered on the user's clock: a restart a year later
  // finds it still waiting, never timed out (owner, 2026-09-09: no limit the
  // harness itself does not have).
  const parked = createHarness()
  await parked.owner.runNextActions()
  const laterOwner = createCodevalancheAgentRunOwner({
    store: parked.store,
    providers: {},
    now: () => "2027-08-10T12:00:00.001Z",
    newId: (prefix) => `${prefix}_later`,
    runtimeIdentity: RUNTIME_IDENTITY,
  })
  laterOwner.resumeRun("run_exact")
  const laterState = laterOwner.reconcileInterruptedExternalAgentRun({ workerActive: false })
  assert.equal(laterState.status, "waiting_user_input")
  assert.equal(laterState.pendingUserQuestion?.status, "waiting")
  assert.equal(laterOwner.events().some((event) => event.kind === "user_question.timed_out"), false)

  const cancelled = createHarness()
  await cancelled.owner.runNextActions()
  const cancelState = cancelled.owner.requestCancel({ reason: "user" })
  assert.equal(cancelState.status, "cancelled")
  assert.ok(cancelled.owner.events().some((event) => event.kind === "user_question.cancelled"))
  assert.equal(cancelled.requests.length, 1)
})

test("Claude stream collector captures native AskUserQuestion options and free-text authority", () => {
  const collector = createClaudeCliStreamCollector({
    started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {},
  })
  collector.ingestStdout(`${JSON.stringify({
    type: "assistant",
    message: {
      id: "message_1",
      model: "claude-sonnet-4-5",
      content: [{
        type: "tool_use",
        id: "ask_native_1",
        name: "AskUserQuestion",
        input: {
          questions: [{
            header: "Framework",
            question: "Which framework should I use?",
            multiSelect: false,
            options: [{ label: "React", description: "Use React." }, { label: "Vue", description: "Use Vue." }],
          }],
        },
      }],
    },
  })}\n`)
  collector.finalize({ emitDone: false })

  assert.deepEqual(collector.getUserQuestion(), {
    requestId: "ask_native_1",
    questions: questionInterruption().request.questions,
  })
})

test("Studio projection restores the durable waiting question after restart", async () => {
  const { owner } = createHarness()
  const state = await owner.runNextActions()
  const projection = buildCodevalancheAgentStudioProjection({ state, events: owner.events() })
  assert.equal(projection.status, "waiting_user_input")
  assert.equal(projection.pendingUserQuestion?.requestId, "ask_1")
  assert.match(projection.summary, /needs your answer/i)
})
test("a resume whose worker is alive survives a recovery sweep; late child output after a terminal run is dropped, not thrown", async () => {
  // Seen live (2026-09-09): the runs poll swept the run while the resumed
  // child was streaming, the "resuming" branch failed it without looking at
  // workerActive, and the child's next line threw out of the socket handler.
  const store = createStore()
  let releaseResume: (() => void) | null = null
  let captured: Parameters<NonNullable<CodevalancheAgentProviderExecutor["executeStreaming"]>>[1] | null = null
  const provider: CodevalancheAgentProviderExecutor = {
    id: "external-agent",
    transport: "in_process",
    async execute() {
      return { ok: true, output: { assistantMessage: "" }, interruption: questionInterruption() }
    },
    async executeStreaming(request, emit) {
      if (!request.userQuestionResume) {
        return { ok: true, output: { assistantMessage: "" }, interruption: questionInterruption() }
      }
      captured = emit
      await new Promise<void>((resolve) => { releaseResume = resolve })
      return { ok: true, output: { assistantMessage: "Continuing with React." } }
    },
  }
  let id = 0
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: { "external-agent": provider },
    now: () => "2026-08-09T12:00:00.000Z",
    newId: (prefix) => `${prefix}_${++id}`,
    runtimeIdentity: RUNTIME_IDENTITY,
  })
  owner.startRun({
    runId: "run_live",
    actor: { id: "user", kind: "local_user" },
    workspace: { id: "workspace_live", rootRef: "local:C:/workspace", conversationId: "conversation_live" },
    engine: { selectedModelId: "claude:claude-sonnet-4-5", source: "manual" },
    permissionMode: "ask",
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({ capabilityId: "fs.read_file", providerId: "external-agent", toolCallId: "tool_live", toolInput: { relativePath: "a.ts" } })
  const waiting = await owner.runNextActions()
  assert.equal(waiting.status, "waiting_user_input")
  owner.answerUserQuestion({ requestId: "ask_1", answers: { question_1: { selectedOptionIds: ["option_1"] } } })
  const resuming = owner.runNextActions()
  await new Promise((resolve) => setTimeout(resolve, 0))

  const sweeper = createCodevalancheAgentRunOwner({
    store, providers: {}, now: () => "2026-08-09T12:00:01.000Z", newId: (prefix) => `${prefix}_sweep`, runtimeIdentity: RUNTIME_IDENTITY,
  })
  sweeper.resumeRun("run_live")
  const swept = sweeper.reconcileInterruptedExternalAgentRun({ workerActive: true })
  assert.equal(swept.pendingUserQuestion?.status, "resuming", "a live worker keeps its resume")
  assert.notEqual(swept.status, "failed")

  releaseResume!()
  const finished = await resuming
  assert.equal(finished.pendingUserQuestion?.status, "resumed")
  assert.equal(finished.toolCalls[0]?.status, "resolved")

  // The run is terminal now; a late line from the child must be dropped.
  owner.finishRun({ reason: "done" })
  assert.doesNotThrow(() => captured!.evidence({ kind: "summary", content: "late line" }))
  assert.doesNotThrow(() => captured!.stdout("late stdout"))
})

// Owner's decision of 9 Oct 2026 (live register #31): AskUserQuestion stays a
// question card the application shows, and a SECOND, different question in
// the same run is shown too: never turned into the run's failure.
function secondQuestionInterruption() {
  return {
    kind: "ask_user_question" as const,
    request: {
      requestId: "ask_2",
      questions: [{
        id: "question_1",
        header: "Database",
        prompt: "Which database should I use?",
        multiSelect: false,
        allowOther: true,
        options: [{ id: "option_1", label: "SQLite" }, { id: "option_2", label: "Postgres" }],
      }],
    },
  }
}

test("a resumed turn that asks a second, different question shows it and resumes again with its answer", async () => {
  const { createInMemoryCodevalancheAgentEventStore } = await import("../lib/agent/codevalancheAgentRunOwnerInMemoryStore.ts")
  // The validating store: every append must leave a log the platform accepts.
  const store = createInMemoryCodevalancheAgentEventStore()
  const requests: Array<import("../lib/agent/codevalancheAgentPlatformKernel.ts").CodevalancheAgentProviderRequest> = []
  const provider: CodevalancheAgentProviderExecutor = {
    id: "external-agent",
    transport: "in_process",
    async execute(request) {
      requests.push(structuredClone(request))
      if (requests.length === 1) return { ok: true, output: { assistantMessage: "" }, interruption: questionInterruption() }
      if (requests.length === 2) return { ok: true, output: { assistantMessage: "" }, interruption: secondQuestionInterruption() }
      return { ok: true, output: { assistantMessage: "React with SQLite." } }
    },
  }
  let id = 0
  const deps = { store, now: () => "2026-10-09T12:00:00.000Z", runtimeIdentity: RUNTIME_IDENTITY }
  const owner = createCodevalancheAgentRunOwner({ ...deps, providers: { "external-agent": provider }, newId: (prefix) => `${prefix}_${++id}` })
  owner.startRun({
    runId: "run_two_questions",
    actor: { id: "user", kind: "local_user" },
    workspace: { id: "workspace_two", rootRef: "local:C:/workspace", conversationId: "conversation_two" },
    engine: { selectedModelId: "claude:claude-sonnet-4-5", source: "manual" },
    permissionMode: "ask",
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({ capabilityId: "fs.read_file", providerId: "external-agent", toolCallId: "tool_two", toolInput: { relativePath: "a.ts" } })
  assert.equal((await owner.runNextActions()).pendingUserQuestion?.requestId, "ask_1")
  owner.answerUserQuestion({ requestId: "ask_1", answers: { question_1: { selectedOptionIds: ["option_1"] } } })

  const second = await owner.runNextActions()
  assert.equal(second.status, "waiting_user_input", "the second question waits for the person, it does not fail the run")
  assert.equal(owner.events().some((event) => event.kind === "tool.failed"), false)
  assert.equal(second.pendingUserQuestion?.requestId, "ask_2")
  assert.equal(second.pendingUserQuestion?.status, "waiting")
  assert.deepEqual(second.pendingUserQuestion?.questions, secondQuestionInterruption().request.questions)
  assert.equal(second.toolCalls[0]?.status, "running")

  // The log stays valid across a restart: the waiting second question is still there.
  const restarted = createCodevalancheAgentRunOwner({ ...deps, providers: {}, newId: (prefix) => `${prefix}_restart` })
  restarted.resumeRun("run_two_questions")
  assert.equal(restarted.reconcileInterruptedExternalAgentRun({ workerActive: false }).pendingUserQuestion?.requestId, "ask_2")

  owner.answerUserQuestion({ requestId: "ask_2", answers: { question_1: { selectedOptionIds: ["option_1"] } } })
  const done = await owner.runNextActions()
  assert.equal(requests.length, 3)
  assert.equal(requests[2]?.userQuestionResume?.requestId, "ask_2")
  assert.deepEqual(requests[2]?.userQuestionResume?.answers, { question_1: { selectedOptionIds: ["option_1"] } })
  assert.equal(done.pendingUserQuestion?.status, "resumed")
  assert.equal(done.toolCalls[0]?.status, "resolved")
})

test("a second, different AskUserQuestion in the same Claude turn joins the question card instead of failing the run", () => {
  const collector = createClaudeCliStreamCollector({
    started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {},
  })
  const ask = (messageId: string, toolUseId: string, question: string, labels: string[]) => collector.ingestStdout(`${JSON.stringify({
    type: "assistant",
    message: {
      id: messageId,
      model: "claude-sonnet-4-5",
      content: [{ type: "tool_use", id: toolUseId, name: "AskUserQuestion", input: { questions: [{
        question, multiSelect: false, options: labels.map((label) => ({ label })),
      }] } }],
    },
  })}\n`)
  ask("message_1", "ask_native_1", "Which framework should I use?", ["React", "Vue"])
  ask("message_2", "ask_native_2", "Which database should I use?", ["SQLite", "Postgres"])
  // The same question asked again is one question on the card, its latest form.
  ask("message_3", "ask_native_3", "Which framework should I use?", ["React", "Svelte"])
  collector.finalize({ emitDone: false })

  assert.equal(collector.getFailure(), null)
  assert.deepEqual(collector.getUserQuestion(), {
    requestId: "ask_native_3",
    questions: [
      { id: "question_1", prompt: "Which database should I use?", multiSelect: false, allowOther: true,
        options: [{ id: "option_1", label: "SQLite" }, { id: "option_2", label: "Postgres" }] },
      { id: "question_2", prompt: "Which framework should I use?", multiSelect: false, allowOther: true,
        options: [{ id: "option_1", label: "React" }, { id: "option_2", label: "Svelte" }] },
    ],
  })
})
