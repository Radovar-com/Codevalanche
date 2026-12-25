// H-L10B-01: a local engine that dies (or reports an error) in the MIDDLE of a generation reaches the harness as a
// normal, successful, COMPLETED turn. Real Codex 0.156.1 prints the truncated sentence as the final answer and exits 0;
// real Claude Code 2.1.287 reports `result: success`. See LANE-L10B.md, H-L10B-01.
//
// Apparatus: the REAL codevalanche-engine-control + codevalanche-engine-host binaries (this worktree's source), llama-server
// replaced by the scripted stand-in `_support/fakeLlama.mjs` (OpenAI chat dialect, exactly what the host expects).
//
// Run (from the worktree root, PowerShell; node v24.24.0 from consolidated-node-runtime on PATH):
//   node --experimental-strip-types --experimental-specifier-resolution=node --test --test-concurrency=1 tests/local-models/codevalanche-local-engine-facade-failures.test.mts
import assert from "node:assert/strict"
import test, { after, before, describe } from "node:test"
import { startStack, text, toolStart, finish, usageChunk, DONE, wait, MODEL_TAG, prerequisites, sleep, type Stack } from "../helpers/localEngineFacadeStack.mts"

describe("H-L10B-01 native Windows facade", { skip: process.platform !== "win32" }, () => {

const miss = prerequisites()
let stack: Stack

before(async () => {
  if (miss) throw new Error(`apparatus prerequisite missing: ${miss}`)
  stack = await startStack({
    label: "H-L10B-01",
    scenarios: {
      complete: { rounds: [{ steps: [text("A complete answer."), finish("stop"), usageChunk(50, 5), DONE] }] },
      // llama-server (the process) dies after writing 30 characters of the answer.
      crash_in_text: { rounds: [{ steps: [text("Partial answer that never fini"), wait(100), { exit: 1 }] }] },
      // ...or after writing HALF of a tool call's arguments.
      crash_in_tool_call: { rounds: [{ steps: [toolStart(0, "call_abc", "exec_command", '{"cmd":"rm -rf /tmp/some'), wait(100), { exit: 1 }] }] },
      // llama-server reports an error frame in the stream (what it does when a decode fails) and then ends.
      error_frame: { rounds: [{ steps: [text("start "), { data: { error: { code: 500, message: "decode failed: out of memory", type: "server_error" } } }, DONE] }] },
    },
  })
})
after(async () => { await stack?.stop() })

const askResponses = (scenario: string) => stack.responses({ model: MODEL_TAG, input: `go L10B_SCENARIO:${scenario}`, stream: true }, { timeoutMs: 30_000 })
const askMessages = (scenario: string) => stack.messages({ model: MODEL_TAG, max_tokens: 64, stream: true, messages: [{ role: "user", content: `go L10B_SCENARIO:${scenario}` }] }, { timeoutMs: 30_000 })
const names = (events: { event: string }[]) => events.filter((e) => !("comment" in e)).map((e) => e.event)

// "Let the host respawn the engine for the next case": wait for the condition the next case needs (the host has
// finished with the failed request, and reports its engine alive, the model ready and no request in flight) instead of
// a fixed 3 s. The bound is generous: a host that never settles still fails here, loudly.
// A crash case ends with the stand-in calling process.exit right after its stream, so the host can already report no
// request in flight while that process is still dying. The fixed wait covered that window by accident; here the stand-in
// that crashed (the last one to boot before the last `exit` event) must also be gone, so the next case never reaches it.
function crashedStandInIsStillAlive(): boolean {
  const events = stack.events() as { event: string; pid?: number }[]
  const exit = events.findLastIndex((event) => event.event === "exit")
  const pid = exit === -1 ? undefined : events.slice(0, exit).findLast((event) => event.event === "boot")?.pid
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

async function untilHostIsReadyForTheNextCase() {
  const deadline = Date.now() + 15_000
  for (;;) {
    const status = await stack.request("GET", "/api/runtime/status", undefined, { timeoutMs: 5_000 }).catch(() => null)
    const runtime = status?.json?.runtime
    if (status?.json?.engine?.alive === true && runtime?.status === "ready" && runtime?.modelReady === true && runtime?.activeRequests === 0
      && !crashedStandInIsStillAlive()) return
    if (Date.now() > deadline) throw new Error(`the host did not settle after the failed generation: ${String(status?.text).slice(0, 300)}`)
    await sleep(50)
  }
}

test("control: a complete generation ends in response.completed / message_stop (the apparatus measures what it should)", async () => {
  const r = await askResponses("complete")
  assert.equal(r.status, 200)
  assert.ok(names(r.events).includes("response.completed"), names(r.events).join(","))
  const m = await askMessages("complete")
  assert.equal(m.status, 200)
  const ev = names(m.events)
  assert.ok(ev.includes("message_stop") && !ev.includes("error"), ev.join(","))
})

for (const scenario of ["crash_in_text", "crash_in_tool_call", "error_frame"]) {
  test(`Responses facade: engine failure mid-stream (${scenario}) must not be reported as response.completed`, async () => {
    const r = await askResponses(scenario)
    await untilHostIsReadyForTheNextCase() // let the host respawn the engine for the next case
    const ev = names(r.events)
    const completed = r.events.find((e) => e.event === "response.completed")
    assert.equal(
      completed,
      undefined,
      `the engine failed in the middle of the answer, yet the harness was told the response COMPLETED (status=${(completed?.data as any)?.response?.status}): ${ev.join(",")}`,
    )
    assert.ok(
      ev.includes("response.failed"),
      `the harness must receive response.failed: ${ev.join(",")}`,
    )
  })

  test(`Messages facade: engine failure mid-stream (${scenario}) must not end with message_stop / stop_reason end_turn`, async () => {
    const m = await askMessages(scenario)
    await untilHostIsReadyForTheNextCase()
    const ev = names(m.events)
    const delta = m.events.find((e) => e.event === "message_delta")
    assert.ok(
      !ev.includes("message_stop") || ev.includes("error"),
      `the engine failed in the middle of the answer, yet the stream ended as a finished message (stop_reason=${(delta?.data as any)?.delta?.stop_reason}): ${ev.join(",")}`,
    )
    assert.ok(ev.includes("error"), `an Anthropic-format error event must reach the harness: ${ev.join(",")}`)
  })
}

// 14 Oct 2026 (owner): Gemma 4 26B stopped after 7 of 30 files and Qwen 3.8 27B
// stopped early, both shown as completed. The facade journal had the cause:
// `finish_reason:"length"` with prompt + generated tokens equal to the loaded
// 32768-token window. Codex ignores `incomplete_details`, so a `completed`
// answer there is a silent success; `response.incomplete` and any other
// `response.failed` code are retried into the same full window. Only
// `context_length_exceeded` ends the turn, once.
test("Responses facade: a length stop that FILLS the loaded window is response.failed / context_length_exceeded; a capped one stays completed", async () => {
  const status = await stack.request("GET", "/api/runtime/status", undefined, { timeoutMs: 5_000 })
  const window = status.json?.runtime?.contextWindowTokens as number
  assert.ok(Number.isSafeInteger(window) && window > 1_000, `the loaded window is known: ${status.text.slice(0, 300)}`)
  const prompt = window - 500
  stack.setScenarios({
    filled_window: { rounds: [{ steps: [text("Wrote 7 of 30 files; next is src/eig"), finish("length"), usageChunk(prompt, 500), DONE] }] },
    capped: { rounds: [{ steps: [text("A capped answer"), finish("length"), usageChunk(100, 64), DONE] }] },
  })
  const expectedMessage = `context_window_exceeded: the model filled its ${window}-token context window while answering (${prompt} prompt + 500 generated tokens).`

  const filled = await askResponses("filled_window")
  const ev = names(filled.events)
  assert.equal(ev.at(-1), "response.failed", ev.join(","))
  assert.ok(!ev.includes("response.completed") && !ev.includes("response.incomplete"), ev.join(","))
  assert.ok(ev.indexOf("response.output_item.done") < ev.indexOf("response.failed"), `what was streamed stays streamed: ${ev.join(",")}`)
  const failed = filled.events.find((e) => e.event === "response.failed")?.data?.response
  assert.equal(failed?.status, "failed")
  assert.equal(failed?.error?.code, "context_length_exceeded", "the one code Codex ends a turn on without retrying")
  assert.equal(failed?.error?.message, expectedMessage)
  assert.equal(failed?.output?.[0]?.content?.[0]?.text, "Wrote 7 of 30 files; next is src/eig")

  const buffered = await stack.responses({ model: MODEL_TAG, input: "go L10B_SCENARIO:filled_window", stream: false }, { timeoutMs: 30_000 })
  assert.equal(buffered.status, 200, buffered.text.slice(0, 300))
  const document = JSON.parse(buffered.text)
  assert.equal(document.status, "failed")
  assert.equal(document.error?.code, "context_length_exceeded")
  assert.equal(document.error?.message, expectedMessage)
  assert.equal(document.incomplete_details, null)

  const capped = await askResponses("capped")
  const cappedNames = names(capped.events)
  assert.equal(cappedNames.at(-1), "response.completed", cappedNames.join(","))
  const cappedDocument = capped.events.find((e) => e.event === "response.completed")?.data?.response
  assert.equal(cappedDocument?.status, "completed")
  assert.deepEqual(cappedDocument?.incomplete_details, { reason: "max_output_tokens" })

  // The journal shows the `length` + failed close as what it was, on both paths.
  const closes = stack.facadeJournal().filter((line) => line.phase === "response.failed" && line.finishReason === "length")
  assert.equal(closes.length, 2, JSON.stringify(stack.facadeJournal().slice(-6)))
  for (const line of closes) {
    assert.equal(line.contextWindowTokens, window)
    assert.equal(line.promptTokens, prompt)
    assert.equal(line.completionTokens, 500)
    assert.equal(line.errorCode, "context_window_exceeded")
  }
})

})
