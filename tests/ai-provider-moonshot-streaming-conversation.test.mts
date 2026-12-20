import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheOutboundDispatchPlan } from "../lib/runtime/codevalancheOutboundHttpClient.ts"
import {
  invokeMoonshotChatCompletionsTextModel,
  MoonshotChatCompletionsError,
  MOONSHOT_KIMI_K3_MODEL_ID,
} from "../lib/ai/providers/moonshotChatCompletionsRuntime.ts"
import { moonshotProvider } from "../lib/ai/providers/moonshot.ts"
import { invokeTextModelWithUsage } from "../lib/ai/textModels.ts"
import type { TextModelMessage } from "../lib/ai/textModelMessages.ts"
import {
  createRecordingOutboundDoor,
  decodeDispatchedJson,
  type CodevalancheRecordingOutboundDoor,
} from "./helpers/codevalancheOutboundRecordingDoor.mts"

/**
 * The Kimi route as PRODUCTION actually drives it.
 *
 * `tests/ai-provider-moonshot-multiturn.test.mts` proves the transcript reaches
 * the wire with its roles intact. Every one of its turns is BUFFERED, and the
 * one production surface that reaches this route
 * (`app/api/codevalanche-desktop/text-chat/route.ts`) supplies `onTextDelta` and
 * therefore takes the STREAMING branch — a different code path, a different
 * reader, a different terminal-usage envelope, and until this file no
 * multi-turn coverage at all. A route could carry the conversation perfectly
 * when buffered and drop it when streamed, and everything would stay green.
 *
 * Two properties are asserted here that a "streaming" test can hold without
 * either being true:
 *
 *  1. CAUSALITY. Asserting that two deltas arrived proves nothing about
 *     incrementality if the whole body was already sitting in memory when the
 *     first one fired. The gated reader below cannot PRODUCE chunk k until
 *     delta k-1 has been observed, so a runtime that buffers the response and
 *     replays it at the end deadlocks instead of passing.
 *  2. REASONING IS NOT THE ANSWER. Kimi K3 runs at the vendor's
 *     `reasoning_effort` default of "max" and the frozen K2.5 evidence records
 *     `reasoning_content` as the response field, so an answerless-but-reasoning
 *     turn is a shape to expect. It must never render as a blank answer, must
 *     never render as the reasoning, and must not be reported as an invalidity
 *     — that last misattribution was measured on another provider today.
 *
 * No live Moonshot call is made anywhere in this file.
 */

function withMoonshotKey<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.MOONSHOT_API_KEY
  process.env.MOONSHOT_API_KEY = "hermetic-streaming-key"
  return run().finally(() => {
    if (previous === undefined) delete process.env.MOONSHOT_API_KEY
    else process.env.MOONSHOT_API_KEY = previous
  })
}

function sse(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

/**
 * A response body that yields chunk `k` only once `gate[k]` has been opened.
 *
 * This is the whole causality mechanism. The chunks are never all available:
 * `read()` for a gated chunk parks on a promise that only the delta observer
 * resolves. A collapse-to-one-final-delta implementation never calls the
 * observer until the body is exhausted, so it never opens the gate, so the body
 * is never exhausted — the test times out rather than passing. That is the
 * structural difference from asserting `deltas.length === 2` against a body
 * that was fully materialized before the call.
 */
function gatedStreamResponse(
  chunks: ReadonlyArray<{ readonly data: string; readonly gate?: Promise<void> }>,
) {
  const encoder = new TextEncoder()
  const produced: number[] = []
  const response = {
    ok: true,
    status: 200,
    body: {
      getReader() {
        let index = 0
        return {
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined }
            const chunk = chunks[index++]!
            if (chunk.gate) await chunk.gate
            produced.push(index - 1)
            return { done: false, value: encoder.encode(chunk.data) }
          },
          releaseLock() {},
          async cancel() {},
        }
      },
    },
    async text() {
      return ""
    },
  } as unknown as Response
  return { produced, response }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

function readDispatchedMessages(
  plan: CodevalancheOutboundDispatchPlan,
): Array<{ role: string; content: string }> {
  const body = decodeDispatchedJson(plan)
  assert.ok(Array.isArray(body.messages), "the dispatched body must carry a messages array")
  return body.messages as Array<{ role: string; content: string }>
}

async function withRecordedMoonshotTransport<T>(
  door: CodevalancheRecordingOutboundDoor,
  run: () => Promise<T>,
): Promise<T> {
  const original = moonshotProvider.invokeText
  assert.equal(
    original,
    invokeMoonshotChatCompletionsTextModel,
    "the registry must hand invokeTextModelWithUsage the runtime this test exercises",
  )
  ;(moonshotProvider as { invokeText: unknown }).invokeText = (
    options: Parameters<typeof invokeMoonshotChatCompletionsTextModel>[0],
  ) => invokeMoonshotChatCompletionsTextModel(options, {
    outboundFetch: door.outboundFetch as never,
  })
  try {
    return await run()
  } finally {
    ;(moonshotProvider as { invokeText: unknown }).invokeText = original
  }
}

test("a streamed Kimi turn delivers its deltas CAUSALLY, not as one replay at the end", async () => {
  const secondChunk = deferred()
  const thirdChunk = deferred()
  const terminalChunk = deferred()
  const { produced, response } = gatedStreamResponse([
    { data: sse({ id: "chatcmpl_causal", model: "kimi-k3", choices: [{ delta: { content: "Bun" } }] }) },
    { data: sse({ choices: [{ delta: { content: "a " } }] }), gate: secondChunk.promise },
    { data: sse({ choices: [{ delta: { content: "ziua." } }] }), gate: thirdChunk.promise },
    {
      data: sse({ usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 } }),
      gate: terminalChunk.promise,
    },
    { data: "data: [DONE]\n\n", gate: terminalChunk.promise },
  ])

  // Each observation opens the NEXT chunk's gate. The observer therefore has to
  // run between chunks, which is the definition of incremental delivery, and
  // the record below is a measurement of the interleaving rather than a count.
  const timeline: string[] = []
  const deltas: string[] = []
  const gates = [secondChunk, thirdChunk, terminalChunk]
  const onTextDelta = (delta: string) => {
    deltas.push(delta)
    timeline.push(`delta:${deltas.length}@produced=${produced.length}`)
    gates[deltas.length - 1]?.resolve()
  }

  const result = await withMoonshotKey(() => invokeMoonshotChatCompletionsTextModel(
    { modelId: MOONSHOT_KIMI_K3_MODEL_ID, prompt: "Salut?", onTextDelta },
    { outboundFetch: async () => response },
  ))

  assert.deepEqual(deltas, ["Bun", "a ", "ziua."], "three separate deliveries, in wire order")
  assert.equal(result.text, "Buna ziua.")

  // The load-bearing assertion: delivery 1 happened while only ONE chunk had
  // been produced, i.e. strictly before the last chunk existed. A runtime that
  // collapses the stream reports `produced=5` on every line here.
  assert.deepEqual(timeline, [
    "delta:1@produced=1",
    "delta:2@produced=2",
    "delta:3@produced=3",
  ])
  assert.equal(produced.length, 5, "the terminal usage frame and [DONE] still had to be read")
  assert.equal(result.usage.totalTokens, 13)
})

test("a STREAMED three-turn exchange carries the whole conversation, roles and order intact", async () => {
  const SYSTEM = "You are Codevalanche's conversational assistant inside Studio."
  const USER_TURNS = [
    "Which file owns the streamed Moonshot request?",
    "Does the stream carry the earlier turns?",
    "And is the system prompt still first?",
  ] as const
  const REPLY_PIECES = [
    ["moonshotChat", "CompletionsRuntime.ts owns it."],
    ["Yes, Kimi is ", "stateless, so every turn ships."],
    ["Yes, system ", "stays message zero."],
  ] as const

  // A REAL Response over a REAL ReadableStream, enqueued frame by frame, so the
  // production outbound door and the production SSE reader both run unmodified.
  const door = createRecordingOutboundDoor((_plan, index) => {
    const pieces = REPLY_PIECES[index]!
    const frames = [
      sse({ id: `chatcmpl_stream_${index}`, model: "kimi-k3", choices: [{ delta: { content: pieces[0] } }] }),
      sse({ choices: [{ delta: { content: pieces[1] } }] }),
      sse({ usage: { prompt_tokens: 20 + index, completion_tokens: 5, total_tokens: 25 + index } }),
      "data: [DONE]\n\n",
    ]
    const encoder = new TextEncoder()
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const frame of frames) controller.enqueue(encoder.encode(frame))
          controller.close()
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    )
  })

  // The transcript grows from what the STREAM actually produced: each assistant
  // turn is the concatenation the reader returned, never a literal this file
  // could have supplied without a round trip.
  const transcript: TextModelMessage[] = []
  const deliveriesPerTurn: number[] = []
  await withMoonshotKey(() => withRecordedMoonshotTransport(door, async () => {
    for (const userTurn of USER_TURNS) {
      transcript.push({ role: "user", content: userTurn })
      let deliveries = 0
      const result = await invokeTextModelWithUsage({
        modelId: MOONSHOT_KIMI_K3_MODEL_ID,
        prompt: [...transcript],
        systemInstruction: SYSTEM,
        responseFormat: "text",
        onTextDelta: () => {
          deliveries += 1
        },
      })
      deliveriesPerTurn.push(deliveries)
      transcript.push({ role: "assistant", content: result.text })
    }
  }))

  assert.equal(door.plans.length, 3, "each turn is exactly one request; Kimi keeps no state")
  assert.deepEqual(deliveriesPerTurn, [2, 2, 2], "every turn streamed, none collapsed to one chunk")
  assert.deepEqual(
    transcript.filter((message) => message.role === "assistant").map((message) => message.content),
    REPLY_PIECES.map((pieces) => pieces.join("")),
    "the streamed answers are what advanced the conversation",
  )

  // Every dispatched request had `stream: true`, so the transcript assertions
  // below are about the streaming branch and not a buffered fallback.
  for (const plan of door.plans) {
    assert.equal(decodeDispatchedJson(plan).stream, true)
  }

  const wire = readDispatchedMessages(door.plans[2]!)
  const sent = transcript.slice(0, 5)
  assert.equal(wire.length, sent.length + 1, `expected system + 5 turns, saw ${JSON.stringify(wire)}`)
  assert.deepEqual(wire[0], { role: "system", content: SYSTEM })
  assert.deepEqual(
    wire.slice(1),
    sent.map((message) => ({ role: message.role, content: message.content })),
    "turn i of the conversation must be message i+1 on the wire, with ITS role and ITS text",
  )
  assert.deepEqual(
    wire.filter((message) => message.role === "assistant").map((message) => message.content),
    [REPLY_PIECES[0]!.join(""), REPLY_PIECES[1]!.join("")],
    "both earlier streamed answers stay attributed to the model",
  )
})

test("a streamed turn that reports no usage keeps every count ABSENT, never zero", async () => {
  const { response } = gatedStreamResponse([
    { data: sse({ id: "chatcmpl_no_usage", model: "kimi-k3", choices: [{ delta: { content: "Salut." } }] }) },
    { data: "data: [DONE]\n\n" },
  ])
  const result = await withMoonshotKey(() => invokeMoonshotChatCompletionsTextModel(
    { modelId: MOONSHOT_KIMI_K3_MODEL_ID, prompt: "Salut?", onTextDelta: () => {} },
    { outboundFetch: async () => response },
  ))
  assert.equal(result.text, "Salut.")
  // Absent is a different fact from zero: a zero would be ledgered as a free
  // turn, which is a claim this wire never made.
  assert.equal(result.usage.inputTokens, null)
  assert.equal(result.usage.outputTokens, null)
  assert.equal(result.usage.totalTokens, null)
  assert.equal(result.usage.cacheReadInputTokens, null)
  assert.equal(result.usage.providerRequestId, "chatcmpl_no_usage")
})

test("a streamed reasoning-only turn is refused BY ITS OWN NAME, not as an invalid response", async () => {
  const { response } = gatedStreamResponse([
    {
      data: sse({
        id: "chatcmpl_reasoning_only",
        model: "kimi-k3",
        choices: [{ delta: { role: "assistant", reasoning_content: "Let me work through it." } }],
      }),
    },
    { data: sse({ choices: [{ delta: { reasoning_content: " Still working." } }] }) },
    { data: sse({ usage: { prompt_tokens: 12, completion_tokens: 400, total_tokens: 412 } }) },
    { data: "data: [DONE]\n\n" },
  ])
  const deltas: string[] = []
  await withMoonshotKey(async () => {
    await assert.rejects(
      () => invokeMoonshotChatCompletionsTextModel(
        { modelId: MOONSHOT_KIMI_K3_MODEL_ID, prompt: "Salut?", onTextDelta: (d) => void deltas.push(d) },
        { outboundFetch: async () => response },
      ),
      (error: unknown) => {
        assert.ok(error instanceof MoonshotChatCompletionsError)
        assert.equal(error.code, "moonshot_reasoning_only_response")
        // The refusal names the condition and does NOT quote the reasoning: a
        // message that leaked it would display chain-of-thought by the back
        // door, which is the thing this route has always refused to do.
        assert.ok(!error.message.includes("Let me work through it."))
        assert.ok(!error.message.includes("Still working."))
        return true
      },
    )
  })
  // Nothing reached the answer channel, and nothing rendered blank: the caller
  // got a typed refusal instead of an empty turn on a 400-token generation.
  assert.deepEqual(deltas, [])
})

test("a buffered reasoning-only turn earns the same typed refusal", async () => {
  const outboundFetch = async () => ({
    ok: true,
    status: 200,
    body: null,
    async text() {
      return JSON.stringify({
        id: "chatcmpl_buffered_reasoning",
        model: "kimi-k3",
        choices: [{ message: { content: "", reasoning_content: "a full private derivation" } }],
        usage: { prompt_tokens: 12, completion_tokens: 400, total_tokens: 412 },
      })
    },
  }) as unknown as Response
  await withMoonshotKey(async () => {
    await assert.rejects(
      () => invokeMoonshotChatCompletionsTextModel(
        { modelId: MOONSHOT_KIMI_K3_MODEL_ID, prompt: "Salut?" },
        { outboundFetch },
      ),
      (error: unknown) => {
        assert.ok(error instanceof MoonshotChatCompletionsError)
        assert.equal(error.code, "moonshot_reasoning_only_response")
        assert.ok(!error.message.includes("a full private derivation"))
        return true
      },
    )
  })
})

test("reasoning that is blank, or not text at all, cannot buy the reasoning-only code", async () => {
  // Both halves of the fail-closed direction. The code ASSERTS the model
  // reasoned; whitespace does not substantiate that, and neither does a wire
  // shape this route cannot read. Each falls back to the weaker but still-true
  // claim rather than upgrading a nothing into an assertion.
  const cases = [
    { label: "whitespace", reasoning: "   \n  " },
    { label: "non-string", reasoning: { thoughts: ["not text"] } },
  ] as const
  for (const testCase of cases) {
    const outboundFetch = async () => ({
      ok: true,
      status: 200,
      body: null,
      async text() {
        return JSON.stringify({
          id: `chatcmpl_${testCase.label}`,
          model: "kimi-k3",
          choices: [{ message: { content: "", reasoning_content: testCase.reasoning } }],
        })
      },
    }) as unknown as Response
    await withMoonshotKey(async () => {
      await assert.rejects(
        () => invokeMoonshotChatCompletionsTextModel(
          { modelId: MOONSHOT_KIMI_K3_MODEL_ID, prompt: "Salut?" },
          { outboundFetch },
        ),
        (error: unknown) => {
          assert.ok(error instanceof MoonshotChatCompletionsError)
          assert.equal(
            error.code,
            "moonshot_response_invalid",
            `${testCase.label} reasoning must not substantiate a reasoning-only claim`,
          )
          return true
        },
      )
    })
  }
})

test("a turn carrying BOTH reasoning and an answer publishes only the answer", async () => {
  const { response } = gatedStreamResponse([
    {
      data: sse({
        id: "chatcmpl_both",
        model: "kimi-k3",
        choices: [{ delta: { role: "assistant", reasoning_content: "private chain of thought" } }],
      }),
    },
    { data: sse({ choices: [{ delta: { content: "Raspunsul este 4." } }] }) },
    { data: sse({ usage: { prompt_tokens: 12, completion_tokens: 40, total_tokens: 52 } }) },
    { data: "data: [DONE]\n\n" },
  ])
  const deltas: string[] = []
  const result = await withMoonshotKey(() => invokeMoonshotChatCompletionsTextModel(
    { modelId: MOONSHOT_KIMI_K3_MODEL_ID, prompt: "Cat fac 2+2?", onTextDelta: (d) => void deltas.push(d) },
    { outboundFetch: async () => response },
  ))
  assert.equal(result.text, "Raspunsul este 4.")
  assert.deepEqual(deltas, ["Raspunsul este 4."], "the reasoning frame produced no delivery")
  assert.ok(!JSON.stringify(result).includes("private chain of thought"))
})
