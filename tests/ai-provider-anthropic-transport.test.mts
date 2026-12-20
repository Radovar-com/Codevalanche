import assert from "node:assert/strict"
import test from "node:test"

import {
  ANTHROPIC_MESSAGES_API_URL,
  ANTHROPIC_MODELS_API_URL,
  buildAnthropicRequestHeaders,
  invokeAnthropic as invokeAnthropicWithDependencies,
  resolveDefaultAnthropicTransport,
} from "../lib/ai/providers/anthropicRuntime.ts"
import { invokeAnthropicNativeTextModel as invokeAnthropicNativeTextModelWithDependencies } from "../lib/ai/providers/nativeTextModels.ts"
import { TextModelPartialOutputError } from "../lib/ai/textModelPartialOutputError.ts"

test("Anthropic Stop cancels capability preflight and never proceeds to a generation", async () => {
  const previousKey = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = "abort-capability-test-key"
  const controller = new AbortController()
  let release!: (response: Response) => void
  let lookupSignal: AbortSignal | null | undefined
  const requests: string[] = []
  let failure: unknown
  const pending = invokeAnthropicNativeTextModelWithDependencies({
    modelId: "anthropic:claude-abort-capability-fixture", prompt: "Do not run after Stop.", signal: controller.signal,
  }, {
    outboundFetch: async (url, init) => {
      requests.push(url)
      if (init?.method === "GET") {
        lookupSignal = init.signal
        return new Promise(resolve => { release = resolve })
      }
      return Response.json({ content: [{ type: "text", text: "obsolete" }] })
    },
  }).catch(error => { failure = error })
  try {
    await new Promise(resolve => setImmediate(resolve))
    controller.abort()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((failure as Error | undefined)?.name, "AbortError")
    assert.equal(lookupSignal?.aborted, true)
    release(Response.json({ max_tokens: 1024 }))
    await pending
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests.length, 1)
  } finally {
    release?.(Response.json({ max_tokens: 1024 }))
    await pending
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousKey
  }
})

/**
 * Anthropic egress (both the Messages call and the native max-tokens lookup)
 * now leaves through the governed outbound door, which pins DNS and would try
 * to reach the real api.anthropic.com. These tests are about transport shape,
 * headers, streaming and capability evidence, not about egress policy, so they
 * inject the transport seam and keep stubbing `globalThis.fetch` — the same
 * shim the Grok and Z.ai runtimes use.
 *
 * Injecting that seam means these 15 tests would still pass if the production
 * DEFAULT reverted to a raw fetch, so the default is not their job and must not
 * be read out of them. It is pinned behaviourally, at the socket, by
 * `tests/codevalanche-outbound-egress-door-runtime.test.mts`, which drives both
 * `invokeAnthropic` and the capability lookup with no injected transport at all.
 * Door behavior is pinned by `tests/codevalanche-outbound-http-client.test.mts`.
 */
const OUTBOUND_VIA_GLOBAL_FETCH = {
  outboundFetch: (url: string, init?: unknown) => globalThis.fetch(url, init as RequestInit),
} as const

function invokeAnthropic(
  options: Parameters<typeof invokeAnthropicWithDependencies>[0],
  transport?: Parameters<typeof invokeAnthropicWithDependencies>[1],
  extraBody?: Parameters<typeof invokeAnthropicWithDependencies>[2],
) {
  return invokeAnthropicWithDependencies(
    options,
    transport,
    extraBody,
    OUTBOUND_VIA_GLOBAL_FETCH,
  )
}

function invokeAnthropicNativeTextModel(
  options: Parameters<typeof invokeAnthropicNativeTextModelWithDependencies>[0],
) {
  return invokeAnthropicNativeTextModelWithDependencies(options, OUTBOUND_VIA_GLOBAL_FETCH)
}

type CapturedRequest = { url: string; headers: Record<string, string> }

function stubFetch(): { captured: CapturedRequest | null; restore: () => void } {
  const original = globalThis.fetch
  const state: { captured: CapturedRequest | null } = { captured: null }
  globalThis.fetch = (async (url: string, init: { headers?: Record<string, string> }) => {
    state.captured = { url: String(url), headers: init?.headers ?? {} }
    return {
      ok: true,
      status: 200,
      async json() {
        return { id: "msg_1", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }
      },
      async text() {
        return ""
      },
    }
  }) as unknown as typeof fetch
  return {
    get captured() {
      return state.captured
    },
    restore() {
      globalThis.fetch = original
    },
  } as { captured: CapturedRequest | null; restore: () => void }
}

function withEnv(key: string, value: string | undefined, fn: () => Promise<void>) {
  const previous = process.env[key]
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
  return fn().finally(() => {
    if (previous === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = previous
    }
  })
}

const PROMPT = { modelId: "anthropic:claude-3-5-haiku-latest", prompt: "hi", maxOutputTokens: 8_192 }

test("Anthropic BYOK refuses multipart before any provider request instead of sending attachment metadata as content", async () => {
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error("fetch_must_not_run")
  }) as typeof fetch

  try {
    await assert.rejects(
      invokeAnthropic({
        modelId: "anthropic:claude-3-5-haiku-latest",
        maxOutputTokens: 8_192,
        prompt: [
          { type: "text", text: "Read the attached screenshot." },
          {
            type: "image",
            mimeType: "image/png",
            data: "iVBORw0KGgo=",
            fileName: "screen.png",
          },
        ],
      }, {
        baseUrl: "https://api.anthropic.com/v1/messages",
        apiKey: "anthropic-test-key",
      }),
      /anthropic_multipart_unsupported/u,
    )
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("native Anthropic rejects unsupported reasoning before credential lookup or fetch", async () => {
  const previousKey = process.env.ANTHROPIC_API_KEY
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  delete process.env.ANTHROPIC_API_KEY
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error("fetch must not run")
  }) as typeof fetch

  try {
    for (const reasoningEffort of ["max", "ultra"] as const) {
      await assert.rejects(
        invokeAnthropicNativeTextModel({
          ...PROMPT,
          reasoningEffort,
        }),
        new RegExp(`anthropic_reasoning_effort_unsupported:${reasoningEffort}`),
      )
    }
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
    restoreEnv("ANTHROPIC_API_KEY", previousKey)
  }
})

test("default transport is byte-identical to the historical Anthropic behavior", async () => {
  const stub = stubFetch()
  try {
    await withEnv("ANTHROPIC_API_KEY", "real-anthropic-key", async () => {
      await invokeAnthropic(PROMPT)
    })
    assert.equal(stub.captured?.url, ANTHROPIC_MESSAGES_API_URL)
    assert.equal(stub.captured?.headers["x-api-key"], "real-anthropic-key")
    assert.equal(stub.captured?.headers["anthropic-version"], "2023-06-01")
    assert.equal(stub.captured?.headers["Authorization"], undefined)
  } finally {
    stub.restore()
  }
})

test("a custom transport (Z.ai shape) uses its own URL + Bearer auth and needs no ANTHROPIC_API_KEY", async () => {
  const stub = stubFetch()
  try {
    await withEnv("ANTHROPIC_API_KEY", undefined, async () => {
      await invokeAnthropic(PROMPT, {
        baseUrl: "https://api.z.ai/api/anthropic/v1/messages",
        apiKey: "zai-token",
        authStyle: "bearer",
      })
    })
    assert.equal(stub.captured?.url, "https://api.z.ai/api/anthropic/v1/messages")
    assert.equal(stub.captured?.headers["Authorization"], "Bearer zai-token")
    assert.equal(stub.captured?.headers["x-api-key"], undefined)
  } finally {
    stub.restore()
  }
})

test("default transport still throws the original error when ANTHROPIC_API_KEY is missing", async () => {
  await withEnv("ANTHROPIC_API_KEY", undefined, async () => {
    await assert.rejects(() => invokeAnthropic(PROMPT), /ANTHROPIC_API_KEY is missing\./)
  })
})

test("resolveDefaultAnthropicTransport reproduces the real Anthropic transport", () => {
  const previous = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = "k"
  try {
    const transport = resolveDefaultAnthropicTransport()
    assert.equal(transport.baseUrl, ANTHROPIC_MESSAGES_API_URL)
    assert.equal(transport.apiKey, "k")
    assert.equal(transport.authStyle, "x-api-key")
    assert.equal(typeof transport.resolveNativeMaxOutputTokens, "function")
  } finally {
    if (previous === undefined) {
      delete process.env.ANTHROPIC_API_KEY
    } else {
      process.env.ANTHROPIC_API_KEY = previous
    }
  }
})

test("Anthropic BYOK resolves missing max_tokens from the provider Models API", async () => {
  const previousKey = process.env.ANTHROPIC_API_KEY
  const originalFetch = globalThis.fetch
  const requests: Array<{ url: string; method: string; body: string }> = []
  process.env.ANTHROPIC_API_KEY = "anthropic-model-capability-key"
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), method: String(init?.method || "GET"), body: String(init?.body || "") })
    if (String(url).startsWith(`${ANTHROPIC_MODELS_API_URL}/`)) {
      return Response.json({ id: "claude-sonnet-5", max_tokens: 128_000 })
    }
    return Response.json({
      id: "msg_native_limit",
      content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    })
  }) as typeof fetch

  try {
    await invokeAnthropic({ modelId: "anthropic:claude-sonnet-5", prompt: "hi" })
    assert.equal(requests.length, 2)
    assert.equal(requests[0]?.method, "GET")
    assert.equal(requests[1]?.method, "POST")
    const body = JSON.parse(requests[1]?.body || "{}")
    assert.equal(body.max_tokens, 128_000)
    assert.notEqual(body.max_tokens, 4096)
  } finally {
    globalThis.fetch = originalFetch
    restoreEnv("ANTHROPIC_API_KEY", previousKey)
  }
})

test("Anthropic-shaped transports without native capability evidence fail before dispatch", async () => {
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error("fetch_must_not_run")
  }) as typeof fetch
  try {
    await assert.rejects(invokeAnthropic({
      modelId: "unknown-anthropic-shape-model",
      prompt: "hi",
    }, {
      baseUrl: "https://custom.invalid/messages",
      apiKey: "custom-key",
      authStyle: "bearer",
    }), /anthropic_native_max_tokens_unavailable:unknown-anthropic-shape-model/u)
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("Anthropic buffered responses preserve provider identity and distinguish malformed from empty output", async () => {
  const originalFetch = globalThis.fetch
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
        invokeAnthropic(PROMPT, {
          baseUrl: "https://api.anthropic.com/v1/messages",
          apiKey: "anthropic-test-key",
          usageProvider: "anthropic",
          requestDefaults: { maxOutputTokens: 8_192 },
        }),
        (error: unknown) => {
          const failure = error as Error & {
            providerId?: unknown
            failureClass?: unknown
            causeCode?: unknown
          }
          assert.equal(failure.providerId, "anthropic")
          assert.equal(failure.failureClass, "schema_validation")
          assert.equal(failure.causeCode, scenario.causeCode)
          assert.match(failure.message, /anthropic/i)
          assert.match(failure.message, scenario.marker)
          return true
        },
      )
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("header builder defaults to x-api-key and opts into Bearer explicitly", () => {
  const xApiKey = buildAnthropicRequestHeaders("abc")
  assert.equal(xApiKey["x-api-key"], "abc")
  assert.equal(xApiKey["Authorization"], undefined)

  const bearer = buildAnthropicRequestHeaders("abc", "bearer")
  assert.equal(bearer["Authorization"], "Bearer abc")
  assert.equal(bearer["x-api-key"], undefined)
})

test("a custom transport with usageProvider retags usage to that provider", async () => {
  const stub = stubFetch()
  try {
    await withEnv("ANTHROPIC_API_KEY", undefined, async () => {
      const result = await invokeAnthropic(PROMPT, {
        baseUrl: "https://api.z.ai/api/anthropic/v1/messages",
        apiKey: "zai-token",
        authStyle: "bearer",
        usageProvider: "openai",
      })
      assert.equal(result.usage.provider, "openai")
    })
  } finally {
    stub.restore()
  }
})

test("canonical Anthropic transport streams text deltas and keeps cumulative usage", async () => {
  const originalFetch = globalThis.fetch
  const previousKey = process.env.ANTHROPIC_API_KEY
  const observed: string[] = []
  let requestBody: Record<string, unknown> = {}
  process.env.ANTHROPIC_API_KEY = "anthropic-test-key"
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
    return new Response([
      // VENDOR SHAPE. Anthropic declares both cache fields non-optional,
      // carrying 0 when caching was not used, so a real `message_start` always
      // sends them. This fixture predates the streamed path reading through the
      // capability kernel's door and omitted them; under the transport's
      // DECLARED exclusive accounting a missing bucket makes the input total a
      // sum with an unknown summand, i.e. UNKNOWN. Adding the zeroes the vendor
      // really sends restores the wire truth and leaves every assertion below
      // numerically unchanged (4 + 0 + 0 = 4).
      anthropicEvent("message_start", {
        type: "message_start",
        message: {
          id: "msg_stream",
          usage: {
            input_tokens: 4,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      }),
      anthropicEvent("ping", { type: "ping" }),
      anthropicEvent("content_block_delta", {
        type: "content_block_delta",
        delta: { type: "text_delta", text: "native " },
      }),
      anthropicEvent("content_block_delta", {
        type: "content_block_delta",
        delta: { type: "text_delta", text: "anthropic" },
      }),
      anthropicEvent("message_delta", {
        type: "message_delta",
        usage: { output_tokens: 2 },
      }),
      anthropicEvent("message_stop", { type: "message_stop" }),
    ].join(""), { headers: { "Content-Type": "text/event-stream" } })
  }) as typeof fetch

  try {
    const result = await invokeAnthropic({
      ...PROMPT,
      responseFormat: "text",
      onTextDelta: (delta) => observed.push(delta),
    })
    assert.equal(requestBody.stream, true)
    assert.deepEqual(observed, ["native ", "anthropic"])
    assert.equal(result.text, "native anthropic")
    assert.equal(result.usage.providerRequestId, "msg_stream")
    assert.equal(result.usage.inputTokens, 4)
    assert.equal(result.usage.outputTokens, 2)
    assert.equal(result.usage.totalTokens, 6)
  } finally {
    globalThis.fetch = originalFetch
    restoreEnv("ANTHROPIC_API_KEY", previousKey)
  }
})

test("canonical Anthropic transport streams JSON only through the structured observer", async () => {
  const originalFetch = globalThis.fetch
  const previousKey = process.env.ANTHROPIC_API_KEY
  const structured: string[] = []
  const plain: string[] = []
  process.env.ANTHROPIC_API_KEY = "anthropic-test-key"
  globalThis.fetch = (async () => new Response([
    anthropicEvent("message_start", {
      type: "message_start",
      message: { id: "msg_json", usage: { input_tokens: 2, output_tokens: 0 } },
    }),
    anthropicEvent("content_block_delta", {
      type: "content_block_delta",
      delta: { type: "text_delta", text: '{"summary":"safe"}' },
    }),
    anthropicEvent("message_stop", { type: "message_stop" }),
  ].join(""), { headers: { "Content-Type": "text/event-stream" } })) as typeof fetch

  try {
    const result = await invokeAnthropic({
      ...PROMPT,
      responseFormat: "json",
      onTextDelta: (delta) => plain.push(delta),
      onStructuredTextDelta: (delta) => structured.push(delta),
    })
    assert.equal(result.text, '{"summary":"safe"}')
    assert.deepEqual(structured, ['{"summary":"safe"}'])
    assert.deepEqual(plain, [])
  } finally {
    globalThis.fetch = originalFetch
    restoreEnv("ANTHROPIC_API_KEY", previousKey)
  }
})

test("Anthropic-shaped custom transports remain buffered without explicit streaming attestation", async () => {
  const originalFetch = globalThis.fetch
  const observed: string[] = []
  let requestBody: Record<string, unknown> = {}
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
    return Response.json({
      id: "custom_buffered",
      content: [{ type: "text", text: "buffered" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    })
  }) as typeof fetch

  try {
    const result = await invokeAnthropic({
      ...PROMPT,
      onTextDelta: (delta) => observed.push(delta),
    }, {
      baseUrl: "https://custom.invalid/messages",
      apiKey: "custom-key",
      authStyle: "bearer",
    })
    assert.equal(requestBody.stream, undefined)
    assert.equal(result.text, "buffered")
    assert.deepEqual(observed, [])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("Anthropic interruption after output preserves partial text and last cumulative usage", async () => {
  const originalFetch = globalThis.fetch
  const previousKey = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = "anthropic-test-key"
  globalThis.fetch = (async () => new Response([
    // Vendor shape (both cache fields non-optional, 0 when unused) — see the
    // note on the streaming test above. 4 + 0 + 0 = 4, assertions unchanged.
    anthropicEvent("message_start", {
      type: "message_start",
      message: {
        id: "msg_partial",
        usage: {
          input_tokens: 4,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    }),
    anthropicEvent("content_block_delta", {
      type: "content_block_delta",
      delta: { type: "text_delta", text: "partial" },
    }),
    anthropicEvent("message_delta", {
      type: "message_delta",
      usage: { output_tokens: 2 },
    }),
    anthropicEvent("error", {
      type: "error",
      error: { message: "connection ended" },
    }),
  ].join(""), { headers: { "Content-Type": "text/event-stream" } })) as typeof fetch

  try {
    await assert.rejects(
      invokeAnthropic({ ...PROMPT, onTextDelta: () => undefined }),
      (error: unknown) => {
        assert.ok(error instanceof TextModelPartialOutputError)
        assert.equal(error.partialText, "partial")
        assert.equal(error.usage?.providerRequestId, "msg_partial")
        assert.equal(error.usage?.inputTokens, 4)
        assert.equal(error.usage?.outputTokens, 2)
        assert.equal(error.aborted, false)
        return true
      },
    )
  } finally {
    globalThis.fetch = originalFetch
    restoreEnv("ANTHROPIC_API_KEY", previousKey)
  }
})

function anthropicEvent(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}
