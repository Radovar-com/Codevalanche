/**
 * Is the local engine's stream INCREMENTAL, or does the pipeline collapse it?
 *
 * WHY A SEPARATE FILE, AND WHAT IT DISCRIMINATES THAT THE OTHERS CANNOT.
 *
 * `codevalanche-desktop-local-ai-invocation.test.mts` already asserts that streamed
 * deltas arrive in order and that their concatenation is the answer. It cannot
 * see a collapse, and this is not a criticism of it — it is a property of its
 * fixture. `codevalancheLocalStreamFetch` builds the whole NDJSON body as ONE string,
 * enqueues it in a single `controller.enqueue`, and closes. Every frame is
 * therefore already in the reader before the first `read()` resolves. A pipeline
 * that awaited the full body, buffered to completion, and only then replayed the
 * frames through `onDelta` would produce byte-identical deltas in identical
 * order and pass every assertion in that file. The defect the board describes —
 * "what is UNVERIFIED is whether a USER sees text appear progressively" — is
 * exactly the defect that fixture is blind to.
 *
 * `codevalanche-desktop-local-model-streaming-parity.test.mts` does discriminate, and
 * it does so over the real HTTP process boundary with a timing assertion
 * (deltas must be spread over at least one inter-chunk delay). This file adds
 * the one proof that a wall-clock spread still cannot give: a CAUSAL one.
 *
 * THE CAUSAL ORACLE. The producer here enqueues chunk 1 and then REFUSES to
 * enqueue anything further until `onDelta` has been called with chunk 1's text.
 * If the pipeline buffers the response to completion before publishing anything,
 * the producer is never released, the stream never ends, and the invocation
 * never settles. That is a deadlock, so every test here is fenced with a
 * deadline that turns the deadlock into a named FAILURE rather than a hang.
 * A timing test can be defeated by a slow machine; this one cannot be, because
 * it does not measure time — it measures that the consumer's observation
 * HAPPENED BEFORE the producer's later writes existed.
 *
 * Both wire dialects are covered. `creator-local` is the managed engine's
 * NDJSON wire; `llama-server` is the OpenAI-compatible SSE wire of the
 * self-managed llama.cpp host. A collapse in either is a user-visible
 * regression, and they run through different branches of the line parser.
 */
import assert from "node:assert/strict"
import test from "node:test"

import {
  invokeCodevalancheDesktopLocalAiModel,
  type CodevalancheDesktopLocalAiInvocationRequest,
  type CodevalancheDesktopLocalAiProvider,
} from "../../lib/desktop/local-models/codevalancheDesktopLocalAiInvocation.ts"
import { parseCodevalancheDesktopLocalAiStreamingResponse } from "../../lib/desktop/local-models/codevalancheDesktopLocalAiStreaming.ts"

/**
 * How long a genuinely incremental pipeline may take before the deadlock the
 * causal oracle produces is reported as a failure. Generous on purpose: nine
 * lanes share this CPU, and a slow machine must not be mistaken for a collapse.
 * The oracle does not depend on this number being small — a collapsed pipeline
 * never completes at all, so it can only ever be reported by this deadline.
 */
const STREAM_DEADLINE_MS = 10_000

/** The fragments the fake engine generates, one wire frame each. */
const ANSWER_FRAGMENTS = ["Codevalanche", " streams", " one", " fragment", " at", " a time"] as const

type ObservedDelta = {
  readonly text: string
  /**
   * How many fragments the PRODUCER had written when this delta was observed.
   * The whole point of the file: for a real stream the first delta is seen
   * while this is still 1, long before the producer reaches the last fragment.
   */
  readonly producerWritesAtObservation: number
}

/**
 * The three parts of a wire response, because only the middle one can be gated.
 *
 * `prefix` is what the engine emits before any text (the managed engine's
 * `status: "loading"` frame), and `suffix` is the terminal bookkeeping
 * (`finish_reason`, the `done: true` metrics frame, `[DONE]`). Neither produces
 * a text delta, so neither can release a consumer-gated producer — an earlier
 * draft of this file gated them too and deadlocked on its own fixture rather
 * than on the product. Only `gated` carries text, and only `gated` is gated.
 */
type WireResponse = {
  readonly prefix: readonly string[]
  readonly gated: readonly string[]
  readonly suffix: readonly string[]
}

/**
 * A stream that will not run ahead of its consumer.
 *
 * The prefix and the first text fragment are written immediately. Every LATER
 * text fragment waits for `release`, which only the consumer's own `onDelta`
 * calls. A pipeline that reads the body to completion before publishing
 * therefore never gets a second fragment, the stream never ends, and the
 * invocation never settles — which the deadline below reports as a failure.
 */
function createConsumerGatedStream(
  response: WireResponse,
): {
  readonly body: ReadableStream<Uint8Array>
  readonly release: () => void
  readonly writes: number
} {
  const encoder = new TextEncoder()
  const state = { writes: 0 }
  let releaseNext: (() => void) | null = null
  let released = false
  const waitForRelease = () => new Promise<void>((resolve) => {
    if (released) {
      released = false
      resolve()
      return
    }
    releaseNext = () => {
      releaseNext = null
      resolve()
    }
  })

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (frame: string) => {
        state.writes += 1
        controller.enqueue(encoder.encode(`${frame}\n`))
      }
      for (const frame of response.prefix) write(frame)
      for (let index = 0; index < response.gated.length; index += 1) {
        // Every text frame after the first is gated on the consumer having
        // OBSERVED the previous one. This is the causal edge the oracle rests
        // on: these bytes did not exist when that delta was delivered.
        if (index > 0) await waitForRelease()
        write(response.gated[index]!)
      }
      // The terminal frames are gated on the LAST text delta for the same
      // reason, and for one more: without this wait the producer races ahead
      // and writes them before the consumer observes the final fragment, which
      // makes that one delta indistinguishable from a collapsed delivery.
      await waitForRelease()
      for (const frame of response.suffix) write(frame)
      controller.close()
    },
  })

  return {
    body,
    release() {
      if (releaseNext) releaseNext()
      else released = true
    },
    get writes() {
      return state.writes
    },
  }
}

function countWireFrames(response: WireResponse): number {
  return response.prefix.length + response.gated.length + response.suffix.length
}

function codevalancheLocalResponse(): WireResponse {
  return {
    prefix: [JSON.stringify({ model: "qwen2.5:0.5b", status: "loading", done: false })],
    gated: ANSWER_FRAGMENTS.map((text) => JSON.stringify({
      model: "qwen2.5:0.5b",
      message: { role: "assistant", content: text },
      done: false,
    })),
    suffix: [JSON.stringify({
      model: "qwen2.5:0.5b",
      message: { role: "assistant", content: "" },
      done: true,
      metrics: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
    })],
  }
}

function openAiCompatibleResponse(): WireResponse {
  return {
    prefix: [],
    gated: ANSWER_FRAGMENTS.map((text) => `data: ${JSON.stringify({
      id: "chatcmpl-stream",
      choices: [{ index: 0, delta: { content: text } }],
    })}`),
    suffix: [
      `data: ${JSON.stringify({
        id: "chatcmpl-stream",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
      })}`,
      "data: [DONE]",
    ],
  }
}

/**
 * Turns the causal deadlock into a named failure.
 *
 * Without this every collapse would present as a hung test file, which reads as
 * infrastructure trouble rather than as the product defect it is.
 */
async function withStreamDeadline<T>(label: string, work: Promise<T>): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error(
          `${label}: the stream never completed within ${STREAM_DEADLINE_MS}ms. `
          + "The producer only writes the next fragment once the consumer has OBSERVED the "
          + "previous one, so this is what a pipeline that buffers the response to completion "
          + "before publishing any delta looks like.",
        )), STREAM_DEADLINE_MS)
      }),
    ])
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
  }
}

function buildRequest(provider: CodevalancheDesktopLocalAiProvider): CodevalancheDesktopLocalAiInvocationRequest {
  return {
    provider,
    // Deliberately not the managed engine's own base URL: this file is about
    // the transport's incrementality, and a foreign endpoint needs no lock.
    baseUrl: "http://127.0.0.1:59999",
    modelId: "qwen2.5:0.5b",
    messages: [{ role: "user", content: "stream something" }],
  }
}

function gatedFetch(stream: { readonly body: ReadableStream<Uint8Array> }) {
  return async (_url: string, _init: unknown) => ({
    ok: true,
    body: stream.body,
    json: async () => ({}),
  })
}

// ---------------------------------------------------------------------------
// The causal oracle, at the public invocation door.
// ---------------------------------------------------------------------------

for (const dialect of [
  { provider: "creator-local" as const, response: codevalancheLocalResponse, label: "codevalanche-native NDJSON" },
  { provider: "llama-server" as const, response: openAiCompatibleResponse, label: "OpenAI-compatible SSE" },
]) {
  test(`${dialect.label}: every fragment reaches the caller before the next one is written`, async () => {
    const response = dialect.response()
    const stream = createConsumerGatedStream(response)
    const observed: ObservedDelta[] = []
    let terminalDeltas = 0

    const result = await withStreamDeadline(
      dialect.label,
      invokeCodevalancheDesktopLocalAiModel(
        buildRequest(dialect.provider),
        gatedFetch(stream) as never,
        {
          onDelta(delta) {
            if (delta.done) {
              terminalDeltas += 1
              return
            }
            if (!delta.text) return
            observed.push({ text: delta.text, producerWritesAtObservation: stream.writes })
            // Only now may the engine produce anything further. If this call
            // never happened, the stream would never end.
            stream.release()
          },
        },
      ),
    )

    assert.equal(result.ok, true, `the stream must succeed: ${result.error ?? ""}`)
    assert.equal(
      observed.length,
      ANSWER_FRAGMENTS.length,
      `expected ${ANSWER_FRAGMENTS.length} separate deliveries, got ${observed.length}`,
    )
    assert.deepEqual(
      observed.map((delta) => delta.text),
      [...ANSWER_FRAGMENTS],
      "deltas must arrive in generation order, one fragment per delivery",
    )
    assert.equal(result.text, ANSWER_FRAGMENTS.join(""), "the assembled text must be the whole answer")
    assert.equal(terminalDeltas, 1, "exactly one terminal delta closes the stream")

    // THE DISCRIMINATOR, stated as tightly as the wire allows: when delta i was
    // delivered, the producer had written the prefix plus exactly i+1 text
    // frames and NOTHING else. The later frames did not exist yet, so no
    // buffering pipeline could have produced this reading. A collapse can only
    // ever report the total frame count on every delta.
    const totalFrames = countWireFrames(response)
    for (let index = 0; index < observed.length; index += 1) {
      assert.equal(
        observed[index]!.producerWritesAtObservation,
        response.prefix.length + index + 1,
        `delta ${index} was not delivered while the engine was still generating `
        + `(writes at observation: ${observed[index]!.producerWritesAtObservation}, total frames: ${totalFrames}). `
        + "Equal to the total means the pipeline buffered the response and replayed it.",
      )
    }
    assert.ok(
      observed[0]!.producerWritesAtObservation < totalFrames,
      "the first delta was only observed after the producer had written every frame, "
      + "which is a collapsed stream",
    )
  })
}

// ---------------------------------------------------------------------------
// The same oracle one layer down, with no invocation wrapper in the way, so a
// failure names the transport rather than the seam above it.
// ---------------------------------------------------------------------------

test("the chunked reader publishes a delta before the engine writes its next frame", async () => {
  const response = codevalancheLocalResponse()
  const stream = createConsumerGatedStream(response)
  const observed: ObservedDelta[] = []

  const result = await withStreamDeadline(
    "chunked reader",
    parseCodevalancheDesktopLocalAiStreamingResponse(
      { body: stream.body },
      "creator-local",
      "qwen2.5:0.5b",
      false,
      () => null,
      (delta) => {
        if (delta.done || !delta.text) return
        observed.push({ text: delta.text, producerWritesAtObservation: stream.writes })
        stream.release()
      },
    ),
  )

  assert.ok(result, "the reader must produce a result")
  assert.equal(result.ok, true, `the reader must succeed: ${result.error ?? ""}`)
  assert.equal(observed.length, ANSWER_FRAGMENTS.length)
  assert.equal(
    observed[0]!.producerWritesAtObservation,
    response.prefix.length + 1,
    "the reader buffered beyond the first text frame before publishing its first delta",
  )
})

/**
 * The counter-oracle: proof that the gate above is load-bearing rather than
 * self-satisfying.
 *
 * Here the producer is NOT gated — it writes every frame up front, exactly as
 * `codevalancheLocalStreamFetch` does in the invocation suite. The deltas still
 * arrive in order and still concatenate to the answer, and the causal
 * discriminator still reports that the first delta was observed only after the
 * producer had written everything. That is precisely the reading a collapsed
 * pipeline would produce, which is why a fixture shaped like this one can never
 * be the pin for P2.2.11.
 */
test("an ungated producer is indistinguishable from a collapse, which is why the gate exists", async () => {
  const response = codevalancheLocalResponse()
  const frames = [...response.prefix, ...response.gated, ...response.suffix]
  const encoder = new TextEncoder()
  const writes = { count: 0 }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        writes.count += 1
        controller.enqueue(encoder.encode(`${frame}\n`))
      }
      controller.close()
    },
  })

  const observed: number[] = []
  const result = await parseCodevalancheDesktopLocalAiStreamingResponse(
    { body },
    "creator-local",
    "qwen2.5:0.5b",
    false,
    () => null,
    (delta) => {
      if (delta.done || !delta.text) return
      observed.push(writes.count)
    },
  )

  assert.equal(result?.ok, true)
  assert.equal(observed.length, ANSWER_FRAGMENTS.length, "content assertions still pass")
  assert.equal(
    observed[0],
    frames.length,
    "an all-at-once producer reports the collapsed reading, so content-only assertions "
    + "over such a fixture cannot detect a pipeline that buffers to completion",
  )
})
