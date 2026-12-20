// H-L10A-01 - "Stop" during the engine's silent prefill is not propagated to the backing engine (CF03 invariant 2:
// "Cancel stops admitted production, not only new admission").
//
// Real product code under test: codevalanche-engine-control (client-disconnect detection + /cancel to the host) and
// codevalanche-engine-host (stream_through), supervising a stand-in engine that behaves like llama-server during a
// long prompt evaluation: HTTP 200 + headers at once, then SILENCE until the first token.
//
// Scenario (what Codex / Claude Code do on Stop): the harness drops its HTTP connection to the local engine while the
// engine is still evaluating the prompt. The engine must see the generation connection closed promptly; a real
// llama-server aborts the prefill when that happens, and the slot is free for the next request.
//
// Run (from the worktree root, see LANE-CONTEXT.md section 2):
//   node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks \
//     --import ./scripts/prepare-contained-fs-test-probe.mjs --test --test-concurrency=1 tests/local-models/codevalanche-local-engine-stop-prefill.test.mts
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  binariesPresent, catalogEntry, readEvents, sleep, startControl, waitFor, writeBackingShim,
} from "../_helpers/localEngineRepair/engineControlHarness.mts"

const PREFILL_MS = 6_000
const STOP_AFTER_MS = 1_000
/** A Stop must reach the engine well inside this window (the prefill itself is 6 s). */
const PROPAGATION_BUDGET_MS = 2_500

type Route = { name: string; path: string; body: (prompt: string) => unknown }
const ROUTES: Route[] = [
  { name: "OpenAI chat completions", path: "/v1/chat/completions", body: (p) => ({ model: "hunt-stop:1b", messages: [{ role: "user", content: p }], stream: true, max_tokens: 8 }) },
  { name: "Responses (Codex)", path: "/v1/responses", body: (p) => ({ model: "hunt-stop:1b", input: p, stream: true }) },
  { name: "Messages (Claude Code)", path: "/v1/messages", body: (p) => ({ model: "hunt-stop:1b", messages: [{ role: "user", content: p }], stream: true, max_tokens: 8 }) },
]

for (const route of ROUTES) {
  test(`H-L10A-01 [${route.name}] Stop during prefill reaches the engine within ${PROPAGATION_BUDGET_MS} ms`, async (t) => {
    const missing = binariesPresent()
    if (missing) return t.skip(missing)
    const entry = catalogEntry({ tag: "hunt-stop:1b" })
    const eventsFile = path.join(process.env.TEMP ?? os.tmpdir(), `l10a-01-${process.pid}-${Date.now()}.jsonl`)
    const probeRoot = path.dirname(eventsFile)
    // Use the production heartbeat: the whole chain, including detection of a
    // silent client's disconnect, must satisfy the cancellation budget.
    const control = await startControl({
      label: "h01", catalog: [entry], backingExe: writeBackingShim(probeRoot, eventsFile),
    })
    try {
      const started = await control.request("POST", "/api/runtime/start", { model: entry.tag }, { timeoutMs: 40_000 })
      assert.equal(started.status, 200, `engine did not start: ${started.text} ${control.stderr.join("")}`)

      // CONTROL CASE (proves the apparatus can see a connection close and a completed generation): an un-stopped request
      // keeps the engine connection open for the whole silence and finishes normally.
      const before = readEvents(eventsFile).length
      const ok = await control.open("POST", route.path, route.body("control PREFILL_MS_1500 TOKENS_2"))
      assert.equal(ok.status, 200)
      let okText = ""
      ok.res.on("data", (c: Buffer) => { okText += c.toString() })
      await new Promise<void>((r) => ok.res.on("end", () => r()))
      assert.match(okText, /tok0|message_stop|response\.completed|\[DONE\]/, `control stream did not complete: ${okText.slice(0, 300)}`)
      const controlEvents = readEvents(eventsFile).slice(before)
      assert.ok(controlEvents.some((e) => e.event === "generation-finished"), "control: the engine should have finished its generation")

      // STOP CASE.
      const mark = readEvents(eventsFile).length
      const run = await control.open("POST", route.path, route.body(`stop-me PREFILL_MS_${PREFILL_MS} TOKENS_4`))
      assert.equal(run.status, 200)
      run.res.on("data", () => {})
      run.res.on("error", () => {})
      const requestSeen = await waitFor(() => readEvents(eventsFile).slice(mark).find((e) => e.event === "request"), 5_000)
      assert.ok(requestSeen, "the engine never received the generation request")
      await sleep(STOP_AFTER_MS)
      const stopAt = Date.now()
      run.req.destroy() // what the harness does when the user presses Stop
      const closed = await waitFor(
        () => readEvents(eventsFile).slice(mark).find((e) => e.event === "connection-closed" && e.id === requestSeen.id),
        PREFILL_MS + 4_000,
      )
      const closedAfterMs = closed ? closed.t - stopAt : null
      assert.ok(
        closedAfterMs !== null && closedAfterMs <= PROPAGATION_BUDGET_MS,
        `Stop never reached the engine in time: the backing engine's generation connection was closed ${closedAfterMs} ms after the client's Stop `
        + `(budget ${PROPAGATION_BUDGET_MS} ms; the engine's silent prefill lasts ${PREFILL_MS} ms). `
        + "The host's stream_through only looks at the cancel flag between SSE lines, so it stays blocked in read_line until the first token.",
      )
    } finally {
      await control.stop()
    }
  })
}

/**
 * CONTROL for the defect above: once tokens are flowing the same Stop DOES reach the engine promptly, because the host
 * looks at the cancel flag between SSE lines. The defect is therefore confined to the silent phases (prompt evaluation,
 * a long "thinking" gap), which is exactly where a local model spends its minutes.
 */
test("H-L10A-01 [control] Stop while tokens are flowing reaches the engine within 2500 ms", async (t) => {
  const missing = binariesPresent()
  if (missing) return t.skip(missing)
  const entry = catalogEntry({ tag: "hunt-stop:1b" })
  const eventsFile = path.join(process.env.TEMP ?? os.tmpdir(), `l10a-01c-${process.pid}-${Date.now()}.jsonl`)
  const control = await startControl({
    label: "h01c", catalog: [entry], backingExe: writeBackingShim(path.dirname(eventsFile), eventsFile),
    extraEnv: { CODEVALANCHE_ENGINE_CONTROL_STREAM_KEEPALIVE_MS: "250" },
  })
  try {
    const started = await control.request("POST", "/api/runtime/start", { model: entry.tag }, { timeoutMs: 40_000 })
    assert.equal(started.status, 200, started.text)
    const mark = readEvents(eventsFile).length
    // no silent prefill; 400 tokens at 20 ms = 8 s of generation
    const run = await control.open("POST", "/v1/chat/completions", { model: entry.tag, messages: [{ role: "user", content: "flow PREFILL_MS_0 TOKENS_400" }], stream: true, max_tokens: 400 })
    let firstToken = false
    run.res.on("data", () => { firstToken = true })
    run.res.on("error", () => {})
    const seen = await waitFor(() => firstToken && readEvents(eventsFile).slice(mark).find((e) => e.event === "request"), 5_000)
    assert.ok(seen, "apparatus: tokens never started flowing")
    await sleep(1_000)
    const stopAt = Date.now()
    run.req.destroy()
    const closed = await waitFor(() => readEvents(eventsFile).slice(mark).find((e) => e.event === "connection-closed"), 6_000)
    assert.ok(closed && closed.t - stopAt <= PROPAGATION_BUDGET_MS, `control: Stop during streaming should reach the engine quickly, got ${closed ? closed.t - stopAt : "never"} ms`)
  } finally {
    await control.stop()
  }
})
