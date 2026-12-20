// P09 (execuția 36): un Stop a cărui confirmare întârzie, în timp ce un al doilea client se reconectează.
// Ambii clienți trebuie să afișeze verdictul durabil al motorului pentru aceeași rulare.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { codevalancheHeldAsks } from "../../lib/client-runtime/codevalancheHeldAsks.ts"
import { codevalancheRouteFetch } from "../../lib/client-runtime/codevalancheRouteRequest.ts"
import { cancelCodevalancheDesktopAgentRun } from "../../app/studio/_components/containers/agentChatDesktopRunCancel.ts"
import type { CodevalancheAgentEvent, CodevalancheAgentRunStartedPayload } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentProtocolFetch } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { replayCodevalancheAgentRun } from "../../lib/agent/codevalancheAgentRunReplay.ts"
import { readCodevalancheAgentStudioLifecycleStatus } from "../../lib/agent/codevalancheAgentRunStatusTable.ts"
import { cancelCodevalancheAgentStudioRun, restoreCodevalancheAgentStudioRun } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import { holdCodevalancheAgentStudioEngineVerdict } from "../../lib/agent/codevalancheAgentStudioEngineVerdict.ts"
import type { CodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjectionTypes.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import { studioRunsPath } from "../_helpers/codevalancheStudioSendFixture.mts"

const runId = "run_stop_two_clients"
const workspace = { id: "fixture-workspace", rootRef: "local:C:/synthetic/workspace", conversationId: "fixture-conversation" }
const binding: NonNullable<CodevalancheAgentRunStartedPayload["nativeRunBinding"]> = {
  generation: "d3dd392b-c78d-4c01-b5ff-d72908b87209", operationId: "fixture-operation",
  journalLogId: "fixture-log", runId, tenantId: "fixture-tenant", userId: "fixture-user",
  workspaceId: workspace.id, conversationId: workspace.conversationId,
  origin: "studio", admissionRequestId: "fixture-send", requestSha256: "a".repeat(64),
}
const tool = { toolCallId: "tool_edit", capabilityId: "external_agent.run", providerId: "external-agent" }
const event = (seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent => ({
  v: 1, runId, seq, ts: `2026-12-05T09:00:0${seq}.000Z`, kind, payloadV: 1, payload,
})
/** The engine's durable journal: the Stop is acknowledged at seq 4 and lands at seq 6. */
const journal: CodevalancheAgentEvent[] = [
  event(1, "run.started", { actor: { id: binding.userId, kind: "local_user" }, workspace, permissionSnapshot: [], nativeRunBinding: binding, runtimeContractVersion: 1 }),
  event(2, "tool.requested", { ...tool, cancelPolicy: "boundary_only", input: { prompt: "Update the sample." } }),
  event(3, "tool.started", tool),
  event(4, "run.cancel.requested", { reason: "user" }),
  event(5, "tool.failed", { ...tool, error: { code: "run_cancelled", message: "Stopped." } }),
  event(6, "run.cancelled", { reason: "safe_boundary_reached" }),
]
const ackState = replayCodevalancheAgentRun(journal.slice(0, 4))

function timeout(): Error {
  return Object.assign(new Error("native_request_timeout"), { code: "native_request_timeout" })
}

/** One engine, read by two clients. The Stop's own events read never answers in time. */
function engine(): CodevalancheAgentProtocolFetch {
  return async (path, init) => {
    if (init?.method === "POST" && path === agentMessageRoutes["runs.cancel"].path(runId)) {
      const request = JSON.parse(String(init.body)) as { id?: string }
      // Delayed confirmation: the receipt carries the state at the ack, not the terminal one.
      return Response.json({ requestId: request.id ?? "fixture-cancel", ok: true, runId, state: ackState })
    }
    const url = new URL(path, "http://fixture")
    assert.equal(url.pathname, `${studioRunsPath}/${runId}/events`)
    if (init?.headers && (init.headers as Record<string, string>)["x-fixture-slow"]) throw timeout()
    return Response.json({ requestId: "fixture-read", ok: true, runId, state: replayCodevalancheAgentRun(journal), events: journal, nativeTerminalOutcome: "stopped" })
  }
}

/** The Studio's projection record, written through the production writer rule. */
function client() {
  let held: CodevalancheAgentStudioProjection | null = null
  return {
    write(next: CodevalancheAgentStudioProjection | null) { held = holdCodevalancheAgentStudioEngineVerdict(held, next) },
    read: () => held,
    shown: () => readCodevalancheAgentStudioLifecycleStatus(held),
  }
}

test("a late Stop receipt cannot pull a client off the engine's terminal verdict while a second client reconnects", async t => {
  const fetchEngine = engine()
  const a = client()
  const b = client()

  // Client A presses Stop on the running run it shows.
  a.write({ ...(await restoreCodevalancheAgentStudioRun({ runId, fetchImpl: fetchEngine })).projection, status: "running", nativeRunStatus: "running", nativeSnapshotSeq: 3 })
  const target = a.read()!
  let releaseReceipt!: () => void
  const receiptHeld = new Promise<void>(resolve => { releaseReceipt = resolve })
  const posts: string[] = []
  let stack = ""
  // Hold the response only after the POST has reached the engine. A and B
  // can now observe cancellation while the original receipt is in flight.
  t.mock.method(globalThis, "fetch", async (path: string, init: Parameters<CodevalancheAgentProtocolFetch>[1]) => {
    stack = new Error().stack!
    const reply = fetchEngine(path, init)
    posts.push(path)
    await receiptHeld
    return reply
  })
  const slowEventsAfterAck: CodevalancheAgentProtocolFetch = (path, init) => init?.method === "POST"
    ? codevalancheRouteFetch(path, init)
    : fetchEngine(path, { ...init, headers: { ...init?.headers, "x-fixture-slow": "1" } })
  const lateReadings: unknown[] = []
  const stop = cancelCodevalancheDesktopAgentRun({
    projection: target,
    conversationKey: "fixture-conversation",
    isAuthorityCurrent: () => true,
    readRunningElapsedMs: () => 10,
    cancelRun: projection => cancelCodevalancheAgentStudioRun({ projection, reason: "user", fetchImpl: slowEventsAfterAck }),
    setDesktopAgentProjection: projection => {
      lateReadings.push(readCodevalancheAgentStudioLifecycleStatus(projection))
      a.write(projection)
    },
    refreshRunHistory: () => {},
    setError: () => {},
    dispatchChatActionForConversation: () => {},
  })

  assert.deepEqual(posts, [agentMessageRoutes["runs.cancel"].path(runId)], "the Stop was sent before either client reconnected")
  assert.ok(codevalancheHeldAsks.whenClear(), "keep priority through the delayed response")
  // While the receipt is delayed, A's follow reads the engine's terminal verdict...
  a.write((await restoreCodevalancheAgentStudioRun({ runId, fetchImpl: fetchEngine })).projection)
  assert.equal(a.shown(), "cancelled")
  // ...and a second window reconnects and reads the same run.
  b.write((await restoreCodevalancheAgentStudioRun({ runId, fetchImpl: fetchEngine })).projection)
  assert.equal(b.shown(), "cancelled")

  // Now the delayed receipt arrives (state at the ack) and its events read times out.
  assert.deepEqual(lateReadings, [])
  releaseReceipt()
  await stop
  assert.deepEqual(lateReadings, ["cancel_requested"], "the old acknowledgement really reached A")
  assert.equal(codevalancheHeldAsks.whenClear(), null)
  assert.equal(posts.length, 1)

  const verdict = replayCodevalancheAgentRun(journal).status
  assert.equal(verdict, "cancelled")
  assert.equal(b.shown(), verdict, "the reconnected client shows the engine's verdict")
  assert.equal(a.shown(), verdict, "the client that pressed Stop shows the engine's verdict, not its stale receipt")
  assert.match(stack, /at requestCodevalancheAgentRunCancel\b[^\n]*\n\s*at cancelCodevalancheAgentStudioRun\b/u,
    "Studio hands the checked id directly to the cancel request")
})

test("Studio refuses an invalid Stop target before touching the transport", async () => {
  let posts = 0
  const projection = (await restoreCodevalancheAgentStudioRun({ runId, fetchImpl: engine() })).projection
  await assert.rejects(cancelCodevalancheAgentStudioRun({
    projection: { ...projection, runId: "../other" },
    fetchImpl: async () => { posts += 1; throw new Error("unexpected request") },
  }), { code: "run_id_invalid" })
  assert.equal(posts, 0)
})

test("the hold keeps the engine's terminal verdict and lets newer engine readings through", () => {
  const base = { runId, status: "running", nativeRunStatus: "running", nativeSnapshotSeq: 3 } as unknown as CodevalancheAgentStudioProjection
  const cancelled = { ...base, status: "cancelled", nativeRunStatus: "cancelled", nativeSnapshotSeq: 6 } as CodevalancheAgentStudioProjection
  const lateAck = { runId, status: "cancel_requested" } as unknown as CodevalancheAgentStudioProjection
  const older = { ...base, nativeSnapshotSeq: 2 } as CodevalancheAgentStudioProjection
  const otherRun = { ...base, runId: "next_run" } as CodevalancheAgentStudioProjection
  assert.equal(holdCodevalancheAgentStudioEngineVerdict(cancelled, lateAck), cancelled)
  assert.equal(holdCodevalancheAgentStudioEngineVerdict(cancelled, base), cancelled)
  assert.equal(holdCodevalancheAgentStudioEngineVerdict(base, older), base, "an older engine reading never replaces a newer one")
  assert.equal(holdCodevalancheAgentStudioEngineVerdict(base, cancelled), cancelled)
  assert.equal(holdCodevalancheAgentStudioEngineVerdict(cancelled, otherRun), otherRun, "the next run starts fresh")
  assert.equal(holdCodevalancheAgentStudioEngineVerdict(cancelled, null), null, "clearing is allowed")
  // A client-derived terminal presentation (no engine status) yields to an engine reading.
  const clientFinished = { runId, status: "external_diff_decided" } as unknown as CodevalancheAgentStudioProjection
  assert.equal(holdCodevalancheAgentStudioEngineVerdict(clientFinished, base), base)
})

test("the Studio's desktop projection writer goes through the engine-verdict hold", () => {
  const source = readFileSync(new URL("../../app/studio/_components/containers/useCodevalancheDesktopAgentRunActions.ts", import.meta.url), "utf8")
  assert.ok(/const projection = holdCodevalancheAgentStudioEngineVerdict\(readProjection\(key\), incoming\)\s+writeProjection\(key, projection\)/u.test(source),
    "setDesktopAgentProjectionForConversation must write holdCodevalancheAgentStudioEngineVerdict(readProjection(key), incoming)")
})
