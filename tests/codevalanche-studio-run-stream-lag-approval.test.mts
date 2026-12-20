/**
 * Lot G — G1 (TR-01 🔴): AN APPROVAL CARD IS NEVER LOST TO A STREAM LAG.
 *
 * `_build/audit-cod-20260926/TRACE/FINDINGS.txt` TR-01. The only way a window
 * learned about an approval in a run IT drives was the live `approval.requested`
 * event (one full read, then the card). But:
 *  - once the server's bounded projection lags it sends `lagged` and then NO
 *    later event for the rest of the stream (only heartbeats), and
 *  - a frame over 1 MiB opens a gap on the client, which HELD every later event,
 * and both waited for `final_response` to replay the durable log. A native
 * approval has no timeout and the run cannot end while it waits: the agent waited
 * for a permission the person was never shown, until Stop. And a driven run had
 * no projection (so no 5-s poll) until that approval event or its end.
 *
 * THE RULE NOW. On `lagged` or an oversized frame the window reads the run's own
 * log from its cursor at once and applies it; after a lag each heartbeat that
 * reports a durable head beyond the cursor reads again. And a driven run
 * publishes its projection as soon as its id is known, so the window's 5-s poll
 * covers it as it covers a watched run.
 *
 * The durable log here is a real run's, written by the run owner (in memory):
 * the harness streams a large output and then asks for approval.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { studioRunsPath, studioSendFrame, studioSendReceipt, studioSendResponse } from "./_helpers/codevalancheStudioSendFixture.mts"
import { replayCodevalancheAgentRun } from "../lib/agent/codevalancheAgentRunReplay.ts"
import { followAgentChatDesktopRunToTerminal } from "../app/studio/_components/containers/agentChatDesktopRunFollow.ts"

import type { CodevalancheAgentEvent, CodevalancheAgentProviderResult } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  createCodevalancheAgentRunOwner,
  createInMemoryCodevalancheAgentEventStore,
} from "../lib/agent/codevalancheAgentRunOwner.ts"
import {
  CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT,
  runCodevalancheAgentNextActionsStreamed,
} from "../lib/agent/codevalancheAgentProtocolStreamClient.ts"
import { CODEVALANCHE_AGENT_RUN_STREAM_HEARTBEAT_SSE_EVENT } from "../lib/agent/codevalancheAgentRunStreamHeartbeat.ts"
import { startCodevalancheAgentStudioExternalRun } from "../lib/agent/codevalancheAgentStudioClient.ts"
import type { CodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { registerRepositoryImportResolution } from "./_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const RUN_ID = "run_1"
const LOG_ID = "codevalanche_agent_event_log_v1"
const HUGE = "x".repeat(CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT + 4096)

/** A real run: the harness prints a large output, then asks to run a command, and waits. */
async function runWaitingForApproval() {
  const store = createInMemoryCodevalancheAgentEventStore()
  let tick = 0
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: {
      "external-agent": {
        id: "external-agent",
        transport: "in_process",
        execute: () => new Promise<CodevalancheAgentProviderResult>(() => {}),
        executeStreaming(_request, emit) {
          emit.stdout(HUGE)
          emit.approvalRequested({
            approvalId: "approval_command", scope: "terminal.exec", reason: "Run npm test.",
            nativeRequest: { harnessId: "codex", method: "item/commandExecution/requestApproval" },
          })
          return new Promise<CodevalancheAgentProviderResult>(() => {})
        },
      },
    },
    now: () => `2026-09-26T01:00:${String(tick++).padStart(2, "0")}.000Z`,
    newId: (prefix) => (prefix === "run" ? RUN_ID : `${prefix}_1`),
    runtimeIdentity: { ownerId: "codevalanche-agent-run-owner", runtimeInstanceId: "11111111-1111-4111-8111-111111111111" },
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo", conversationId: "cwc_lag" },
    engine: { selectedModelId: "codex:gpt-5", source: "manual" },
    permissionMode: "ask",
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "external_agent.run", providerId: "external-agent", toolCallId: `external_${RUN_ID}`,
    toolInput: { workspaceRoot: "C:/repo", prompt: "Run the tests.", selectedModelId: "codex:gpt-5" },
  })
  void owner.runNextActions()
  await new Promise((resolve) => setImmediate(resolve))
  const events = store.list(RUN_ID)
  const state = owner.replay()
  assert.equal(state.status, "waiting_approval", "the run waits for the person")
  const approval = events.find((event) => event.kind === "approval.requested")!
  const large = events.find((event) => event.kind === "tool.stdout" && JSON.stringify(event).length > CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT)!
  assert.ok(approval && large, "the fixture has a large output and an approval request")
  return { events, state, approval, large }
}

function sse(event: string, data: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/** A run stream the test writes to, frame by frame, and ends when it chooses. */
function heldStream() {
  const encoder = new TextEncoder()
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c } })
  return {
    body,
    send: (frame: string) => controller.enqueue(encoder.encode(frame)),
    end: () => { try { controller.close() } catch { /* already closed */ } },
  }
}

/** The server's durable log: `/events` (whole run) and `/events?afterSeq=N` (after the cursor). */
function durableEventsAnswer(url: string, fixture: { events: readonly CodevalancheAgentEvent[]; state: unknown }) {
  const afterSeq = Number(new URL(url, "http://localhost").searchParams.get("afterSeq") ?? "0")
  return {
    ok: true,
    status: 200,
    json: async () => ({
      requestId: "events", ok: true, runId: RUN_ID, state: fixture.state,
      events: fixture.events.filter((event) => event.seq > afterSeq),
    }),
  }
}

async function waitFor(check: () => boolean, ms = 2_000): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return check()
}

function laggedFrame(fromSeq: number) {
  return sse("lagged", { runId: RUN_ID, logId: LOG_ID, fromSeq, toSeq: fromSeq, count: 1, recovery: "durable_replay_required" })
}

function heartbeat(headSeq: number) {
  return sse(CODEVALANCHE_AGENT_RUN_STREAM_HEARTBEAT_SSE_EVENT, { runId: RUN_ID, ts: "2026-09-26T01:00:30.000Z", startedAt: "2026-09-26T01:00:00.000Z", elapsedMs: 30_000, headSeq })
}

test("after the server lags, the approval asked for later reaches the window from the run's log, before the run ends", async () => {
  const fixture = await runWaitingForApproval()
  const before = fixture.events.filter((event) => event.seq < fixture.large.seq)
  const stream = heldStream()
  const delivered: number[] = []
  const running = runCodevalancheAgentNextActionsStreamed(RUN_ID, {
    fetchImpl: async (input) => {
      if (input.endsWith("/run/stream")) return { ok: true, status: 200, body: stream.body }
      if (input.includes("/events")) return durableEventsAnswer(input, fixture)
      throw new Error(`unexpected request: ${input}`)
    },
    onEvent: (event) => delivered.push(event.seq),
  })
  for (const event of before) stream.send(sse("agent_event", event))
  // The server's projection lagged on the large output: it says so, and sends
  // no later event -- only a heartbeat carrying the durable head.
  stream.send(laggedFrame(fixture.large.seq))
  stream.send(heartbeat(fixture.approval.seq))

  const shown = await waitFor(() => delivered.includes(fixture.approval.seq))
  stream.send(sse("final_response", { requestId: "run", ok: true, runId: RUN_ID, state: fixture.state }))
  stream.end()
  await running
  assert.equal(shown, true, "the approval request is applied while the run still waits for it, not only when it ends")
  assert.deepEqual(delivered, fixture.events.map((event) => event.seq), "every event once, in order")
})

test("an oversized frame is caught up at once, and the approval that follows it live is applied before the run ends", async () => {
  const fixture = await runWaitingForApproval()
  const stream = heldStream()
  const delivered: number[] = []
  const running = runCodevalancheAgentNextActionsStreamed(RUN_ID, {
    fetchImpl: async (input) => {
      if (input.endsWith("/run/stream")) return { ok: true, status: 200, body: stream.body }
      if (input.includes("/events")) return durableEventsAnswer(input, fixture)
      throw new Error(`unexpected request: ${input}`)
    },
    onEvent: (event) => delivered.push(event.seq),
  })
  // Every event live, the large one too: over 1 MiB, this window cannot hold it.
  for (const event of fixture.events) stream.send(sse("agent_event", event))

  const shown = await waitFor(() => delivered.includes(fixture.approval.seq))
  stream.send(sse("final_response", { requestId: "run", ok: true, runId: RUN_ID, state: fixture.state }))
  stream.end()
  const result = await running
  assert.equal(shown, true, "the event after the large one is not held until the run ends")
  assert.deepEqual(delivered, fixture.events.map((event) => event.seq), "every event once, in order")
  assert.equal(result.ok, true)
})

/** The window's side: start a run through the Studio client, with the server answered from the fixture. */
function studioNetwork(fixture: Awaited<ReturnType<typeof runWaitingForApproval>>, stream: ReturnType<typeof heldStream>) {
  const calls: string[] = []
  const receiptState = replayCodevalancheAgentRun(fixture.events.filter((event) => event.seq < fixture.large.seq))
  const fetchImpl = async (input: string, init?: Parameters<typeof studioSendReceipt>[0]) => {
    calls.push(`${init?.method ?? "GET"} ${input}`)
    if (input === studioRunsPath && init?.method === "POST") {
      stream.send(studioSendFrame("send_receipt", studioSendReceipt(init, RUN_ID, receiptState)))
      return studioSendResponse(stream.body)
    }
    if (input.includes("/events")) return durableEventsAnswer(input, fixture)
    throw new Error(`unexpected request: ${input}`)
  }
  return { calls, fetchImpl }
}

test("a run the window drives publishes its projection as soon as its id is known", async () => {
  const fixture = await runWaitingForApproval()
  const stream = heldStream()
  const net = studioNetwork(fixture, stream)
  const projections: CodevalancheAgentStudioProjection[] = []
  const running = startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/repo", prompt: "Run the tests.", conversationId: "cwc_lag", selectedModelId: "codex:gpt-5",
    fetchImpl: net.fetchImpl,
    onEvent: () => undefined,
    onProjection: (projection) => projections.push(projection),
  })
  const published = await waitFor(() => projections.some((projection) => projection.runId === RUN_ID))
  stream.end()
  assert.equal((await running).runId, RUN_ID)
  assert.equal(published, true, "the run has a projection (and so the window's 5-s poll) from its first run id")
})

test("through the Studio client: after a lag, the approval card's projection reaches the window before the run ends", async () => {
  const fixture = await runWaitingForApproval()
  const before = fixture.events.filter((event) => event.seq < fixture.large.seq)
  const stream = heldStream()
  const net = studioNetwork(fixture, stream)
  const cards: string[] = []
  const running = startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/repo", prompt: "Run the tests.", conversationId: "cwc_lag", selectedModelId: "codex:gpt-5",
    fetchImpl: net.fetchImpl,
    onEvent: () => undefined,
    onProjection: (projection) => { if (projection.pendingApproval) cards.push(projection.pendingApproval.approvalId) },
  })
  assert.equal(await waitFor(() => net.calls.includes(`POST ${studioRunsPath}`)), true)
  for (const event of before) stream.send(sse("agent_event", event))
  stream.send(laggedFrame(fixture.large.seq))

  const result = await running
  stream.end()
  assert.equal(result.runId, RUN_ID)
  assert.equal(result.error, "stream_run_incomplete_projection")
  const restore = result.restoreSend
  assert.ok(restore, "the admitted run can be followed from the durable log")
  const delays: number[] = []
  const replayed: number[] = []
  const outcome = await followAgentChatDesktopRunToTerminal({
    runId: RUN_ID,
    nativeTextSend: true,
    restore: () => restore((events) => replayed.push(...events.map((event) => event.seq))),
    isCurrent: () => cards.length === 0,
    onProjection: (projection) => { if (projection.pendingApproval) cards.push(projection.pendingApproval.approvalId) },
    onTerminal: () => assert.fail("the server never ended the run"),
    sleep: async (delay) => { delays.push(delay) },
    maxAttempts: 1,
  })
  assert.equal(outcome, "exhausted", "the first follow reports a running turn")
  assert.deepEqual(delays, [5_000])
  assert.deepEqual(replayed, fixture.events.filter((event) => event.seq >= fixture.large.seq).map((event) => event.seq))
  assert.deepEqual(cards, ["approval_command"], "the permission card is shown while the agent waits for it")
})
