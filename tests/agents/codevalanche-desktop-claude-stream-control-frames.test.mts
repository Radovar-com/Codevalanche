import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import test from "node:test"

import { createClaudeCliStreamCollector } from "../../compat/motor-node/retained-claude/lib/desktop/claudeCliStreamCollector.ts"

/**
 * Two refusals the owner hit on 2026-09-03 with a healthy CLI:
 *  - a resumed, compacted Opus 5 session printed a `system` frame that is
 *    neither init, status=requesting nor a hook frame before init, and the
 *    turn was refused as "emitted a stream event before binding";
 *  - a Sonnet 5 turn received a `<synthetic>` assistant notice that was neither
 *    a quota rejection nor an API error, and was refused as "executed
 *    <synthetic> instead of claude-sonnet-5".
 * Neither frame is model output; neither may fail a run.
 */

function harness(modelId: string, sessionId: string) {
  const stdout: string[] = []
  let aborts = 0
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout(chunk) { stdout.push(chunk) },
    stderr() {},
    evidence() {},
    exited() {},
  }, {
    publishSubscriptionUsage: false,
    usageEnv: {},
    expectedIdentity: { modelId, sessionId, abort: () => { aborts += 1 } },
  })
  return { collector, stdout, aborts: () => aborts }
}

test("any pre-init system frame is control plane, session-checked when it names one", () => {
  const sessionId = "0d6f1d1e-1111-4bd9-9d54-3a3d4c2a1f00"
  const h = harness("claude-opus-5", sessionId)
  h.collector.ingestStdout(`${JSON.stringify({ type: "system", subtype: "compact_boundary", session_id: sessionId, compact_metadata: { trigger: "auto" } })}\n`)
  h.collector.ingestStdout(`${JSON.stringify({ type: "system", subtype: "status", status: "compacting", session_id: sessionId })}\n`)
  h.collector.ingestStdout(`${JSON.stringify({ type: "system", subtype: "some_future_frame" })}\n`)
  assert.equal(h.collector.getStreamIdentityFailure(), null)
  assert.equal(h.aborts(), 0)
  h.collector.ingestStdout(`${JSON.stringify({ type: "system", subtype: "init", session_id: sessionId, model: "claude-opus-5" })}\n`)
  h.collector.ingestStdout(`${JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "bound after compaction" } } })}\n`)
  assert.equal(h.collector.getStreamIdentityFailure(), null)
  assert.equal(h.stdout.some((chunk) => chunk.includes("bound after compaction")), true)
})

test("a pre-init system frame naming a foreign session is still refused", () => {
  const h = harness("claude-opus-5", "0d6f1d1e-1111-4bd9-9d54-3a3d4c2a1f00")
  h.collector.ingestStdout(`${JSON.stringify({ type: "system", subtype: "compact_boundary", session_id: "ffffffff-2222-4bd9-9d54-3a3d4c2a1f00" })}\n`)
  assert.equal(h.collector.getStreamIdentityFailure()?.code, "claude_cli_session_id_mismatch")
  assert.equal(h.aborts(), 1)
})

test("a frame newer CLIs add before init (command_lifecycle) is control plane and the run binds", () => {
  const sessionId = "0d6f1d1e-1111-4bd9-9d54-3a3d4c2a1f00"
  const h = harness("claude-haiku-5-5", sessionId)
  h.collector.ingestStdout(`${JSON.stringify({ type: "command_lifecycle", state: "started", session_id: sessionId })}
`)
  h.collector.ingestStdout(`${JSON.stringify({ type: "command_lifecycle", state: "started" })}
`)
  h.collector.ingestStdout(`${JSON.stringify({ type: "system", subtype: "init", session_id: sessionId, model: "claude-haiku-5-5" })}
`)
  assert.equal(h.collector.getStreamIdentityFailure(), null)
  assert.equal(h.aborts(), 0)
  const foreign = harness("claude-haiku-5-5", sessionId)
  foreign.collector.ingestStdout(`${JSON.stringify({ type: "command_lifecycle", session_id: "ffffffff-2222-4bd9-9d54-3a3d4c2a1f00" })}
`)
  assert.equal(foreign.collector.getStreamIdentityFailure()?.code, "claude_cli_session_id_mismatch")
})

test("a non-system frame before init is refused, and the refusal names the frame", () => {
  const h = harness("claude-opus-5", "0d6f1d1e-1111-4bd9-9d54-3a3d4c2a1f00")
  h.collector.ingestStdout(`${JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "too early" } } })}\n`)
  const failure = h.collector.getStreamIdentityFailure()
  assert.equal(failure?.code, "claude_cli_stream_identity_required")
  assert.match(failure?.message ?? "", /stream_event frame before binding/)
})

test("a synthetic assistant notice is never an executed-model identity", () => {
  const sessionId = "0d6f1d1e-3333-4bd9-9d54-3a3d4c2a1f00"
  const h = harness("claude-sonnet-5", sessionId)
  h.collector.ingestStdout(`${JSON.stringify({ type: "system", subtype: "init", session_id: sessionId, model: "claude-sonnet-5" })}\n`)
  h.collector.ingestStdout(`${JSON.stringify({
    type: "assistant",
    session_id: sessionId,
    message: { id: "synthetic-notice", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "Conversation compacted." }] },
  })}\n`)
  assert.equal(h.collector.getStreamIdentityFailure(), null)
  assert.equal(h.aborts(), 0)
  // A real assistant frame from another model is still a mismatch.
  h.collector.ingestStdout(`${JSON.stringify({
    type: "assistant",
    session_id: sessionId,
    message: { id: "real", model: "claude-opus-5", role: "assistant", content: [{ type: "text", text: "wrong model" }] },
  })}\n`)
  assert.equal(h.collector.getStreamIdentityFailure()?.code, "claude_cli_executed_model_mismatch")
})

test("a parent streaming frame with a foreign session remains refused", () => {
  const sessionId = "0d6f1d1e-3333-4bd9-9d54-3a3d4c2a1f00"
  const h = harness("claude-sonnet-5", sessionId)
  h.collector.ingestStdout(JSON.stringify({ type: "system", subtype: "init", session_id: sessionId, model: "claude-sonnet-5" }) + "\n")
  h.collector.ingestStdout(JSON.stringify({ type: "stream_event", parent_tool_use_id: null,
    session_id: "1d6f1d1e-3333-4bd9-9d54-3a3d4c2a1f00",
    event: { type: "content_block_delta", delta: { type: "text_delta", text: "Foreign parent text" } },
  }) + "\n")
  assert.equal(h.collector.getStreamIdentityFailure()?.code, "claude_cli_session_id_mismatch")
  assert.equal(h.collector.getAssistantMessage(), "")
  assert.equal(h.aborts(), 1)
})

test("a multi-MB line in 3 KiB native chunks is read in linear time and parsed as if it came whole", () => {
  // The native pump hands stdout over in 3 KiB chunks. Appending each one and
  // rescanning the whole held line took seconds for a replayed image line.
  const sessionId = "0d6f1d1e-4444-4bd9-9d54-3a3d4c2a1f00"
  const big = "x".repeat(8 * 1024 * 1024)
  const text = JSON.stringify({ type: "system", subtype: "init", session_id: sessionId, model: "claude-opus-5" }) + "\r\n\n"
    + JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: big } } }) + "\n"
    + JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: " short" } } }) + "\n"
    + JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: " unended" } } })

  const whole = harness("claude-opus-5", sessionId)
  whole.collector.ingestStdout(text)
  whole.collector.finalize({ emitDone: false })

  const chunked = harness("claude-opus-5", sessionId)
  const started = performance.now()
  for (let offset = 0; offset < text.length; offset += 3_072) chunked.collector.ingestStdout(text.slice(offset, offset + 3_072))
  const elapsedMs = performance.now() - started
  chunked.collector.finalize({ emitDone: false })

  assert.ok(elapsedMs < 3_000, `an 8 MB line in 3 KiB chunks took ${Math.round(elapsedMs)} ms`)
  assert.equal(chunked.collector.getStreamIdentityFailure(), null)
  assert.equal(chunked.collector.getAssistantMessage(), `${big} short unended`)
  assert.deepEqual(chunked.stdout, whole.stdout)
  assert.equal(chunked.collector.getAssistantMessage(), whole.collector.getAssistantMessage())
})

type ProbeFrame = {
  type: string
  session_id: string
  event?: { type: string; delta?: { type: string; text?: string } }
  message?: { stop_reason?: string }
}

test("B3's probe streams a collector-visible final answer while the delayed turn is still live", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "codevalanche-b3-double-"))
  const sessionId = "0d6f1d1e-4444-4bd9-9d54-3a3d4c2a1f00"
  const h = harness("claude-sonnet-5", sessionId)
  const frames: ProbeFrame[] = []
  const child = spawn(process.execPath, [
    path.resolve(import.meta.dirname, "../../scripts/probes/lib/harness-double/claude-code-double.mjs"),
    "--model", "claude-sonnet-5", "--session-id", sessionId,
  ], { cwd: fixture, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
  const ended = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", resolve)
  })
  let resolveAnswer!: () => void
  const answerReceived = new Promise<void>((resolve) => { resolveAnswer = resolve })
  const lines = createInterface({ input: child.stdout })
  lines.on("line", (line) => {
    const frame = JSON.parse(line) as ProbeFrame
    frames.push(frame)
    h.collector.ingestStdout(`${line}\n`)
    if (frame.event?.delta?.text === "Wrote fixture.txt.") resolveAnswer()
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await ended.catch(() => {})
    lines.close()
    h.collector.finalize()
    assert.ok(path.basename(fixture).startsWith("codevalanche-b3-double-"))
    await rm(fixture, { recursive: true, force: true })
  })
  child.stdin.end(`${JSON.stringify({ type: "user", message: { role: "user", content: "[probe effect=fixture.txt reply-delay-ms=1000 stream-reply-before-delay=1]" } })}\n`)
  await Promise.race([answerReceived, ended.then(() => { throw new Error("probe_finished_without_streamed_answer") })])
  assert.equal(h.collector.getStreamIdentityFailure(), null)
  // Lot fidelitate F1: the double's tool message ("Writing fixture.txt." beside
  // its Write call) is a text block the turn wrote too; it was left out only
  // because it arrived as a whole frame instead of as deltas.
  assert.equal(h.collector.getAssistantMessage(), "Writing fixture.txt.\n\nWrote fixture.txt.")
  assert.equal(frames.some((frame) => frame.type === "result"), false, "the live answer must precede the terminal result")
  assert.equal(frames.some((frame) => frame.message?.stop_reason === "end_turn"), false, "the final assistant frame is also held until after the delay")
  assert.equal(await ended, 0)
  assert.equal(frames.filter((frame) => frame.event?.type === "message_start").length, 1)
  assert.equal(frames.filter((frame) => frame.event?.delta?.text === "Wrote fixture.txt.").length, 1)
  assert.equal(frames.filter((frame) => frame.type === "result").length, 1)
  assert.ok(frames.every((frame) => frame.session_id === sessionId))
  assert.equal((await readFile(path.join(fixture, "fixture.txt"), "utf8")).trim().split("\n").length, 1)
})

test("the probe keeps its answer behind reply-delay-ms when the streaming directive is absent", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "codevalanche-b3-double-"))
  const ledgerPath = path.join(fixture, "ledger.jsonl")
  const sessionId = "0d6f1d1e-5555-4bd9-9d54-3a3d4c2a1f00"
  const h = harness("claude-sonnet-5", sessionId)
  let firstAnswerAt = 0
  const child = spawn(process.execPath, [
    path.resolve(import.meta.dirname, "../../scripts/probes/lib/harness-double/claude-code-double.mjs"),
    "--model", "claude-sonnet-5", "--session-id", sessionId, "--probe-ledger", ledgerPath,
  ], { cwd: fixture, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
  const ended = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", resolve)
  })
  const lines = createInterface({ input: child.stdout })
  lines.on("line", (line) => {
    const frame = JSON.parse(line) as ProbeFrame
    h.collector.ingestStdout(`${line}\n`)
    if (frame.event?.delta?.text === "Wrote fixture.txt." && !firstAnswerAt) firstAnswerAt = Date.now()
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await ended.catch(() => {})
    lines.close()
    h.collector.finalize()
    assert.ok(path.basename(fixture).startsWith("codevalanche-b3-double-"))
    await rm(fixture, { recursive: true, force: true })
  })
  child.stdin.end(`${JSON.stringify({ type: "user", message: { role: "user", content: "[probe effect=fixture.txt reply-delay-ms=1000]" } })}\n`)
  assert.equal(await ended, 0)
  const ledger = (await readFile(ledgerPath, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { at: string; event: string })
  const effect = ledger.find(entry => entry.event === "effect.written")
  assert.ok(effect)
  assert.ok(firstAnswerAt - Date.parse(effect.at) >= 900, "without the opt-in, the reply must remain behind its one-second delay")
  assert.equal(h.collector.getStreamIdentityFailure(), null)
  // Lot fidelitate F1: every text block of the turn, the tool message's too.
  assert.equal(h.collector.getAssistantMessage(), "Writing fixture.txt.\n\nWrote fixture.txt.")
})
