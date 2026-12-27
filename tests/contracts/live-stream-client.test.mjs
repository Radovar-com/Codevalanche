import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { observeCodevalancheAgentRunningWorkStream as observe } from "../../lib/agent/codevalancheAgentProtocolStreamClient.ts"
import { planMutations, mutateDeclaration } from "../../scripts/contracts/agent-action-mutation-plan.mjs"
import { liveStreamOperation, renderLiveStream } from "../../scripts/contracts/render-live-stream.mjs"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const path = "/api/codevalanche-desktop/agent/live/stream"
const image = { kind: "snapshot", epoch: "boot", seq: 4, rows: [], serverNowMs: 200 }
const delta = { kind: "delta", epoch: "boot", seq: 5, changed: [], deleted: [] }
const frame = data => "event: " + data.kind + "\ndata: " + JSON.stringify(data) + "\n\n"

async function collect(options = {}) {
  const calls = []
  const published = []
  const controller = new AbortController()
  let cancelled = 0
  if (options.aborted) controller.abort()
  const result = await observe({
    after: options.after, signal: controller.signal,
    async fetchImpl(url, request) {
      calls.push([url, request.method])
      const body = new ReadableStream({
        start(writer) {
          const frames = options.frames ?? [image, delta]
          writer.enqueue(new TextEncoder().encode(frames.map(frame).join("")))
          if (!options.hold) writer.close()
        },
        cancel() { cancelled++ },
      })
      return { status: 200, ok: true, body, ...options.response }
    },
    onFrame(data) {
      published.push(data)
      if (options.abortOnFrame) controller.abort()
      return "accepted"
    },
  })
  return { calls, published, result, cancelled }
}

test("the running work query admits a whole bounded cursor or no cursor and never sends an invalid pair", async () => {
  const limit = liveStreamOperation(read).policy.limits
  const after = { epoch: "é&+" + "a".repeat(limit.epoch.value - 3), seq: limit.cursor.value }
  const answer = await collect({ after })
  assert.deepEqual(answer.calls, [[path + "?afterEpoch=%C3%A9%26%2B" + "a".repeat(limit.epoch.value - 3) + "&afterSeq=" + after.seq, "GET"]])
  assert.deepEqual(answer.published, [image, delta])
  for (const cursor of [{ epoch: "", seq: 2 }, { epoch: "  ", seq: 0 }, { ...after, epoch: after.epoch + "a" },
    { epoch: "boot" }, { seq: 0 }, ...[-1, 0.5, "1", limit.cursor.value + 1].map(seq => ({ epoch: "boot", seq }))]) {
    const reply = await collect({ after: cursor })
    assert.deepEqual(reply.calls, [])
    assert.deepEqual(reply.result, { kind: "lagged" })
  }
})

test("running work declines contradictory HTTP success, refused frames and mixed payloads", async () => {
  for (const response of [{ ok: false, status: 200 }, { ok: true, status: 403 }, { ok: true, status: 503 }, { status: 204 }]) {
    const reply = await collect({ response })
    assert.deepEqual(reply.published, [])
    assert.deepEqual(reply.result, { kind: "unavailable", status: response.status })
    assert.equal(reply.cancelled, 1)
  }
  for (const first of [{ ...image, error: "busy" }, { ...image, ok: false }, { ...image, runOrder: [] },
    { ...image, deleted: ["a"] }, { ...delta, rows: [] }, { ...image, epoch: "  " }]) {
    const reply = await collect({ frames: [first, image] })
    assert.deepEqual(reply.published, [])
    assert.deepEqual(reply.result, { kind: "lagged" })
  }
})

test("running work releases the reader when the first event retires a connection", async () => {
  const skipped = await collect({ aborted: true })
  assert.deepEqual(skipped.calls, [])
  assert.deepEqual(skipped.result, { kind: "aborted" })
  const reply = await collect({ hold: true, abortOnFrame: true })
  assert.deepEqual(reply.published, [image])
  assert.deepEqual(reply.result, { kind: "aborted" })
  assert.equal(reply.cancelled, 1)
})

test("running work checks its declaration against the native encoder including optional changes", () => {
  const host = "desktop/src-tauri/src/native_route_extensions/agents_live_running_work.rs"
  const original = read(host)
  for (const name of ["snapshot_sse", "delta_sse", "serverNowMs", "&rows", "&deleted", "&changed", "order, hint",
    "coordinatorSummaryHint", "feature_disabled", "agent_services_unavailable", "STREAM_STATUS", "Value::Null"]) {
    const changed = original.replaceAll(name, name + "_other")
    assert.notEqual(changed, original)
    assert.throws(() => liveStreamOperation(file => file === host ? changed : read(file)), /encoder and declaration differ/, name)
  }
})

test("every running work stream mutation changes the generated projection or is refused", t => {
  const operation = "live.stream"
  const op = liveStreamOperation(read)
  const expected = read("lib/agent/codevalancheLiveStream.ts")
  assert.equal(renderLiveStream(op), expected)
  const cases = planMutations(operation, op)
  const refused = [], changed = []
  for (const item of cases) {
    const mutation = mutateDeclaration(op, item)
    let candidate
    try { candidate = renderLiveStream(mutation) } catch (error) {
      assert.match(error.message, /^Unsupported running work stream declaration$/u, item.id)
      refused.push(item.id)
      continue
    }
    assert.notEqual(candidate, expected, item.id)
    changed.push(item.id)
  }
  t.diagnostic(JSON.stringify({ operation, total: cases.length, refused, changed }))
})
