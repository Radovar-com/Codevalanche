import assert from "node:assert/strict"
import test from "node:test"

import { readdirSync, readFileSync } from "node:fs"

import { invokeOpenAiNativeTextModel } from "../lib/ai/providers/nativeTextModels.ts"
import {
  extractOpenAiUsage,
  readOpenAiChatCompletionsStream,
} from "../lib/ai/providers/openAiStreaming.ts"
import { TextModelPartialOutputError } from "../lib/ai/textModelPartialOutputError.ts"

test("OpenAI Stop during temperature rejection prevents the compatibility retry on both wires", async () => {
  const previousFetch = globalThis.fetch
  const previousKey = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = "openai-stop-test-key"
  try {
    for (const reasoningEffort of [undefined, "medium"] as const) {
      const controller = new AbortController()
      let calls = 0
      globalThis.fetch = (async () => {
        calls++
        if (calls === 1) return {
          ok: false, status: 400,
          async text() { controller.abort(); return JSON.stringify({ error: { code: "unsupported_value", param: "temperature", message: "Unsupported value: 'temperature'" } }) },
        } as Response
        return Response.json({ output_text: "obsolete", choices: [{ message: { content: "obsolete" } }] })
      }) as typeof fetch
      await assert.rejects(invokeOpenAiNativeTextModel({ modelId: "openai:gpt-5.4", prompt: "Stop before retry.", signal: controller.signal, reasoningEffort }), { name: "AbortError" })
      assert.equal(calls, 1)
    }
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = previousKey
  }
})

test("OpenAI rejects Claude-only reasoning efforts before credential lookup or fetch", async () => {
  const previousKey = process.env.OPENAI_API_KEY
  const previousFetch = globalThis.fetch
  let fetchCalls = 0
  delete process.env.OPENAI_API_KEY
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error("fetch must not run")
  }) as typeof fetch

  try {
    for (const reasoningEffort of ["max", "ultra"] as const) {
      await assert.rejects(
        invokeOpenAiNativeTextModel({
          modelId: "openai:gpt-5.4",
          prompt: "fail closed",
          reasoningEffort,
        }),
        new RegExp(`openai_reasoning_effort_unsupported:${reasoningEffort}`),
      )
    }
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("OPENAI_API_KEY", previousKey)
  }
})

test("OpenAI Chat Completions forwards native deltas and reads final usage", async () => {
  const previousKey = process.env.OPENAI_API_KEY
  const previousFetch = globalThis.fetch
  const observed: string[] = []
  let requestBody: Record<string, unknown> = {}
  process.env.OPENAI_API_KEY = "test-key"
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
    return sseResponse([
      { id: "chatcmpl_1", choices: [{ delta: { content: "cloud " } }] },
      { id: "chatcmpl_1", choices: [{ delta: { content: "stream" } }] },
      {
        id: "chatcmpl_1",
        choices: [],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      },
      "[DONE]",
    ])
  }) as typeof fetch

  try {
    const result = await invokeOpenAiNativeTextModel({
      modelId: "openai:gpt-4o-mini",
      prompt: "stream",
      responseFormat: "text",
      onTextDelta: (delta) => observed.push(delta),
    })
    assert.deepEqual(observed, ["cloud ", "stream"])
    assert.equal(result.text, "cloud stream")
    assert.equal(result.usage.providerRequestId, "chatcmpl_1")
    assert.equal(result.usage.totalTokens, 5)
    assert.equal(requestBody.stream, true)
    assert.deepEqual(requestBody.stream_options, { include_usage: true })
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("OPENAI_API_KEY", previousKey)
  }
})

test("OpenAI-compatible streaming reads terminal usage from the selected choice", async () => {
  const observed: string[] = []
  const result = await readOpenAiChatCompletionsStream(sseResponse([
    {
      id: "chatcmpl_choice_usage",
      choices: [{ index: 0, delta: { reasoning_content: "hidden reasoning" } }],
    },
    {
      id: "chatcmpl_choice_usage",
      choices: [{ index: 0, delta: { content: "visible" } }],
    },
    {
      id: "chatcmpl_choice_usage",
      choices: [{
        index: 0,
        delta: {},
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      }],
    },
    "[DONE]",
  ]), {
    modelId: "compatible:model",
    prompt: "stream",
    onTextDelta: (delta) => observed.push(delta),
  })

  assert.equal(result.text, "visible")
  assert.deepEqual(observed, ["visible"])
  assert.equal(result.usage.inputTokens, 11)
  assert.equal(result.usage.outputTokens, 7)
  assert.equal(result.usage.totalTokens, 18)
  assert.equal(result.usage.source, "provider")
})

test("OpenAI-compatible streaming accepts equivalent top-level and selected-choice usage", async () => {
  const result = await readOpenAiChatCompletionsStream(sseResponse([
    {
      id: "chatcmpl_equivalent_usage",
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      choices: [{
        index: 0,
        delta: { content: "ok" },
        usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
      }],
    },
    "[DONE]",
  ]), {
    modelId: "compatible:model",
    prompt: "stream",
  })

  assert.equal(result.usage.inputTokens, 5)
  assert.equal(result.usage.outputTokens, 3)
  assert.equal(result.usage.totalTokens, 8)
  assert.equal(result.usage.source, "provider")
})

test("OpenAI-compatible streaming prefers canonical top-level usage over choice usage", async () => {
  const result = await readOpenAiChatCompletionsStream(sseResponse([
    {
      id: "chatcmpl_conflicting_usage",
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      choices: [{
        index: 0,
        delta: { content: "ok" },
        usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
      }],
    },
    "[DONE]",
  ]), {
    modelId: "compatible:model",
    prompt: "stream",
  })

  assert.equal(result.usage.inputTokens, 5)
  assert.equal(result.usage.outputTokens, 3)
  assert.equal(result.usage.totalTokens, 8)
  assert.equal(result.usage.source, "provider")
  assert.equal(result.usage.providerRequestId, "chatcmpl_conflicting_usage")
})

test("OpenAI-compatible streaming never consumes usage from an unselected choice", async () => {
  const result = await readOpenAiChatCompletionsStream(sseResponse([
    {
      id: "chatcmpl_unselected_usage",
      choices: [
        { index: 0, delta: { content: "selected" } },
        {
          index: 1,
          delta: {},
          usage: { prompt_tokens: 101, completion_tokens: 202, total_tokens: 303 },
        },
      ],
    },
    "[DONE]",
  ]), {
    modelId: "compatible:model",
    prompt: "stream",
  })

  assert.equal(result.usage.inputTokens, null)
  assert.equal(result.usage.outputTokens, null)
  assert.equal(result.usage.totalTokens, null)
  assert.equal(result.usage.source, "unavailable")
})

test("OpenAI Responses forwards output_text deltas and requires response.completed", async () => {
  const previousKey = process.env.OPENAI_API_KEY
  const previousFetch = globalThis.fetch
  const observed: string[] = []
  let requestBody: Record<string, unknown> = {}
  process.env.OPENAI_API_KEY = "test-key"
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
    return namedSseResponse([
      ["response.output_text.delta", { type: "response.output_text.delta", delta: "reasoned " }],
      ["response.output_text.delta", { type: "response.output_text.delta", delta: "stream" }],
      ["response.completed", {
        type: "response.completed",
        response: {
          id: "resp_1",
          usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
        },
      }],
    ])
  }) as typeof fetch

  try {
    const result = await invokeOpenAiNativeTextModel({
      modelId: "openai:gpt-5.4",
      prompt: "reason",
      responseFormat: "text",
      reasoningEffort: "medium",
      onTextDelta: (delta) => observed.push(delta),
    })
    assert.deepEqual(observed, ["reasoned ", "stream"])
    assert.equal(result.text, "reasoned stream")
    assert.equal(result.usage.providerRequestId, "resp_1")
    assert.equal(result.usage.totalTokens, 7)
    assert.equal(requestBody.stream, true)
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("OPENAI_API_KEY", previousKey)
  }
})

test("OpenAI GPT-5.4 and GPT-5.5 send extra_high as native xhigh without model rewriting", async () => {
  const previousKey = process.env.OPENAI_API_KEY
  const previousFetch = globalThis.fetch
  process.env.OPENAI_API_KEY = "test-key"

  try {
    for (const modelId of ["openai:gpt-5.4", "openai:gpt-5.5"] as const) {
      let requestBody: Record<string, unknown> = {}
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return namedSseResponse([
          ["response.output_text.delta", {
            type: "response.output_text.delta",
            delta: "ok",
          }],
          ["response.completed", {
            type: "response.completed",
            response: {
              id: `resp_${modelId}`,
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            },
          }],
        ])
      }) as typeof fetch

      await invokeOpenAiNativeTextModel({
        modelId,
        prompt: "preserve xhigh",
        responseFormat: "text",
        reasoningEffort: "extra_high",
        onTextDelta: () => undefined,
      })

      assert.equal(requestBody.model, modelId.slice("openai:".length))
      assert.deepEqual(requestBody.reasoning, { effort: "xhigh" })
    }
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("OPENAI_API_KEY", previousKey)
  }
})

test("OpenAI structured JSON remains buffered for the plain-text observer", async () => {
  const previousKey = process.env.OPENAI_API_KEY
  const previousFetch = globalThis.fetch
  const observed: string[] = []
  let requestBody: Record<string, unknown> = {}
  process.env.OPENAI_API_KEY = "test-key"
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
    return Response.json({
      id: "chatcmpl_json",
      choices: [{ message: { content: "{\"ok\":true}" } }],
      usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
    })
  }) as typeof fetch

  try {
    const result = await invokeOpenAiNativeTextModel({
      modelId: "openai:gpt-4o-mini",
      prompt: "json",
      responseFormat: "json",
      onTextDelta: (delta) => observed.push(delta),
    })
    assert.equal(result.text, "{\"ok\":true}")
    assert.equal(requestBody.stream, undefined)
    assert.deepEqual(observed, [])
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("OPENAI_API_KEY", previousKey)
  }
})

test("OpenAI buffered responses preserve provider identity and distinguish malformed from empty output", async () => {
  const previousKey = process.env.OPENAI_API_KEY
  const previousFetch = globalThis.fetch
  process.env.OPENAI_API_KEY = "test-key"

  try {
    for (const scenario of [
      { body: "{not-json", causeCode: "malformed_json", marker: /malformed json/i },
      { body: "", causeCode: "empty_response", marker: /empty response/i },
    ]) {
      globalThis.fetch = (async () => new Response(scenario.body, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch

      await assert.rejects(
        invokeOpenAiNativeTextModel({
          modelId: "openai:gpt-5.4",
          prompt: "fail with exact provider truth",
          responseFormat: "text",
          reasoningEffort: "medium",
        }),
        (error: unknown) => {
          const failure = error as Error & {
            providerId?: unknown
            failureClass?: unknown
            causeCode?: unknown
          }
          assert.equal(failure.providerId, "openai")
          assert.equal(failure.failureClass, "schema_validation")
          assert.equal(failure.causeCode, scenario.causeCode)
          assert.match(failure.message, /openai/i)
          assert.match(failure.message, scenario.marker)
          return true
        },
      )
    }
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("OPENAI_API_KEY", previousKey)
  }
})

test("OpenAI structured JSON uses the private structured observer", async () => {
  const previousKey = process.env.OPENAI_API_KEY
  const previousFetch = globalThis.fetch
  const observed: string[] = []
  let requestBody: Record<string, unknown> = {}
  process.env.OPENAI_API_KEY = "test-key"
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
    return sseResponse([
      { id: "chatcmpl_json_stream", choices: [{ delta: { content: '{"summary":"safe"' } }] },
      { id: "chatcmpl_json_stream", choices: [{ delta: { content: ',"files":[]}' } }] },
      "[DONE]",
    ])
  }) as typeof fetch

  try {
    const result = await invokeOpenAiNativeTextModel({
      modelId: "openai:gpt-4o-mini",
      prompt: "json",
      responseFormat: "json",
      onStructuredTextDelta: (delta) => observed.push(delta),
    })
    assert.equal(result.text, '{"summary":"safe","files":[]}')
    assert.equal(requestBody.stream, true)
    assert.deepEqual(observed, ['{"summary":"safe"', ',"files":[]}'])
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("OPENAI_API_KEY", previousKey)
  }
})

test("OpenAI Responses fails closed on incomplete after emitting the partial delta", async () => {
  const previousKey = process.env.OPENAI_API_KEY
  const previousFetch = globalThis.fetch
  const observed: string[] = []
  process.env.OPENAI_API_KEY = "test-key"
  globalThis.fetch = (async () => namedSseResponse([
    ["response.output_text.delta", { type: "response.output_text.delta", delta: "partial" }],
    ["response.incomplete", { type: "response.incomplete", message: "token limit" }],
  ])) as typeof fetch

  try {
    await assert.rejects(
      invokeOpenAiNativeTextModel({
        modelId: "openai:gpt-5.4",
        prompt: "reason",
        reasoningEffort: "high",
        onTextDelta: (delta) => observed.push(delta),
      }),
      (error: unknown) => {
        assert.ok(error instanceof TextModelPartialOutputError)
        assert.equal(error.partialText, "partial")
        assert.equal(error.aborted, false)
        assert.match(String(error.cause), /token limit/i)
        return true
      },
    )
    assert.deepEqual(observed, ["partial"])
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("OPENAI_API_KEY", previousKey)
  }
})

// ---------------------------------------------------------------------------
// THE OPENAI PATH IS UNCHANGED BY THE OPTIONAL USAGE READER.
//
// `readOpenAiChatCompletionsStream` is SHARED: OpenAI itself drives it, and so
// does every OpenAI-shaped third party. The third parameter exists so a family
// that owns an SPI parser can read its own counts on this path; the whole point
// of giving it a DEFAULT rather than making it required is that OpenAI's own
// reading must come out byte-identical. That is a claim about behaviour, so it
// is pinned by executing both shapes over the same wire and comparing the
// results — not by reading the defaulted parameter and believing it.
// ---------------------------------------------------------------------------

const BYTE_IDENTITY_WIRE: Array<Record<string, unknown> | "[DONE]"> = [
  { id: "chatcmpl_default_reader", choices: [{ index: 0, delta: { content: "ok" } }] },
  {
    id: "chatcmpl_default_reader",
    choices: [],
    usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
  },
  "[DONE]",
]

test("a caller that supplies no usage reader gets exactly the OpenAI reading", async () => {
  const options = { modelId: "openai:gpt-4o-mini", prompt: "stream" }

  const defaulted = await readOpenAiChatCompletionsStream(sseResponse(BYTE_IDENTITY_WIRE), options)
  const explicit = await readOpenAiChatCompletionsStream(
    sseResponse(BYTE_IDENTITY_WIRE),
    options,
    extractOpenAiUsage,
  )

  assert.equal(defaulted.text, "ok")
  assert.deepEqual(
    defaulted.usage,
    explicit.usage,
    "the default reader must BE extractOpenAiUsage, field for field",
  )
  // Spelled out as well as compared, so a future edit that changes BOTH shapes
  // in the same direction still goes red here.
  assert.equal(defaulted.usage.provider, "openai")
  assert.equal(defaulted.usage.modelId, "openai:gpt-4o-mini")
  assert.equal(defaulted.usage.providerRequestId, "chatcmpl_default_reader")
  assert.equal(defaulted.usage.inputTokens, 9)
  assert.equal(defaulted.usage.outputTokens, 4)
  assert.equal(defaulted.usage.totalTokens, 13)
  assert.equal(defaulted.usage.source, "provider")
})

test("the no-reader OpenAI reading is unchanged on the PARTIAL-OUTPUT path too", async () => {
  // The partial path builds its usage inside the reader's catch, where a caller
  // cannot post-process it. It is therefore the half a "the default is obviously
  // fine" argument would skip, and the half that actually changed shape.
  const truncatedWire = BYTE_IDENTITY_WIRE.slice(0, 2)
  const options = { modelId: "openai:gpt-4o-mini", prompt: "stream" }

  const readPartialUsage = async (
    reader?: typeof extractOpenAiUsage,
  ) => {
    try {
      await (reader
        ? readOpenAiChatCompletionsStream(sseResponse(truncatedWire), options, reader)
        : readOpenAiChatCompletionsStream(sseResponse(truncatedWire), options))
      assert.fail("a stream without [DONE] must not resolve")
    } catch (error) {
      assert.ok(error instanceof TextModelPartialOutputError)
      assert.equal(error.partialText, "ok")
      return error.usage
    }
  }

  const defaulted = await readPartialUsage()
  const explicit = await readPartialUsage(extractOpenAiUsage)

  assert.deepEqual(defaulted, explicit)
  assert.equal(defaulted?.provider, "openai")
  assert.equal(defaulted?.inputTokens, 9)
  assert.equal(defaulted?.outputTokens, 4)
  assert.equal(defaulted?.totalTokens, 13)
})

test("the OpenAI production call site supplies no usage reader at all", () => {
  // Behavioural equality above proves the default is right; this proves OpenAI
  // still TAKES it. A future edit that hands OpenAI's route someone else's
  // parser would leave every assertion above green.
  const source = readFileSync(
    new URL("../lib/ai/providers/nativeTextModels.ts", import.meta.url),
    "utf8",
  )
  const calls = source.match(/readOpenAiChatCompletionsStream\s*\(([^)]*)\)/g) ?? []
  assert.equal(calls.length, 1, "OpenAI's native route drives the shared reader exactly once")
  assert.equal(
    calls[0]?.replace(/\s+/g, " "),
    "readOpenAiChatCompletionsStream(response, options)",
    "OpenAI must keep the default reading; a third argument here is a product change",
  )
})

test("a wire that NAMES a model changes nothing for a caller that asserts none", async () => {
  // The reader now reads `model` off the chunks so a family that owns a
  // terminal-identity rule can enforce it. OpenAI's route supplies no such
  // rule, and the default asserts nothing and CLAIMS nothing: reading the
  // field must not alter OpenAI's text, its usage, or -- see below -- the
  // shape of what comes back.
  const namedWire: Array<Record<string, unknown> | "[DONE]"> = [
    { id: "chatcmpl_named", model: "gpt-4o-mini-2099-01-01", choices: [{ index: 0, delta: { content: "ok" } }] },
    {
      id: "chatcmpl_named",
      model: "gpt-4o-mini-2099-01-01",
      choices: [],
      usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
    },
    "[DONE]",
  ]
  const options = { modelId: "openai:gpt-4o-mini", prompt: "stream" }

  // The comparison wire is the SAME wire with `model` stripped, so the only
  // difference between the two readings is the field this change taught the
  // reader to look at.
  const unnamedWire = namedWire.map((item) => {
    if (item === "[DONE]") return item
    const { model: _dropped, ...rest } = item
    return rest
  })

  const named = await readOpenAiChatCompletionsStream(sseResponse(namedWire), options)
  const unnamed = await readOpenAiChatCompletionsStream(sseResponse(unnamedWire), options)

  assert.equal(named.text, "ok")
  assert.deepEqual(
    named.usage,
    unnamed.usage,
    "a model field on the wire is not usage and must not reach the ledger row",
  )
  // `nativeTextModels.ts` spreads this result into OpenAI's invocation result
  // (`{ ...result, text: ... }`). A field added here would silently become a
  // product-visible field on every OpenAI turn, so the shape is pinned, not
  // assumed.
  assert.deepEqual(Object.keys(named).sort(), ["text", "usage"])
})

function sseResponse(items: Array<Record<string, unknown> | "[DONE]">): Response {
  return new Response(items.map((item) => `data: ${
    item === "[DONE]" ? item : JSON.stringify(item)
  }\n\n`).join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  })
}

function namedSseResponse(items: Array<[string, Record<string, unknown>]>): Response {
  return new Response(items.map(([event, data]) => [
    `event: ${event}`,
    `data: ${JSON.stringify(data)}`,
    "",
    "",
  ].join("\n")).join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  })
}

function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

test("every caller of the shared reader is a DECLARED caller, identity-checked or deliberately exempt", () => {
  // The pin above guards OpenAI's own call site. It cannot see a THIRD caller.
  // The reader's identity assertion defaults to a no-op, so an OpenAI-shaped
  // family added tomorrow inherits "no identity check" silently and every
  // existing assertion stays green. That is fail-open by shape: completeness
  // asserted by a reviewer rather than by a test. This pin is the test.
  const root = new URL("../lib/ai/", import.meta.url)
  const walk = (dir: URL): URL[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const child = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dir)
      return entry.isDirectory() ? walk(child) : entry.name.endsWith(".ts") ? [child] : []
    })

  const definitionFile = "lib/ai/providers/openAiStreaming.ts"
  // Caller -> why it is allowed to be here. A new caller MUST be added
  // deliberately, with its identity posture stated, or this test fails.
  const declaredCallers: Record<string, string> = {
    // Stage7: compatibleCloud passes its selected(reported) exact-byte check as
    // the fourth argument; no alias/default mapping. The focused cloud runtime
    // test "cloud shared-reader assertion refuses a substituted or unreported
    // streaming model" exercises both wrong and absent native model identity.
    "lib/ai/providers/compatibleCloud.ts":
      "supplies selected; a substituted or unreported native model refuses the cloud text turn",
    "lib/ai/providers/moonshotChatCompletionsRuntime.ts":
      "supplies createMoonshotStreamedIdentityCheck; a mismatched terminal model is refused",
    // Added with its posture stated, not to make this test pass: the runtime
    // supplies `createDeepSeekStreamedIdentityCheck` to the reader, and the
    // refusal is exercised — `tests/ai-provider-deepseek-runtime.test.mts`,
    // "a streamed turn refuses a SUBSTITUTED terminal model", drives a stream
    // naming `deepseek-chat` against a selected `deepseek-reasoner` and asserts
    // `deepseek_terminal_model_mismatch`. That substitution is the cheap one on
    // a two-model family: a server-side downgrade would otherwise be ledgered
    // and billed under the id the user selected.
    "lib/ai/providers/deepseekChatCompletionsRuntime.ts":
      "supplies createDeepSeekStreamedIdentityCheck; a mismatched terminal model is refused",
    // Added with its posture stated, not to make this test pass. The runtime
    // supplies `createMetaStreamedIdentityCheck` (metaChatCompletionsRuntime.ts
    // line 243) and the refusal is exercised:
    // `tests/ai-provider-meta-runtime.test.mts`, "a streamed substitution is
    // refused too, and a named stream reports VERIFIED", drives a stream whose
    // delta names `muse-spark-1.1` against a selected `muse-spark-1.3` and
    // asserts `meta_terminal_model_mismatch`. The same test also pins the
    // honest negative: a stream that named NO model reports
    // metaTerminalModelVerified:false rather than defaulting to checked, so a
    // silent downgrade cannot pass as a verified turn.
    "lib/ai/providers/metaChatCompletionsRuntime.ts":
      "supplies createMetaStreamedIdentityCheck; a mismatched terminal model is refused",
    "lib/ai/providers/nativeTextModels.ts":
      "OpenAI's own route: it IS the default reading, so there is no third party to impersonate it",
  }

  const callers = walk(root)
    .filter((file) => readFileSync(file, "utf8").includes("readOpenAiChatCompletionsStream("))
    .map((file) => file.href.slice(new URL("../", import.meta.url).href.length))
    .filter((relative) => relative !== definitionFile)
    .sort()

  assert.deepEqual(
    callers,
    Object.keys(declaredCallers).sort(),
    "a caller of the shared OpenAI-shaped stream reader appeared or vanished. If you added one, "
      + "decide its identity posture: either supply a terminal-model assertion, or record here WHY "
      + "impersonation is not a risk for it. Do not add it to this list to make the test pass.",
  )
})
