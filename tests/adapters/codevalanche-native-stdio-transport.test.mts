/**
 * Lot 7B — the extracted stdio mechanisms, graded on their own.
 *
 * WHY THIS SUITE EXISTS SEPARATELY FROM THE CLIENT SUITES. Ten TypeScript
 * clients in `lib/desktop/` spawn a native child and read line-delimited JSON
 * from its stdout. The comparison matrix (`_build/plan-20260912/lot7b/matrix.md`)
 * showed the same three mechanisms written between four and ten times each, and
 * NOT the same each time: the frame bound exists in two clients and is absent in
 * four, the stderr pipe is opened and never drained in three, and the terminal
 * outcome is published from `exit` in some clients and from `close` in others —
 * which is the difference between delivering a reply that was already in the
 * pipe and losing it.
 *
 * Each mechanism here is vocabulary-free ON PURPOSE. It carries no message, no
 * code and no protocol version of its own: the adapter supplies its own typed
 * errors, so migrating a client cannot change a single byte on its wire. That is
 * the Lot 7B rule — extract the mechanism, never unify the semantics.
 */

import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import test from "node:test"

import {
  CODEVALANCHE_NATIVE_STDIO_MAX_FRAME_BYTES,
  CODEVALANCHE_NATIVE_STDIO_MAX_STDERR_BYTES,
  createCodevalancheNativeStdioCorrelator,
  createCodevalancheNativeStdioExitOrdering,
  createCodevalancheNativeStdioLineFramer,
  createCodevalancheNativeStdioStderrSink,
} from "../../lib/desktop/codevalancheNativeStdioTransport.ts"

// ---------------------------------------------------------------------------
// The bounded line framer
// ---------------------------------------------------------------------------

test("the framer splits complete lines and keeps the unfinished tail", () => {
  const lines: string[] = []
  const framer = createCodevalancheNativeStdioLineFramer({ onLine: (line) => lines.push(line) })
  framer.push('{"a":1}\n{"b":2}\n{"c":')
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}'])
  framer.push('3}\n')
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"c":3}'])
  assert.equal(framer.bufferedBytes, 0)
})

test("the framer does not corrupt a multi-byte character split across chunks", () => {
  const lines: string[] = []
  const framer = createCodevalancheNativeStdioLineFramer({ onLine: (line) => lines.push(line) })
  const bytes = Buffer.from('{"t":"é"}\n', "utf8")
  // Split INSIDE the two-byte 'é'. A naive `chunk.toString("utf8")` per chunk
  // yields U+FFFD here and the JSON parse of the line then answers a different
  // string than the host sent.
  const boundary = bytes.indexOf(0xc3) + 1
  framer.push(bytes.subarray(0, boundary))
  framer.push(bytes.subarray(boundary))
  assert.deepEqual(lines, ['{"t":"é"}'])
})

test("the framer skips blank lines and strips a trailing carriage return", () => {
  const lines: string[] = []
  const framer = createCodevalancheNativeStdioLineFramer({ onLine: (line) => lines.push(line) })
  framer.push('{"a":1}\r\n\n   \n{"b":2}\n')
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}'])
})

test("a single line over the bound is refused with an accounted loss, never delivered", () => {
  const lines: string[] = []
  const overflows: { discardedBytes: number; maxFrameBytes: number; complete: boolean }[] = []
  const framer = createCodevalancheNativeStdioLineFramer({
    maxFrameBytes: 32,
    onLine: (line) => lines.push(line),
    onOverflow: (overflow) => overflows.push({ ...overflow }),
  })
  framer.push(`${"x".repeat(64)}\n{"after":true}\n`)
  assert.deepEqual(lines, ['{"after":true}'], "the oversized line must not reach the caller")
  assert.equal(overflows.length, 1)
  assert.equal(overflows[0]?.complete, true)
  assert.equal(overflows[0]?.discardedBytes, 64)
  assert.equal(overflows[0]?.maxFrameBytes, 32)
  assert.equal(framer.discardedBytes, 64)
  assert.equal(framer.discardedFrames, 1)
})

test("an unfinished tail over the bound is discarded once and accounted, not accumulated", () => {
  const overflows: { discardedBytes: number; complete: boolean }[] = []
  const framer = createCodevalancheNativeStdioLineFramer({
    maxFrameBytes: 16,
    onLine: () => {},
    onOverflow: (overflow) => overflows.push({ ...overflow }),
  })
  framer.push("y".repeat(40))
  assert.equal(overflows.length, 1)
  assert.equal(overflows[0]?.complete, false, "an unterminated frame is not a complete frame")
  assert.equal(overflows[0]?.discardedBytes, 40)
  assert.equal(framer.bufferedBytes, 0, "the buffer must be released, not held at the bound")
  framer.push("z".repeat(40))
  assert.equal(overflows.length, 2)
  assert.equal(framer.discardedBytes, 80)
})

test("a multi-megabyte frame in small chunks is assembled in linear time", () => {
  // A large reply arrives as hundreds of pipe chunks. Rescanning the whole
  // unfinished frame on every chunk made one 16 MiB reply cost seconds.
  const lines: string[] = []
  const framer = createCodevalancheNativeStdioLineFramer({
    maxFrameBytes: 32 * 1024 * 1024,
    onLine: (line) => lines.push(line),
  })
  const chunk = Buffer.from("x".repeat(4096), "utf8")
  const started = performance.now()
  for (let index = 0; index < 4096; index += 1) framer.push(chunk)
  assert.equal(framer.bufferedBytes, 16 * 1024 * 1024)
  framer.push("\n")
  const elapsedMs = performance.now() - started
  assert.equal(lines.length, 1)
  assert.equal(lines[0]?.length, 16 * 1024 * 1024)
  assert.ok(elapsedMs < 2_000, `assembling took ${Math.round(elapsedMs)} ms`)
})

test("a surrogate pair split across string chunks is measured as one character at the bound", () => {
  const overflows: unknown[] = []
  const lines: string[] = []
  const framer = createCodevalancheNativeStdioLineFramer({
    maxFrameBytes: 4,
    onLine: (line) => lines.push(line),
    onOverflow: (overflow) => overflows.push(overflow),
  })
  framer.push("\ud83d")
  framer.push("\ude00")
  assert.deepEqual(overflows, [], "U+1F600 is four UTF-8 bytes, not two three-byte halves")
  assert.equal(framer.bufferedBytes, 4)
  framer.push("\n")
  assert.deepEqual(lines, ["\u{1f600}"])
})

test("halt stops delivery mid-chunk so a client that kills the host sees no later frame", () => {
  const lines: string[] = []
  const framer = createCodevalancheNativeStdioLineFramer({
    maxFrameBytes: 8,
    onLine: (line) => lines.push(line),
    onOverflow: () => framer.halt(),
  })
  framer.push(`{"ok":1}\n${"x".repeat(32)}\n{"never":true}\n`)
  assert.deepEqual(lines, ['{"ok":1}'])
  framer.push('{"still-never":true}\n')
  assert.deepEqual(lines, ['{"ok":1}'])
})

test("end flushes a residual unterminated frame only when the adapter asks for it", () => {
  const withFlush: string[] = []
  const flushing = createCodevalancheNativeStdioLineFramer({
    onLine: (line) => withFlush.push(line),
    flushIncompleteOnEnd: true,
  })
  flushing.push('{"last":true}')
  flushing.end()
  assert.deepEqual(withFlush, ['{"last":true}'], "a host that omitted its final newline still answered")

  const withoutFlush: string[] = []
  const strict = createCodevalancheNativeStdioLineFramer({ onLine: (line) => withoutFlush.push(line) })
  strict.push('{"last":true}')
  strict.end()
  assert.deepEqual(withoutFlush, [])
})

test("the default frame bound is the protocol's 1 MiB cap", () => {
  assert.equal(CODEVALANCHE_NATIVE_STDIO_MAX_FRAME_BYTES, 1024 * 1024)
})

// ---------------------------------------------------------------------------
// The bounded stderr sink
// ---------------------------------------------------------------------------

test("the stderr sink keeps the tail within its budget and declares what it dropped", () => {
  const sink = createCodevalancheNativeStdioStderrSink({ maxBytes: 16 })
  sink.append("0123456789")
  sink.append("abcdefghij")
  const snapshot = sink.snapshot()
  assert.equal(snapshot.text, "456789abcdefghij", "the NEWEST 16 bytes are the ones worth keeping")
  assert.equal(snapshot.text.length, 16)
  assert.equal(snapshot.truncated, true)
  assert.equal(snapshot.droppedBytes, 4)
})

test("the stderr sink drains the pipe even when nothing will ever read the snapshot", async () => {
  const stream = new PassThrough()
  const sink = createCodevalancheNativeStdioStderrSink({ maxBytes: 64 })
  sink.attach(stream)
  // The bug this closes: three clients spawn stderr as a pipe and attach no
  // listener, so a host that prints more than the OS pipe buffer blocks on
  // write forever and then dies to the WRONG timeout.
  stream.write("the host is unhappy\n")
  await new Promise((resolve) => setImmediate(resolve))
  assert.match(sink.snapshot().text, /the host is unhappy/u)
  assert.equal(stream.readableLength, 0, "attach must consume the stream, not merely observe it")
})

test("the stderr sink redacts before it retains, so no failure message can carry a secret", () => {
  const sink = createCodevalancheNativeStdioStderrSink({ maxBytes: 512 })
  sink.append("failed with ANTHROPIC_API_KEY=sk-live-abcdef123456 while starting\n")
  const text = sink.snapshot().text
  assert.ok(!text.includes("sk-live-abcdef123456"), text)
  assert.match(text, /\[REDACTED\]/u)
})

test("describe attributes the child's own diagnostics and says when it truncated", () => {
  const sink = createCodevalancheNativeStdioStderrSink({ maxBytes: 8 })
  sink.append("0123456789abc")
  const described = sink.describe("host_exited")
  assert.match(described, /^host_exited/u)
  assert.match(described, /6789abc/u)
  assert.match(described, /5 bytes of earlier stderr dropped/u)

  const quiet = createCodevalancheNativeStdioStderrSink({ maxBytes: 64 })
  assert.equal(quiet.describe("host_exited"), "host_exited", "a quiet child adds nothing")
})

test("describeDetail leaves a quiet child's refusal exactly as it was", () => {
  const quiet = createCodevalancheNativeStdioStderrSink({ maxBytes: 64 })
  assert.equal(quiet.describeDetail(undefined), undefined, "no detail and no stderr adds nothing")
  assert.equal(quiet.describeDetail("outgoing frame is 9 bytes"), "outgoing frame is 9 bytes")

  const noisy = createCodevalancheNativeStdioStderrSink({ maxBytes: 64 })
  noisy.append("panic at the disco\n")
  assert.match(String(noisy.describeDetail(undefined)), /^child stderr:\npanic at the disco$/u)
  assert.match(String(noisy.describeDetail("frame 9 bytes")), /^frame 9 bytes\n\nchild stderr:\npanic/u)
})

test("the default stderr budget is declared", () => {
  assert.equal(CODEVALANCHE_NATIVE_STDIO_MAX_STDERR_BYTES, 8 * 1024)
})

// ---------------------------------------------------------------------------
// The request correlator
// ---------------------------------------------------------------------------

test("a correlated request settles exactly once and clears its slot", async () => {
  const correlator = createCodevalancheNativeStdioCorrelator<string>({ defaultTimeoutMs: 1_000 })
  const reply = correlator.open(1)
  assert.equal(correlator.size, 1)
  assert.equal(correlator.settle(1, "ok"), true)
  assert.equal(await reply, "ok")
  assert.equal(correlator.size, 0)
  assert.equal(correlator.settle(1, "again"), false, "a second reply for a settled id is unsolicited")
  assert.equal(correlator.fail(1, new Error("late")), false)
})

test("a duplicate in-flight id is refused rather than overwriting the first waiter", async () => {
  const correlator = createCodevalancheNativeStdioCorrelator<string>({ defaultTimeoutMs: 1_000 })
  const first = correlator.open("a")
  await assert.rejects(correlator.open("a"), /duplicate_request_id/u)
  correlator.settle("a", "kept")
  assert.equal(await first, "kept")
})

test("a timeout rejects with the adapter's own error and frees the slot", async () => {
  const correlator = createCodevalancheNativeStdioCorrelator<string>({
    defaultTimeoutMs: 5,
    timeoutError: (id) => new Error(`my_own_timeout:${String(id)}`),
  })
  const reply = correlator.open(7)
  await assert.rejects(reply, /my_own_timeout:7/u)
  assert.equal(correlator.size, 0)
})

test("a result that arrives in the same tick as the timeout settles once, as the result", async () => {
  const correlator = createCodevalancheNativeStdioCorrelator<string>({ defaultTimeoutMs: 1 })
  const reply = correlator.open(9)
  const settledByResult = correlator.settle(9, "beat-the-timer")
  assert.equal(settledByResult, true)
  assert.equal(await reply, "beat-the-timer")
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(correlator.size, 0, "the timer must not resurrect a settled id")
})

test("an already-aborted signal refuses before any slot is taken", async () => {
  const correlator = createCodevalancheNativeStdioCorrelator<string>({
    defaultTimeoutMs: 1_000,
    abortError: () => new Error("my_own_abort"),
  })
  await assert.rejects(correlator.open(1, { signal: AbortSignal.abort() }), /my_own_abort/u)
  assert.equal(correlator.size, 0)
})

test("an abort in flight rejects once, frees the slot and drops its listener", async () => {
  const correlator = createCodevalancheNativeStdioCorrelator<string>({
    defaultTimeoutMs: 1_000,
    abortError: () => new Error("my_own_abort"),
  })
  const controller = new AbortController()
  const reply = correlator.open(2, { signal: controller.signal })
  controller.abort()
  await assert.rejects(reply, /my_own_abort/u)
  assert.equal(correlator.size, 0)
  // A second abort must not throw out of band on a torn-down slot.
  controller.abort()
})

test("failAll refuses every waiter once, with the adapter's exit error", async () => {
  const correlator = createCodevalancheNativeStdioCorrelator<string>({ defaultTimeoutMs: 1_000 })
  const first = correlator.open(1)
  const second = correlator.open(2)
  correlator.failAll(new Error("host_exited"))
  await assert.rejects(first, /host_exited/u)
  await assert.rejects(second, /host_exited/u)
  assert.equal(correlator.size, 0)
  correlator.failAll(new Error("host_exited_again"))
})

test("the correlator never keeps the event loop alive on its own", async () => {
  const correlator = createCodevalancheNativeStdioCorrelator<string>({
    defaultTimeoutMs: 30_000,
    unrefTimers: true,
  })
  const reply = correlator.open(1)
  correlator.settle(1, "done")
  assert.equal(await reply, "done")
})

// ---------------------------------------------------------------------------
// The output-before-exit ordering guard
// ---------------------------------------------------------------------------

test("the exit ordering guard flushes output, then refuses pending, then publishes once", () => {
  const order: string[] = []
  const gate = createCodevalancheNativeStdioExitOrdering<{ code: number | null }>({
    flushOutput: () => order.push("flush"),
    refusePending: (error) => order.push(`refuse:${error.message}`),
    publishExit: (exit) => order.push(`publish:${String(exit.code)}`),
    exitError: (exit) => new Error(`host_exited:${String(exit.code)}`),
  })
  assert.equal(gate.publish({ code: 3 }), true)
  assert.deepEqual(order, ["flush", "refuse:host_exited:3", "publish:3"])
  assert.equal(gate.publish({ code: 9 }), false, "a terminal outcome is published exactly once")
  assert.deepEqual(order, ["flush", "refuse:host_exited:3", "publish:3"])
  assert.equal(gate.published, true)
})

test("the ordering guard still publishes when flushing throws, and reports the flush failure", () => {
  const order: string[] = []
  const gate = createCodevalancheNativeStdioExitOrdering<null>({
    flushOutput: () => { throw new Error("decoder-blew-up") },
    refusePending: (error) => order.push(`refuse:${error.message}`),
    publishExit: () => order.push("publish"),
    exitError: () => new Error("host_exited"),
    onFlushFailure: (error) => order.push(`flush-failed:${(error as Error).message}`),
  })
  assert.equal(gate.publish(null), true)
  assert.deepEqual(order, ["flush-failed:decoder-blew-up", "refuse:host_exited", "publish"])
})
