import assert from "node:assert/strict"
import test from "node:test"
import {
  observeCodevalancheAgentRunningWorkStream as live,
  runCodevalancheAgentNextActionsStreamed as execute,
} from "../../lib/agent/codevalancheAgentProtocolStreamClient.ts"
import { agentMessageSse } from "../../lib/generated/contracts/agent-message/index.ts"

const names = agentMessageSse["runs.execute.stream"]
const frame = (name: string, value: unknown) => "event: " + name + "\ndata: " + JSON.stringify(value) + "\n\n"
const stream = (...frames: string[]) => async () => new Response(frames.join(""), {
  headers: { "content-type": "text/event-stream" },
})

test("a named live frame with a damaged body cannot be hidden behind a comment or a later image", async () => {
  const snapshot = { kind: "snapshot", epoch: "boot", seq: 4, rows: [], serverNowMs: 200 }
  for (const bad of [": keep-alive\r\nevent: snapshot\r\ndata: {\r\n\r\n", frame("snapshot", { ...snapshot, ok: "false" })]) {
    const seen: unknown[] = []
    const result = await live({
      signal: new AbortController().signal, fetchImpl: stream(bad, frame("snapshot", snapshot)),
      onFrame(item) { seen.push(item); return "accepted" },
    })
    assert.deepEqual(result, { kind: "lagged" })
    assert.deepEqual(seen, [])
  }
})

test("execution checks inline events and standalone events alike and accepts missing legacy metadata", async () => {
  const legacy = { runId: "r", seq: 1, kind: "run.started" }
  const done = { requestId: "req", runId: "r", ok: true, events: [legacy], state: { text: "\ud800" } }
  const beat = { runId: "r", headSeq: 1, ts: "2026-01-02T00:00:00Z", startedAt: null, elapsedMs: null }
  const action = { runId: "r", activityId: "a" }
  const diagnostics: string[] = []
  const seen: unknown[] = []
  const broken = [{ v: 2 }, { v: null }, { payloadV: -1 }, { ts: 4 }]
  const result = await execute("r", {
    fetchImpl: stream(
      ...broken.flatMap(fields => [
        frame(names.agent_event, { ...legacy, ...fields }),
        frame(names.final_response, { ...done, events: [{ ...legacy, ...fields }] }),
      ]),
      frame(names.agent_event, legacy),
      frame(names.projects_action, { ...action, runId: "foreign" }),
      frame(names.projects_action, action),
      frame(names.heartbeat, { ...beat, headSeq: -1 }),
      frame(names.heartbeat, beat),
      frame(names.final_response, done),
    ),
    onEvent(item) { seen.push(item) },
    onProjectsAction(item) { seen.push(item) },
    onHeartbeat(item) { seen.push(item) },
    onDiagnostic(item) { diagnostics.push(item.code) },
  })
  assert.deepEqual(result, done)
  assert.deepEqual(seen, [legacy, action, beat])
  assert.deepEqual(diagnostics, Array(2 * broken.length + 2).fill("malformed_sse_event"))
})
