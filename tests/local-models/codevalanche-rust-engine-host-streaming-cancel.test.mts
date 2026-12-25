/**
 * Streaming + cancellation proof for the Rust EngineHost
 * (`desktop/native/rust/engine-host`). The REAL binary is spawned, driven over
 * a real socket, and graded on WALL-CLOCK FACTS and PROCESS INSPECTION — never
 * on "a string arrived" or "the API returned ok".
 *
 * Why timing and not text: the host's streaming path was measurably NOT
 * incremental before this suite existed. tiny_http's `Response::respond` wraps
 * the body in `chunked_transfer::Encoder`, which buffers up to 8 KiB and is
 * never flushed (`raw_print` documents "does not flush the writer"), so a short
 * generation left the host as ONE chunk at the very end — 12 tokens paced 60 ms
 * apart arrived as a single 730 ms chunk. Every token was present and correct,
 * so a test asserting the text would have passed on a fully buffered
 * implementation and proven nothing. Only the arrival TIMES discriminate.
 *
 * Every timing assertion is a RATIO against a control measured in the SAME run,
 * never a bare absolute threshold: an absolute millisecond bound is a flake
 * generator on a loaded machine.
 *   - incrementality control: the buffered (`stream:false`) path, made to take
 *     comparable wall time via the engine's `SLOW_REPLY_MS_<n>` directive. A
 *     buffered reply's first byte IS its last byte; a streamed reply's first
 *     token must arrive at a small fraction of its own completion time.
 *
 * Cancellation is proven by EFFECT, not by the API answering:
 *   - the stream stops early — strictly fewer tokens than the engine was told
 *     to produce, and the response ends promptly instead of running to term;
 *   - the engine child STOPS PRODUCING (it reports `ABORT` on its own stderr
 *     when its write fails against the closed relay);
 *   - the slot returns to the scheduler and is immediately REUSABLE by a
 *     following request that completes normally;
 *   - NO ORPHAN PROCESS survives — proven by `tasklist` process inspection of
 *     the exact backing pids the host published, before and after shutdown,
 *     plus a whole-image sweep of `fake-engine.exe`.
 *
 * The three cancellation races are each pinned: cancelling an already-finished
 * request, cancelling twice, and cancelling before the first token. Each has a
 * DEFINED typed outcome; none may panic (the host must still be serving after)
 * and none may be silently ignored (an unknown id is refused, not shrugged off).
 *
 * Partial output on cancellation follows the product's ESTABLISHED rule, not a
 * new one. `lib/desktop/local-models/codevalancheDesktopLocalAiStreaming.ts` returns
 * `{ ok: false, text: <partial preserved>, error: "Local AI stream aborted" }`;
 * `lib/ai/textModelPartialOutputError.ts` documents that "Aborted streams …
 * are likewise never retried"; `lib/ai/providers/retryPolicy.ts` maps the
 * `aborted` failure class to `{ retry: false, maxRetries: 0, delayMs: 0 }`.
 * So: tokens already delivered STAY delivered, and the terminal frame is a
 * `retryable:false` envelope — the wire spelling of "never retried". That frame
 * is graded by the REAL contract reader `readEngineHostFailureEnvelope`, and
 * the whole cancelled stream is replayed through the REAL product parser
 * `parseCodevalancheDesktopLocalAiStreamingResponse` to prove the established
 * `{ ok:false, text:<partial>, error }` shape comes out the other end.
 *
 * The build is assumed done beforehand (`cargo build --release` in
 * desktop/native/rust/engine-host). If the binaries are absent the suite skips
 * EXPLICITLY with the build recipe in the skip reason — never silently.
 */

import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import http from "node:http"
import { createServer } from "node:net"
import path from "node:path"
import { promisify } from "node:util"
import { after, before, test } from "node:test"

import { readEngineHostFailureEnvelope } from "../../lib/ai/engineHostContract.ts"
import { parseCodevalancheDesktopLocalAiStreamingResponse } from "../../lib/desktop/local-models/codevalancheDesktopLocalAiStreaming.ts"

const execFileAsync = promisify(execFile)

const rustWorkspaceDir = path.join(process.cwd(), "desktop", "native", "rust", "engine-host")
const releaseDir = path.join(rustWorkspaceDir, "target", "release")
/** Cargo emits a bare name everywhere except Windows. */
const EXE = process.platform === "win32" ? ".exe" : ""
const hostExe = process.env.CODEVALANCHE_RUST_ENGINE_HOST_EXE ?? path.join(releaseDir, `codevalanche-engine-host${EXE}`)
const fakeEngineExe = process.env.CODEVALANCHE_RUST_FAKE_ENGINE_EXE ?? path.join(releaseDir, `fake-engine${EXE}`)

const missingBinaries = [hostExe, fakeEngineExe].filter((exe) => !existsSync(exe))
const rustHostUnavailable: string | false = missingBinaries.length > 0
  ? `SKIPPED EXPLICITLY (not silently): Rust engine-host binaries absent: ${missingBinaries.join(", ")}. ` +
    `Build them first with "cargo build --release" in ${rustWorkspaceDir}, ` +
    "or point CODEVALANCHE_RUST_ENGINE_HOST_EXE / CODEVALANCHE_RUST_FAKE_ENGINE_EXE at built binaries."
  : false

const MODEL = "streaming-cancel-model"
/** Tokens the engine is told to emit, and the wall gap between them. */
const TOKEN_COUNT = 12
const TOKEN_INTERVAL_MS = 60
/** The full generation therefore occupies roughly this much wall time. */
const GENERATION_MS = TOKEN_COUNT * TOKEN_INTERVAL_MS

let host: ChildProcess | null = null
let hostPort = 0
let startupRaw: Record<string, unknown> = {}
let authToken = ""
/** Backing-engine pids the host published at startup: the orphan watch list. */
let backingPids: number[] = []

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      if (address && typeof address === "object") {
        const port = address.port
        probe.close(() => resolve(port))
      } else {
        probe.close(() => reject(new Error("port probe returned no address")))
      }
    })
  })
}

function firstStdoutLine(child: ChildProcess, label: string, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let buffer = ""
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`${label}: no stdout line within ${timeoutMs}ms; buffer=${JSON.stringify(buffer)}`))
    }, timeoutMs)
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return
      buffer += chunk.toString("utf8")
      const newline = buffer.indexOf("\n")
      if (newline >= 0) {
        settled = true
        clearTimeout(timer)
        resolve(buffer.slice(0, newline).trim())
      }
    })
    child.on("exit", (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(`${label}: process exited early with code ${code}`))
    })
  })
}

type TimedChunk = { readonly at: number; readonly text: string }
type TimedResponse = {
  readonly status: number
  readonly contentType: string
  readonly chunks: readonly TimedChunk[]
  readonly body: string
  readonly total: number
  /** Wall ms from request start to the FIRST body byte. */
  readonly firstByteMs: number
  /** Wall ms from request start to the LAST body byte. */
  readonly lastByteMs: number
}

/**
 * One chat request whose every socket read is timestamped.
 *
 * `agent: false` gives each request its own connection, so no pooled-socket
 * reuse can shift an arrival time and make the measurement lie. A hard timeout
 * is mandatory: a test that HANGS is not a red, it is a wedged runner.
 */
function timedChat(body: unknown, timeoutMs = 30_000, onFirstChunk?: () => void): Promise<TimedResponse> {
  return new Promise<TimedResponse>((resolve, reject) => {
    const startedAt = Date.now()
    const chunks: TimedChunk[] = []
    let notified = false
    const request = http.request(
      {
        host: "127.0.0.1",
        port: hostPort,
        path: "/v1/chat/completions",
        method: "POST",
        agent: false,
        headers: { "content-type": "application/json", authorization: `Bearer ${authToken}` },
      },
      (response) => {
        response.on("data", (chunk: Buffer) => {
          chunks.push({ at: Date.now() - startedAt, text: chunk.toString("utf8") })
          if (!notified) {
            notified = true
            onFirstChunk?.()
          }
        })
        response.on("end", () => {
          clearTimeout(timer)
          resolve({
            status: response.statusCode ?? 0,
            contentType: response.headers["content-type"] ?? "",
            chunks,
            body: chunks.map((chunk) => chunk.text).join(""),
            total: Date.now() - startedAt,
            firstByteMs: chunks.length > 0 ? chunks[0]!.at : Number.NaN,
            lastByteMs: chunks.length > 0 ? chunks[chunks.length - 1]!.at : Number.NaN,
          })
        })
        response.on("error", (error) => { clearTimeout(timer); reject(error) })
      },
    )
    const timer = setTimeout(() => {
      request.destroy(new Error(`chat request exceeded ${timeoutMs}ms (received ${chunks.length} chunks)`))
    }, timeoutMs)
    request.on("error", (error) => { clearTimeout(timer); reject(error) })
    request.end(JSON.stringify(body))
  })
}

function chatBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: MODEL,
    stream: true,
    messages: [{ role: "user", content: "hello" }],
    ...overrides,
  }
}

async function postJson(routePath: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:${hostPort}${routePath}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${authToken}` },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new Error(`${routePath} did not answer JSON: ${JSON.stringify(text)}`)
  }
  return { status: response.status, json }
}

/** SSE `data:` payloads of a response body, terminal `[DONE]` excluded. */
function dataFrames(body: string): string[] {
  return body
    .split(/\n\n/u)
    .map((frame) => frame.trim())
    .filter((frame) => frame.startsWith("data: "))
    .map((frame) => frame.slice("data: ".length))
}

function contentTokens(body: string): string[] {
  return dataFrames(body)
    .filter((payload) => payload !== "[DONE]")
    .map((payload) => {
      try {
        const parsed = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> }
        return parsed.choices?.[0]?.delta?.content ?? ""
      } catch {
        return ""
      }
    })
    .filter((token) => token.length > 0)
}

/**
 * Third-party process inspection: is this pid alive right now? The OS answers,
 * not the host — the whole point is that nothing in the system under test gets
 * to attest to its own cleanliness. `tasklist` on Windows, `ps` elsewhere: two
 * spellings of one question, both external to the host.
 */
async function pidAlive(pid: number): Promise<boolean> {
  if (process.platform === "win32") {
    const { stdout } = await execFileAsync("tasklist", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"])
    return stdout.includes(`"${pid}"`)
  }
  // `ps -p` exits non-zero for a pid that is gone. That IS the answer here, so
  // it is read as "not alive" rather than propagated as a harness failure.
  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "pid="])
    return stdout.trim().length > 0
  } catch {
    return false
  }
}

/** Every live pid of an image name, per the OS. */
async function pidsOfImage(image: string): Promise<number[]> {
  if (process.platform === "win32") {
    const { stdout } = await execFileAsync("tasklist", ["/FI", `IMAGENAME eq ${image}`, "/NH", "/FO", "CSV"])
    return [...stdout.matchAll(/^"[^"]+","(\d+)"/gmu)].map((match) => Number(match[1]))
  }
  // `pgrep -x` matches the executable name exactly and exits 1 when nothing
  // matches -- "none", not a failure, and the empty sweep this test wants.
  try {
    const { stdout } = await execFileAsync("pgrep", ["-x", image])
    return stdout.split("\n").map((line) => Number(line.trim())).filter((pid) => Number.isInteger(pid) && pid > 0)
  } catch {
    return []
  }
}

before(async () => {
  if (rustHostUnavailable) return
  hostPort = await freePort()
  const engineArgs = [
    "--port", "{port}",
    "--model", MODEL,
    "--token-count", String(TOKEN_COUNT),
    "--token-interval-ms", String(TOKEN_INTERVAL_MS),
  ]
  host = spawn(hostExe, [
    "--port", String(hostPort),
    "--engine-name", "codevalanche-engine-host",
    "--spawn-engine-exe", fakeEngineExe,
    ...engineArgs.flatMap((value) => ["--spawn-engine-arg", value]),
  ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
  startupRaw = JSON.parse(await firstStdoutLine(host, "codevalanche-engine-host", 30_000)) as Record<string, unknown>
  authToken = startupRaw.authToken as string
  assert.equal(typeof authToken, "string", "startup line must publish the auth token")
  const engines = (startupRaw.backingEngines ?? []) as Array<{ pid: number }>
  backingPids = engines.map((engine) => engine.pid)
  assert.ok(backingPids.length > 0, `startup line must publish backing engine pids: ${JSON.stringify(startupRaw)}`)
})

after(async () => {
  if (host && host.exitCode === null && authToken) {
    try {
      await fetch(`http://127.0.0.1:${hostPort}/shutdown`, {
        method: "POST",
        headers: { authorization: `Bearer ${authToken}` },
      })
    } catch {
      // Host already gone; the kill below is the backstop.
    }
  }
  host?.kill()
})

test("streamed tokens arrive INCREMENTALLY — proven by inter-token timing against a buffered control", { skip: rustHostUnavailable }, async () => {
  const streamed = await timedChat(chatBody())
  assert.equal(streamed.status, 200)
  assert.match(streamed.contentType, /text\/event-stream/u)
  assert.equal(contentTokens(streamed.body).length, TOKEN_COUNT, "the whole generation must still arrive")

  // The control: the SAME host, the SAME engine, comparable wall time, but a
  // buffered reply. If the measurement apparatus could not tell the two apart,
  // the streaming assertion below would be vacuous.
  const buffered = await timedChat(chatBody({
    stream: false,
    messages: [{ role: "user", content: `hello SLOW_REPLY_MS_${GENERATION_MS}` }],
  }))
  assert.equal(buffered.status, 200)

  const streamedRatio = streamed.firstByteMs / streamed.lastByteMs
  const bufferedRatio = buffered.firstByteMs / buffered.lastByteMs
  console.log(
    `streamed: first byte ${streamed.firstByteMs}ms, last byte ${streamed.lastByteMs}ms, ` +
    `${streamed.chunks.length} socket reads, ratio ${streamedRatio.toFixed(3)}`,
  )
  console.log(
    `buffered control: first byte ${buffered.firstByteMs}ms, last byte ${buffered.lastByteMs}ms, ` +
    `${buffered.chunks.length} socket reads, ratio ${bufferedRatio.toFixed(3)}`,
  )

  // A buffered reply's first byte IS effectively its last byte.
  assert.ok(
    bufferedRatio > 0.8,
    `control must show the buffered shape (first byte late); got ratio ${bufferedRatio.toFixed(3)}`,
  )
  // A streamed reply's first token must land at a small fraction of its own
  // completion time. This is what fails on a buffered host.
  assert.ok(
    streamedRatio < 0.5,
    `streaming must deliver the first token materially before the last; ` +
    `first ${streamed.firstByteMs}ms vs last ${streamed.lastByteMs}ms (ratio ${streamedRatio.toFixed(3)})`,
  )
  assert.ok(
    streamedRatio < bufferedRatio / 2,
    `streamed and buffered must be materially different shapes; ` +
    `streamed ratio ${streamedRatio.toFixed(3)} vs buffered ratio ${bufferedRatio.toFixed(3)}`,
  )

  // Incrementality is also a COUNT fact: tokens landed in many separate socket
  // reads spread across the generation, not one batch.
  const distinctArrivals = new Set(streamed.chunks.map((chunk) => chunk.at)).size
  assert.ok(
    distinctArrivals >= TOKEN_COUNT / 2,
    `tokens must arrive spread over time; only ${distinctArrivals} distinct arrival times ` +
    `across ${streamed.chunks.length} reads`,
  )
  // And the gap between the first and last arrival must cover most of the
  // generation window — a late burst would fail this even with many reads.
  assert.ok(
    streamed.lastByteMs - streamed.firstByteMs > GENERATION_MS / 2,
    `arrivals must span the generation; spanned ${streamed.lastByteMs - streamed.firstByteMs}ms ` +
    `of a ~${GENERATION_MS}ms generation`,
  )
})

test("cancellation STOPS THE WORK: the stream is cut short and the slot is immediately reusable", { skip: rustHostUnavailable }, async () => {
  // A normal, uncancelled run first: the control for "how fast does a request
  // get its first token when the engine is free".
  const control = await timedChat(chatBody({ requestId: "effect-control" }))
  assert.equal(contentTokens(control.body).length, TOKEN_COUNT)
  const controlFirstTokenMs = control.firstByteMs

  // Now cancel one mid-flight, as soon as the first token proves it is running.
  const requestId = "effect-cancelled"
  let cancelResult: { status: number; json: Record<string, unknown> } | null = null
  const cancelledRun = await timedChat(chatBody({ requestId }), 30_000, () => {
    void postJson("/cancel", { requestId }).then((result) => { cancelResult = result })
  })
  assert.notEqual(cancelResult, null, "the cancel must have been issued")
  const issued = cancelResult as unknown as { status: number; json: Record<string, unknown> }
  assert.equal(issued.status, 200, `cancel refused: ${JSON.stringify(issued.json)}`)
  assert.equal(issued.json.state, "cancelling")

  const cancelledTokens = contentTokens(cancelledRun.body)
  console.log(
    `cancelled run: ${cancelledTokens.length}/${TOKEN_COUNT} tokens, ended at ${cancelledRun.total}ms ` +
    `(uncancelled generation is ~${GENERATION_MS}ms)`,
  )
  // EFFECT, not API: strictly fewer tokens, and the response ended well before
  // the generation would have finished on its own.
  assert.ok(
    cancelledTokens.length < TOKEN_COUNT,
    `cancellation must cut the stream short; got all ${cancelledTokens.length} tokens`,
  )
  assert.ok(
    cancelledRun.total < GENERATION_MS,
    `a cancelled run must end before the full generation (${GENERATION_MS}ms); took ${cancelledRun.total}ms`,
  )

  // Partial output follows the product's established rule: what was delivered
  // STAYS delivered, and the terminal frame names the cancellation.
  const frames = dataFrames(cancelledRun.body)
  assert.ok(!frames.includes("[DONE]"), "a cancelled stream must not claim a normal completion")
  const terminal = JSON.parse(frames[frames.length - 1]!) as Record<string, unknown>
  const envelope = readEngineHostFailureEnvelope(terminal)
  assert.notEqual(envelope, null, `contract rejected the cancellation envelope: ${JSON.stringify(terminal)}`)
  assert.equal(envelope?.error, "request_cancelled")
  assert.equal(envelope?.retryable, false, "an aborted stream is never retried (lib/ai/providers/retryPolicy.ts)")
  assert.equal(envelope?.retryAfterMs, null)
  assert.ok(cancelledTokens.length > 0, "tokens delivered before the cancel must be preserved, not retracted")

  // THE SLOT IS BACK AND THE CHILD STOPPED. The fake engine serves strictly
  // one request at a time, so the follow-up's first-token latency decides
  // between the two hypotheses:
  //   - the child stopped  -> the follow-up starts almost at once;
  //   - the child kept generating the cancelled answer to term -> the follow-up
  //     is blocked for the whole REMAINING generation first.
  // Both bounds come from this same run, so the test carries its own control.
  const remainingGenerationMs = (TOKEN_COUNT - cancelledTokens.length) * TOKEN_INTERVAL_MS
  const keptProducingMs = controlFirstTokenMs + remainingGenerationMs
  const followUp = await timedChat(chatBody({ requestId: "effect-follow-up" }))
  console.log(
    `follow-up after cancel: first token ${followUp.firstByteMs}ms; ` +
    `free-slot control ${controlFirstTokenMs}ms, "child kept producing" would be ~${keptProducingMs}ms`,
  )
  assert.equal(contentTokens(followUp.body).length, TOKEN_COUNT, "the reused slot must serve a full generation")
  // Strictly nearer the "stopped" hypothesis than the "kept producing" one.
  // The gap that remains above the free-slot control is the engine noticing:
  // the closed socket only surfaces on its NEXT write, and the OS send buffer
  // absorbs a write or two first, so detection costs a small number of token
  // intervals rather than zero. That is a real, bounded cost, not an assertion
  // that cancellation is instantaneous.
  assert.ok(
    followUp.firstByteMs < (controlFirstTokenMs + keptProducingMs) / 2,
    `the child must have stopped producing: follow-up first token ${followUp.firstByteMs}ms, ` +
    `midpoint between free-slot (${controlFirstTokenMs}ms) and kept-producing (${keptProducingMs}ms) ` +
    `is ${(controlFirstTokenMs + keptProducingMs) / 2}ms`,
  )
  assert.ok(
    remainingGenerationMs > TOKEN_INTERVAL_MS * 4,
    `the two hypotheses must be far enough apart to discriminate; only ${remainingGenerationMs}ms of generation remained`,
  )
})

test("race: cancelling an ALREADY FINISHED request is refused typed, not accepted into a no-op", { skip: rustHostUnavailable }, async () => {
  const requestId = "race-already-finished"
  const completed = await timedChat(chatBody({ requestId }))
  assert.equal(contentTokens(completed.body).length, TOKEN_COUNT, "this run must complete normally first")
  assert.ok(dataFrames(completed.body).includes("[DONE]"))

  const late = await postJson("/cancel", { requestId })
  assert.equal(late.status, 409)
  const envelope = readEngineHostFailureEnvelope(late.json)
  assert.notEqual(envelope, null, `contract rejected the refusal: ${JSON.stringify(late.json)}`)
  assert.equal(envelope?.error, "cancel_request_already_finished")
  assert.equal(envelope?.retryable, false)

  // And it must stay distinguishable from an id the host never saw — collapsing
  // the two would let a caller believe it stopped something it never started.
  const unknown = await postJson("/cancel", { requestId: "never-issued" })
  assert.equal(unknown.status, 404)
  assert.equal(readEngineHostFailureEnvelope(unknown.json)?.error, "cancel_request_unknown")
})

test("race: cancelling TWICE is idempotent and typed, never a panic and never silently ignored", { skip: rustHostUnavailable }, async () => {
  // The buffered path gives a wide, deterministic window: the engine is busy
  // for a known wall time and the reply cannot be interrupted mid-flight, so
  // both cancels provably land while the request is still in flight.
  const requestId = "race-double-cancel"
  const slowRun = timedChat(chatBody({
    stream: false,
    requestId,
    messages: [{ role: "user", content: "hello SLOW_REPLY_MS_2500" }],
  }))
  // Wait until the host has actually registered the request — an id it has not
  // seen yet is legitimately Unknown, and polling for that is the honest way to
  // remove the start-up race from the measurement.
  let first: { status: number; json: Record<string, unknown> } | null = null
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const result = await postJson("/cancel", { requestId })
    if (result.status !== 404) { first = result; break }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.notEqual(first, null, "the in-flight request must become cancellable")
  const accepted = first as unknown as { status: number; json: Record<string, unknown> }
  assert.equal(accepted.status, 200)
  assert.equal(accepted.json.state, "cancelling", "the first cancel takes effect")

  const second = await postJson("/cancel", { requestId })
  assert.equal(second.status, 200, `second cancel must be acknowledged: ${JSON.stringify(second.json)}`)
  assert.equal(second.json.state, "already_cancelling", "a repeat cancel is idempotent, not a second cancellation")
  const third = await postJson("/cancel", { requestId })
  assert.equal(third.json.state, "already_cancelling", "and it stays defined however often it is repeated")

  const settled = await slowRun
  assert.equal(settled.status, 409, "the cancelled buffered request must not return a normal answer")
  const envelope = readEngineHostFailureEnvelope(JSON.parse(settled.body) as Record<string, unknown>)
  assert.equal(envelope?.error, "request_cancelled")

  // The host is still serving — a panic in a worker would show up here.
  const health = await fetch(`http://127.0.0.1:${hostPort}/health`, { headers: { authorization: `Bearer ${authToken}` } })
  assert.equal(health.status, 200, "the host must survive every cancellation race")
})

test("race: cancelling BEFORE the first token yields a typed, empty-or-near-empty stream", { skip: rustHostUnavailable }, async () => {
  const requestId = "race-before-first-token"
  let cancelState: unknown = null
  const run = timedChat(chatBody({ requestId }))
  // Poll from the instant the request is issued: the claim is registered in
  // well under a millisecond of host-side work, so this lands long before the
  // engine's first token at ~TOKEN_INTERVAL_MS.
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const result = await postJson("/cancel", { requestId })
    if (result.status !== 404) { cancelState = result.json.state; break }
  }
  assert.equal(cancelState, "cancelling", "the in-flight request must be cancellable before its first token")

  const cancelled = await run
  const tokens = contentTokens(cancelled.body)
  console.log(`cancelled before first token: ${tokens.length} tokens, ended at ${cancelled.total}ms`)
  assert.ok(
    tokens.length <= 1,
    `a cancel landing before the first token must not deliver a generation; got ${tokens.length} tokens`,
  )
  const frames = dataFrames(cancelled.body)
  assert.ok(!frames.includes("[DONE]"), "a cancelled stream must never claim a normal completion")
  const envelope = readEngineHostFailureEnvelope(JSON.parse(frames[frames.length - 1]!) as Record<string, unknown>)
  assert.equal(envelope?.error, "request_cancelled")
  assert.equal(envelope?.retryable, false)
})

test("an ACCEPTED cancel and a [DONE] completion can never both happen for one request", { skip: rustHostUnavailable }, async () => {
  // The linearization property over the real socket: fire the cancel at an
  // unpredictable point near the end of each generation and check the two
  // answers agree. `Cancelled` is a promise, so it must never be paired with a
  // normal completion; `AlreadyFinished` must never be paired with a cancelled
  // stream.
  const rounds = 8
  const observed: string[] = []
  for (let round = 0; round < rounds; round += 1) {
    const requestId = `linearization-${round}`
    // Aim at the goodbye frame, sweeping across it so some rounds land before
    // it and some after.
    const fireAtMs = GENERATION_MS - 60 + round * 20
    const run = timedChat(chatBody({ requestId }))
    await new Promise((resolve) => setTimeout(resolve, fireAtMs))
    const cancel = await postJson("/cancel", { requestId })
    const finished = await run
    const frames = dataFrames(finished.body)
    const sawDone = frames.includes("[DONE]")
    const sawCancelEnvelope = frames.some((frame) => frame.includes("request_cancelled"))

    if (cancel.status === 200 && cancel.json.state === "cancelling") {
      observed.push("cancelled")
      assert.ok(
        sawCancelEnvelope && !sawDone,
        `round ${round}: the cancel was ACCEPTED, so the stream must end cancelled — ` +
        `sawDone=${sawDone} sawCancel=${sawCancelEnvelope}`,
      )
    } else if (cancel.status === 409) {
      observed.push("already_finished")
      assert.ok(
        sawDone && !sawCancelEnvelope,
        `round ${round}: the request had already finished, so the stream must be a normal completion — ` +
        `sawDone=${sawDone} sawCancel=${sawCancelEnvelope}`,
      )
    } else {
      assert.fail(`round ${round}: unexpected cancel outcome ${cancel.status} ${JSON.stringify(cancel.json)}`)
    }
  }
  console.log(`linearization sweep over ${rounds} rounds: ${JSON.stringify(observed)}`)
})

test("a duplicate in-flight requestId is refused BEFORE it can occupy a slot", { skip: rustHostUnavailable }, async () => {
  const requestId = "duplicate-handle"
  // The duplicate is fired the moment the first token proves the original is
  // registered and in flight, which leaves the rest of the generation as the
  // window — no sleep-and-hope, and no dependence on how fast the host parses.
  let duplicate: { status: number; envelope: unknown } | null = null
  const running = await timedChat(chatBody({ requestId }), 30_000, () => {
    void fetch(`http://127.0.0.1:${hostPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${authToken}` },
      body: JSON.stringify(chatBody({ stream: false, requestId })),
    }).then(async (response) => {
      duplicate = { status: response.status, envelope: readEngineHostFailureEnvelope(await response.json()) }
    })
  })
  // The original must have been served normally: refusing the duplicate must
  // not disturb the request that legitimately holds the handle.
  assert.equal(contentTokens(running.body).length, TOKEN_COUNT)
  const refused = duplicate as unknown as { status: number; envelope: { error: string; retryable: boolean } | null }
  assert.notEqual(refused, null, "the duplicate attempt must have completed")
  assert.equal(refused.status, 409, "a second live request sharing a cancellation handle must be refused")
  assert.equal(refused.envelope?.error, "chat_request_id_duplicate")
  assert.equal(refused.envelope?.retryable, false)
})

test("a malformed cancellation handle is refused typed, before the request occupies anything", { skip: rustHostUnavailable }, async () => {
  const cases: Array<[unknown, string]> = [
    [7, "chat_request_id_not_string"],
    ["   ", "chat_request_id_empty"],
    ["x".repeat(129), "chat_request_id_too_long"],
  ]
  for (const [requestId, expected] of cases) {
    const response = await fetch(`http://127.0.0.1:${hostPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${authToken}` },
      body: JSON.stringify(chatBody({ stream: false, requestId })),
    })
    assert.equal(response.status, 400, `requestId ${JSON.stringify(requestId)} must be refused`)
    const envelope = readEngineHostFailureEnvelope(await response.json() as Record<string, unknown>)
    assert.equal(envelope?.error, expected)
  }
  // A cancel naming nothing is refused rather than accepted into a no-op.
  const nameless = await postJson("/cancel", {})
  assert.equal(nameless.status, 400)
  assert.equal(readEngineHostFailureEnvelope(nameless.json)?.error, "cancel_request_id_missing")
})

test("/cancel is behind the bearer token, fail-closed", { skip: rustHostUnavailable }, async () => {
  const response = await fetch(`http://127.0.0.1:${hostPort}/cancel`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId: "anything" }),
  })
  assert.equal(response.status, 401, "an unauthenticated caller must not be able to stop someone's work")
  assert.equal(readEngineHostFailureEnvelope(await response.json() as Record<string, unknown>)?.error, "auth_token_missing")
})

test("a cancelled stream is read by the REAL product parser as the established incomplete outcome", { skip: rustHostUnavailable }, async () => {
  // Grading by the product's own reader, not by hand-rolled shape assertions.
  // `parseCodevalancheDesktopLocalAiStreamingResponse` is what the desktop client
  // uses for OpenAI-compatible local engines; the established rule it encodes
  // is `{ ok: false, text: <partial preserved>, error }`.
  const requestId = "product-parser"
  let cancelIssued = false
  const cancelled = await timedChat(chatBody({ requestId }), 30_000, () => {
    cancelIssued = true
    void postJson("/cancel", { requestId })
  })
  assert.ok(cancelIssued)

  const bytes = new TextEncoder().encode(cancelled.body)
  const result = await parseCodevalancheDesktopLocalAiStreamingResponse(
    {
      body: new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(bytes); controller.close() },
      }),
    },
    "openai-compatible-local",
    MODEL,
    false,
    () => null,
  )
  assert.notEqual(result, null, "the product parser must read the cancelled stream")
  assert.equal(result?.ok, false, "a cancelled run is not a success")
  assert.equal(result?.error, "request_cancelled", "the reason must survive to the product layer")
  assert.ok(
    (result?.text.length ?? 0) > 0,
    `partial output must be PRESERVED, matching lib/desktop/local-models/codevalancheDesktopLocalAiStreaming.ts; got ${JSON.stringify(result?.text)}`,
  )
  console.log(`product parser: ok=${result?.ok} error=${JSON.stringify(result?.error)} partial=${JSON.stringify(result?.text)}`)
})

test("the auth token is drawn from the OS CSPRNG — pinned at the SOURCE, and two hosts never share one", { skip: rustHostUnavailable }, async () => {
  // Why this is a SOURCE pin and not an output test: the defect being pinned
  // out was a token derived from std's `RandomState`. Its comment claimed
  // "4 independent 64-bit states", but `RandomState::new()` seeds from the OS
  // once per THREAD and merely increments one key per call after that, so the
  // four segments were related-key SipHash-1-3 outputs of a single seed — and
  // SipHash is a hash-flooding mitigation, not a CSPRNG. SipHash output is
  // statistically indistinguishable from randomness, so no black-box output
  // test can discriminate the two sources. The discriminating fact is WHICH
  // primitive produces the bytes, so that is what this test reads.
  const sources = path.join(rustWorkspaceDir, "codevalanche-engine-host", "src")
  const hostSource = [
    path.join(sources, "main.rs"),
    ...readdirSync(path.join(sources, "main")).filter(name => name.endsWith(".rs")).map(name => path.join(sources, "main", name)),
  ].map(file => readFileSync(file, "utf8")).join("\n")
  // The old primitive is GONE: reintroducing a RandomState/build_hasher token
  // derivation turns this red.
  assert.ok(
    !hostSource.includes("RandomState"),
    "the host must not touch RandomState — the hasher-derived token was the pinned-out defect",
  )
  assert.ok(
    !hostSource.includes("build_hasher"),
    "the host must not derive secrets through a hash builder",
  )
  // The real source is present: CNG's BCryptGenRandom, reached through the one
  // randomness door `os_random_bytes`, which `random_token` must use.
  assert.match(
    hostSource,
    /BCryptGenRandom/u,
    "the OS CSPRNG call must exist in the host source",
  )
  // Both halves of that door are pinned, not just the one this suite happens to
  // run on. `os_random_bytes` is cfg-split -- CNG on Windows, /dev/urandom on
  // Unix -- and a census that only reads the Windows half would let a weak
  // primitive land on macOS unseen, which is exactly the defect this test
  // exists to prevent. Reading both from either platform is the point.
  assert.match(
    hostSource,
    /#\[cfg\(not\(windows\)\)\][\s\S]{0,200}?fn os_random_bytes/u,
    "os_random_bytes must have a non-Windows door, or macOS and Linux have no CSPRNG",
  )
  assert.match(
    hostSource,
    /fn os_random_bytes[\s\S]{0,600}?\/dev\/urandom/u,
    "the non-Windows door must read the kernel CSPRNG at /dev/urandom",
  )
  assert.match(
    hostSource,
    /fn random_token\(\)[\s\S]{0,600}?os_random_bytes/u,
    "random_token must draw its bytes from os_random_bytes, the single randomness door",
  )

  // Cross-process fact, on REAL processes: this suite's host and a second,
  // freshly spawned host must publish distinct well-formed 256-bit tokens. A
  // constant or time-derived token fails here even with the census green.
  assert.match(authToken, /^[0-9a-f]{64}$/u, "the fixture host's token must be 64 lowercase hex chars")
  const secondPort = await freePort()
  const second = spawn(hostExe, [
    "--port", String(secondPort),
    "--engine-name", "csprng-probe",
    // Proxy mode on purpose: no backing engine is spawned, so this probe can
    // never interfere with the orphan sweep that follows this test.
    "--backing-base-url", "http://127.0.0.1:9",
  ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
  try {
    const startup = JSON.parse(await firstStdoutLine(second, "csprng-probe", 30_000)) as Record<string, unknown>
    const secondToken = startup.authToken
    assert.equal(typeof secondToken, "string", "the second host must publish its token")
    assert.match(secondToken as string, /^[0-9a-f]{64}$/u)
    assert.notEqual(secondToken, authToken, "two processes must never share an auth token")
    console.log(`csprng: fixture token ${authToken.slice(0, 8)}…, probe token ${(secondToken as string).slice(0, 8)}… (distinct)`)
  } finally {
    second.kill()
  }
})

test("ZERO ORPHAN PROCESSES: every backing engine the host owned is gone after shutdown", { skip: rustHostUnavailable }, async () => {
  // Cancellation must not have leaked, killed or respawned an engine. The pids
  // the host publishes now are compared with the ones it published at startup.
  const backingResponse = await fetch(`http://127.0.0.1:${hostPort}/backing`, {
    headers: { authorization: `Bearer ${authToken}` },
  })
  assert.equal(backingResponse.status, 200)
  const backing = await backingResponse.json() as { slots: Array<{ pid: number }> }
  const livePids = backing.slots.map((slot) => slot.pid)
  assert.deepEqual(
    livePids, backingPids,
    "cancellation must not respawn an engine — a respawn would leave the previous child to be accounted for",
  )
  for (const pid of livePids) {
    assert.equal(await pidAlive(pid), true, `backing engine ${pid} must still be alive and reusable after cancellations`)
  }

  const beforeShutdown = await pidsOfImage(path.basename(fakeEngineExe))
  assert.ok(livePids.every((pid) => beforeShutdown.includes(pid)), "tasklist must corroborate the host's own pid claims")

  await fetch(`http://127.0.0.1:${hostPort}/shutdown`, { method: "POST", headers: { authorization: `Bearer ${authToken}` } })
  // The host reaps BEFORE answering, so by now the children are waited on.
  const exited = await new Promise<boolean>((resolve) => {
    if (host?.exitCode !== null) return resolve(true)
    const timer = setTimeout(() => resolve(false), 10_000)
    host?.on("exit", () => { clearTimeout(timer); resolve(true) })
  })
  assert.equal(exited, true, "the host must exit on shutdown")

  for (const pid of livePids) {
    assert.equal(
      await pidAlive(pid), false,
      `ORPHAN: backing engine ${pid} survived the host — process inspection, not assumption`,
    )
  }
  const afterShutdown = await pidsOfImage(path.basename(fakeEngineExe))
  const survivors = livePids.filter((pid) => afterShutdown.includes(pid))
  console.log(`orphan check: host-owned pids ${JSON.stringify(livePids)}, survivors after shutdown ${JSON.stringify(survivors)}`)
  assert.deepEqual(survivors, [], "no engine this host owned may outlive it")
})
