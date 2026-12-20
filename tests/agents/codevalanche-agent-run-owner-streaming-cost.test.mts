import assert from "node:assert/strict"
import test from "node:test"

import {
  replayCodevalancheAgentRun,
  type CodevalancheAgentEvent,
} from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  createCodevalancheAgentRunOwner,
  createInMemoryCodevalancheAgentEventStore,
  type CodevalancheAgentEventStore,
  type CodevalancheAgentRunOwnerStreamEmitter,
} from "../../lib/agent/codevalancheAgentRunOwner.ts"
import { readCodevalancheAgentRunBudgetExhausted } from "../../lib/agent/codevalancheAgentRunBudget.ts"

/**
 * Lane MB, 24 Sep 2026. In the owner's "Sample Travel - West" project the
 * answer and the whole interface fell behind the agent. The cause was here:
 * every streamed chunk (`tool.stdout`) was stamped with a budget verdict taken
 * from a replay of the ENTIRE run, so the cost of one chunk grew with the run
 * and the cost of a run with its square. On the real 2,669-event run the replay
 * was 43 ms per chunk at the end; the Codex answer streamed three journal events
 * per delta, and every other route waited 12-22 s behind the appends.
 *
 * These tests pin the property, not a timing: the work a streamed chunk does
 * must not grow with the history already written, and the verdict it stamps
 * must stay exactly the replay's.
 */

const RUNTIME = {
  ownerId: "codevalanche-agent-run-owner",
  runtimeInstanceId: "11111111-1111-4111-8111-111111111111",
} as const

test("a streamed chunk never re-reads the run's earlier evidence", async () => {
  const history = 200
  const probe = createPayloadReadCountingStore()
  let readsDuringLastChunk = -1
  const owner = createCodevalancheAgentRunOwner({
    store: probe.store,
    now: () => "2026-09-24T12:52:40.000Z",
    newId: deterministicId(),
    runtimeIdentity: RUNTIME,
    providers: {
      stream: {
        id: "stream",
        transport: "in_process",
        async execute() {
          return { ok: true, output: { content: "unused" } }
        },
        async executeStreaming(_request, emit: CodevalancheAgentRunOwnerStreamEmitter) {
          emit.started()
          for (let index = 0; index < history; index += 1) {
            emit.stdout(`{"eventType":"item/agentMessage/delta","delta":"${index}"}\n`)
            emit.evidence({ kind: "stream_json", content: `{"eventType":"item/agentMessage/delta","delta":"${index}"}` })
          }
          const before = probe.evidencePayloadReads()
          emit.stdout("last chunk\n")
          readsDuringLastChunk = probe.evidencePayloadReads() - before
          return { ok: true, output: { content: "done" } }
        },
      },
    },
  })
  owner.startRun(runInput())
  owner.requestTool({
    capabilityId: "fs.read_file",
    providerId: "stream",
    toolCallId: "tool_stream_1",
    toolInput: { relativePath: "README.md", timeoutMs: 60_000 },
    cancelPolicy: "boundary_only",
  })
  await owner.runNextActions()

  const events = owner.events()
  assert.equal(events.filter((event) => event.kind === "evidence.added").length, history)
  assert.ok(readsDuringLastChunk >= 0, "the provider reached its last chunk")
  // A replay reads every one of the `history` evidence payloads; the budget
  // verdict needs none of them.
  assert.ok(
    readsDuringLastChunk <= 2,
    `one streamed chunk read ${readsDuringLastChunk} earlier evidence payloads (history ${history})`,
  )
})

test("the budget verdict a chunk stamps is still the replay's, exhausted or not", async () => {
  for (const blocked of [false, true]) {
    const store = createInMemoryCodevalancheAgentEventStore()
    const owner = createCodevalancheAgentRunOwner({
      store,
      now: () => "2026-09-24T12:52:40.000Z",
      newId: deterministicId(),
      runtimeIdentity: RUNTIME,
      providers: {
        stream: {
          id: "stream",
          transport: "in_process",
          async execute() {
            return { ok: true, output: { content: "unused" } }
          },
          async executeStreaming(_request, emit: CodevalancheAgentRunOwnerStreamEmitter) {
            emit.started()
            emit.stdout("first\n")
            emit.evidence({ kind: "stream_json", content: "{}" })
            emit.stdout("second\n")
            return { ok: true, output: { content: "done" } }
          },
        },
      },
    })
    owner.startRun(runInput())
    owner.recordBudgetUpdated({
      budgetId: "run-cost",
      metric: "cost_usd",
      current: blocked ? 5 : 1,
      limit: 5,
      severity: blocked ? "blocked" : "info",
    })
    owner.requestTool({
      capabilityId: "fs.read_file",
      providerId: "stream",
      toolCallId: "tool_stream_1",
      toolInput: { relativePath: "README.md", timeoutMs: 60_000 },
      cancelPolicy: "boundary_only",
    })
    await owner.runNextActions()

    const events = owner.events()
    const chunks = events.filter((event) => event.kind === "tool.stdout")
    assert.equal(chunks.length, 2)
    for (const chunk of chunks) {
      const prefix = events.filter((event) => event.seq < chunk.seq)
      const stamped = (chunk.payload as { operation?: { payload?: { budget?: { exhausted?: boolean } } } })
        .operation?.payload?.budget?.exhausted
      assert.equal(stamped, replayCodevalancheAgentRun(prefix).budget.exhausted)
      assert.equal(stamped, blocked)
    }
  }
})

test("the budget fold agrees with the replay on every prefix, degraded events included", () => {
  const store = createInMemoryCodevalancheAgentEventStore()
  const owner = createCodevalancheAgentRunOwner({
    store,
    now: () => "2026-09-24T12:52:40.000Z",
    newId: deterministicId(),
    runtimeIdentity: RUNTIME,
    providers: {},
  })
  owner.startRun(runInput())
  owner.recordBudgetUpdated({ budgetId: "tokens", metric: "tokens", current: 10, limit: 100, severity: "info" })
  owner.recordBudgetUpdated({ budgetId: "cost", metric: "cost_usd", current: 5, limit: 5, severity: "warning" })
  owner.recordBudgetUpdated({ budgetId: "cost", metric: "cost_usd", current: 1, limit: 5, severity: "info" })
  owner.recordBudgetUpdated({ budgetId: "tools", metric: "tool_calls", current: 3, limit: null, severity: "blocked" })
  owner.recordBudgetUpdated({ budgetId: "tools", metric: "tool_calls", current: 3, limit: null, severity: "info" })
  const events: CodevalancheAgentEvent[] = [...owner.events()]
  const last = events.at(-1)!
  // A newer build's budget event this build cannot read: the replay records it
  // as degraded and does not fold it, so neither may the fold.
  events.push({
    ...last,
    seq: last.seq + 1,
    payloadV: 2,
    payload: { budgetId: "future", metric: "tokens", current: 9, limit: 1, severity: "blocked" },
  })
  for (let length = 0; length <= events.length; length += 1) {
    const prefix = events.slice(0, length)
    assert.equal(
      readCodevalancheAgentRunBudgetExhausted(prefix),
      replayCodevalancheAgentRun(prefix).budget.exhausted,
      `prefix of ${length} events`,
    )
  }
})

function createPayloadReadCountingStore(): {
  store: CodevalancheAgentEventStore
  evidencePayloadReads: () => number
} {
  const events: CodevalancheAgentEvent[] = []
  let reads = 0
  const instrument = (event: CodevalancheAgentEvent): CodevalancheAgentEvent => {
    if (event.kind !== "evidence.added") return Object.freeze({ ...event })
    const { payload, ...rest } = event
    const copy = { ...rest } as CodevalancheAgentEvent
    Object.defineProperty(copy, "payload", {
      enumerable: true,
      get() {
        reads += 1
        return payload
      },
    })
    return Object.freeze(copy)
  }
  return {
    store: {
      append(event) {
        events.push(instrument(event))
      },
      list(runId) {
        return events.filter((event) => !runId || event.runId === runId).map((event) => ({ ...event }))
      },
      listImmutable(runId) {
        return events.filter((event) => !runId || event.runId === runId)
      },
    },
    evidencePayloadReads: () => reads,
  }
}

function runInput() {
  return {
    actor: { id: "local-user", kind: "local_user" as const },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "fs.read" as const, grant: "auto" as const, boundary: "run" as const }],
  }
}

function deterministicId() {
  const counts = new Map<string, number>()
  return (prefix: string) => {
    const next = (counts.get(prefix) || 0) + 1
    counts.set(prefix, next)
    return `${prefix}_${next}`
  }
}
