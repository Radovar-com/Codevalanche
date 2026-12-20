import assert from "node:assert/strict"
import test from "node:test"

import {
  GrokResponsesError,
  invokeGrokResponsesTextModel as invokeGrokResponsesTextModelWithDependencies,
} from "../lib/ai/providers/grokResponsesRuntime.ts"
import { grokProvider } from "../lib/ai/providers/grok.ts"
import { TextModelPartialOutputError } from "../lib/ai/textModelPartialOutputError.ts"
import { validateTextModelInvocation } from "../lib/ai/textModelInvocationValidation.ts"
import { resolveTextModelCapabilityProfile } from "../lib/ai/providers/capabilities.ts"
import { CODEVALANCHE_DESKTOP_AI_PROVIDERS } from "../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import { CodevalancheOutboundHttpError } from "../lib/runtime/codevalancheOutboundHttpClient.ts"

const BASE_OPTIONS = {
  modelId: "grok:grok-4",
  prompt: "Say hello.",
  responseFormat: "text" as const,
}

function invokeGrokResponsesTextModel(
  options: Parameters<typeof invokeGrokResponsesTextModelWithDependencies>[0],
) {
  return invokeGrokResponsesTextModelWithDependencies(options, {
    outboundFetch: (url, init) => globalThis.fetch(url, init as RequestInit),
  })
}

test("Grok catalog capability evidence is native Responses chat-only", () => {
  const definition = CODEVALANCHE_DESKTOP_AI_PROVIDERS.find((provider) => provider.id === "grok")
  assert.ok(definition)
  assert.equal(definition.modelDiscovery, "static")
  assert.deepEqual(definition.capabilities, ["chat", "streaming"])
  assert.match(definition.notes, /native Responses API/i)
  assert.doesNotMatch(definition.notes, /OpenAI-compatible/i)
})

test("common invocation validation rejects Grok reasoning before the provider seam", () => {
  assert.throws(
    () => validateTextModelInvocation({
      modelId: "grok:grok-4",
      reasoningEffort: "high",
    }),
    /grok_reasoning_effort_unsupported:high/,
  )
})

test("Grok capability profile makes no structured, tool, multipart, or reasoning claim", () => {
  const profile = resolveTextModelCapabilityProfile("grok:grok-4")
  assert.equal(profile.provider, "grok")
  assert.equal(profile.nativeStructuredOutput, false)
  assert.equal(profile.nativeToolCalling, false)
  assert.equal(profile.nativeMultipartInput, false)
  assert.equal(profile.reasoningControl, "none")
})

test("Grok uses one native Responses fetch and publishes terminal evidence", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  const observed: string[] = []
  let calls = 0
  let requestedUrl = ""
  let requestInit: RequestInit | undefined
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async (url, init) => {
    calls += 1
    requestedUrl = String(url)
    requestInit = init
    return namedSseResponse([
      ["response.output_text.delta", {
        type: "response.output_text.delta",
        delta: "hello",
      }],
      ["response.completed", {
        type: "response.completed",
        response: {
          id: "resp_grok_1",
          model: "grok-4",
          usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
        },
      }],
    ])
  }) as typeof fetch

  try {
    const result = await invokeGrokResponsesTextModel({
      ...BASE_OPTIONS,
      systemInstruction: "Be brief.",
      maxOutputTokens: 16,
      onTextDelta: (delta) => observed.push(delta),
    })

    assert.equal(calls, 1)
    assert.equal(requestedUrl, "https://api.x.ai/v1/responses")
    assert.equal(requestInit?.method, "POST")
    assert.equal(requestInit?.redirect, "error")
    const headers = new Headers(requestInit?.headers)
    assert.equal(headers.get("authorization"), "Bearer test-xai-key")
    assert.equal(headers.get("content-type"), "application/json")
    const body = JSON.parse(String(requestInit?.body)) as Record<string, unknown>
    assert.equal(body.model, "grok-4")
    assert.equal(body.stream, true)
    assert.equal(body.instructions, "Be brief.")
    assert.equal(body.max_output_tokens, 16)
    assert.equal(body.reasoning, undefined)
    assert.equal(body.tools, undefined)
    assert.deepEqual(observed, ["hello"])
    assert.equal(result.text, "hello")
    assert.equal(result.usage.provider, "grok")
    assert.equal(result.usage.modelId, "grok:grok-4")
    assert.equal(result.usage.providerRequestId, "resp_grok_1")
    assert.equal(result.usage.totalTokens, 7)
    assert.deepEqual(result.diagnostics, {
      selectedModelId: "grok:grok-4",
      executedModelId: "grok:grok-4",
      executedReasoningEffort: null,
      executionBoundary: "codevalanche_text_model_no_tools",
    })
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok keeps missing terminal model evidence null", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => Response.json({
    id: "resp_grok_2",
    output_text: "hello",
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  })) as typeof fetch

  try {
    const result = await invokeGrokResponsesTextModel(BASE_OPTIONS)
    assert.deepEqual(result.diagnostics, {
      selectedModelId: "grok:grok-4",
      executedModelId: null,
      executedReasoningEffort: null,
      executionBoundary: "codevalanche_text_model_no_tools",
    })
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok does not project non-output text parts as user text", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  let calls = 0
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => {
    calls += 1
    return Response.json({
      id: "resp_grok_reasoning_only",
      model: "grok-4",
      output: [{
        content: [
          { type: "reasoning_text", text: "hidden reasoning" },
          { type: "refusal", text: "not an answer" },
        ],
      }],
    })
  }) as typeof fetch

  try {
    await assert.rejects(
      invokeGrokResponsesTextModel(BASE_OPTIONS),
      (error: unknown) => error instanceof GrokResponsesError
        && error.code === "grok_response_invalid",
    )
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok exposes classified HTTP evidence without retrying", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  process.env.XAI_API_KEY = "test-xai-key"

  try {
    for (const expected of [
      { status: 401, failureClass: "auth", retryable: false, retryAfter: null, retryAfterMs: null },
      { status: 403, failureClass: "auth", retryable: false, retryAfter: null, retryAfterMs: null },
      { status: 429, failureClass: "rate_limit", retryable: true, retryAfter: "7", retryAfterMs: 7_000 },
      { status: 503, failureClass: "provider_5xx", retryable: true, retryAfter: "2", retryAfterMs: 2_000 },
      { status: 418, failureClass: "unknown", retryable: false, retryAfter: null, retryAfterMs: null },
      {
        status: 429,
        failureClass: "rate_limit",
        retryable: true,
        retryAfter: "999999999",
        retryAfterMs: 86_400_000,
      },
    ] as const) {
      let calls = 0
      globalThis.fetch = (async () => {
        calls += 1
        return new Response("must stay private", {
          status: expected.status,
          headers: expected.retryAfter === null ? undefined : { "Retry-After": expected.retryAfter },
        })
      }) as typeof fetch

      await assert.rejects(
        invokeGrokResponsesTextModel(BASE_OPTIONS),
        (error: unknown) => error instanceof GrokResponsesError
          && error.code === "grok_http_error"
          && error.status === expected.status
          && error.failureClass === expected.failureClass
          && error.retryable === expected.retryable
          && error.retryAfterMs === expected.retryAfterMs
          && !error.message.includes("must stay private"),
      )
      assert.equal(calls, 1, `HTTP ${expected.status} must perform exactly one fetch`)
    }
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok cancels a rejected HTTP response body before returning terminal evidence", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  let cancelCalls = 0
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
    cancel() {
      cancelCalls += 1
    },
  }), {
    status: 429,
    headers: { "Retry-After": "1" },
  })) as typeof fetch

  try {
    await assert.rejects(
      invokeGrokResponsesTextModel(BASE_OPTIONS),
      (error: unknown) => error instanceof GrokResponsesError
        && error.code === "grok_http_error"
        && error.status === 429,
    )
    assert.equal(cancelCalls, 1)
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok wraps a raw pre-header fetch failure as sanitized network evidence without retrying", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  const upstream = new TypeError("fetch failed for https://secret.invalid/?api_key=do-not-emit")
  let calls = 0
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => {
    calls += 1
    throw upstream
  }) as typeof fetch

  try {
    await assert.rejects(
      invokeGrokResponsesTextModel(BASE_OPTIONS),
      (error: unknown) => error instanceof GrokResponsesError
        && error.code === "grok_network_error"
        && error.status === null
        && error.failureClass === "network_timeout"
        && error.retryAfterMs === null
        && error.retryable === true
        && error.cause === upstream
        && !error.message.includes("secret.invalid")
        && !error.message.includes("do-not-emit"),
    )
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok keeps an outbound authority refusal non-retryable and performs no fallback", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  const refusal = new CodevalancheOutboundHttpError(
    "address_forbidden",
    "Resolved address class is forbidden for this outbound class.",
  )
  let calls = 0
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => {
    calls += 1
    throw refusal
  }) as typeof fetch

  try {
    await assert.rejects(
      invokeGrokResponsesTextModel(BASE_OPTIONS),
      (error: unknown) => error instanceof GrokResponsesError
        && error.code === "grok_network_error"
        && error.failureClass === "unknown"
        && error.retryable === false
        && error.cause === refusal,
    )
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok rejects a terminal model that differs from the explicit selection", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => Response.json({
    id: "resp_grok_mismatch",
    model: "grok-3",
    output_text: "must not commit",
  })) as typeof fetch

  try {
    await assert.rejects(
      invokeGrokResponsesTextModel(BASE_OPTIONS),
      (error: unknown) => error instanceof GrokResponsesError
        && error.code === "grok_terminal_model_mismatch",
    )
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok preserves visible text in the partial-output envelope when terminal model evidence mismatches", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  const observed: string[] = []
  let calls = 0
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => {
    calls += 1
    return namedSseResponse([
      ["response.output_text.delta", {
        type: "response.output_text.delta",
        delta: "visible",
      }],
      ["response.completed", {
        type: "response.completed",
        response: {
          id: "resp_grok_stream_mismatch",
          model: "grok-3",
        },
      }],
    ])
  }) as typeof fetch

  try {
    await assert.rejects(
      invokeGrokResponsesTextModel({
        ...BASE_OPTIONS,
        onTextDelta: (delta) => observed.push(delta),
      }),
      (error: unknown) => error instanceof TextModelPartialOutputError
        && error.partialText === "visible"
        && error.aborted === false
        && error.cause instanceof GrokResponsesError
        && error.cause.code === "grok_terminal_model_mismatch",
    )
    assert.deepEqual(observed, ["visible"])
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok refuses structured, tool, multipart, reasoning, and unknown options before I/O", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  let calls = 0
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => {
    calls += 1
    throw new Error("Grok must not perform I/O for unsupported options")
  }) as typeof fetch

  try {
    await assert.rejects(
      grokProvider.invokeJsonSchema(BASE_OPTIONS, {} as never),
      (error: unknown) => error instanceof GrokResponsesError
        && error.code === "grok_json_schema_unsupported",
    )
    await assert.rejects(
      grokProvider.invokeToolCalling(BASE_OPTIONS, []),
      (error: unknown) => error instanceof GrokResponsesError
        && error.code === "grok_tool_calling_unsupported",
    )
    await assert.rejects(
      invokeGrokResponsesTextModel({
        ...BASE_OPTIONS,
        prompt: [{ type: "image", mimeType: "image/png", data: "abc" }],
      }),
      (error: unknown) => error instanceof GrokResponsesError
        && error.code === "grok_multipart_unsupported",
    )
    await assert.rejects(
      invokeGrokResponsesTextModel({ ...BASE_OPTIONS, reasoningEffort: "high" }),
      (error: unknown) => error instanceof GrokResponsesError
        && error.code === "grok_reasoning_unsupported",
    )
    await assert.rejects(
      invokeGrokResponsesTextModel({ ...BASE_OPTIONS, onStructuredTextDelta: () => {} }),
      (error: unknown) => error instanceof GrokResponsesError
        && error.code === "grok_option_unsupported",
    )
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok forwards the documented temperature and normalizes the documented usage breakdowns", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  let body: Record<string, unknown> = {}
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async (_url, init) => {
    body = JSON.parse(String((init as RequestInit | undefined)?.body ?? "{}"))
    return new Response(JSON.stringify({
      id: "resp_grok_temp",
      model: "grok-4",
      output_text: "ok",
      usage: {
        input_tokens: 40,
        output_tokens: 10,
        total_tokens: 50,
        input_tokens_details: { cached_tokens: 12 },
        output_tokens_details: { reasoning_tokens: 6 },
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } })
  }) as typeof fetch

  try {
    // `temperature` is a documented POST /v1/responses parameter, so Codevalanche's
    // agent-loop chat path (which always supplies one) is not refused.
    const result = await invokeGrokResponsesTextModel({ ...BASE_OPTIONS, temperature: 0.6 })
    assert.equal(body.temperature, 0.6)
    assert.equal(result.usage.provider, "grok")
    assert.equal(result.usage.inputTokens, 40)
    assert.equal(result.usage.outputTokens, 10)
    assert.equal(result.usage.cacheReadInputTokens, 12)
    assert.equal(result.usage.reasoningOutputTokens, 6)

    // An unset temperature must not acquire a Codevalanche-invented default.
    await invokeGrokResponsesTextModel(BASE_OPTIONS)
    assert.equal(Object.prototype.hasOwnProperty.call(body, "temperature"), false)
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok leaves absent usage breakdowns unknown rather than zero", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => new Response(JSON.stringify({
    id: "resp_grok_plain",
    model: "grok-4",
    output_text: "ok",
    usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
  }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch

  try {
    const result = await invokeGrokResponsesTextModel(BASE_OPTIONS)
    assert.equal(result.usage.cacheReadInputTokens, null)
    assert.equal(result.usage.reasoningOutputTokens, null)
    assert.equal(result.usage.cacheCreationInputTokens, null)
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok usage is read through the capability SPI door: a breakdown-only usage downgrades to absent, never a zero-billable row", async () => {
  // The kernel's downgrade is the observable difference between the SPI door
  // and the pre-kernel hand reader: a usage record naming ONLY the nested
  // cache/reasoning breakdowns has no billable token field, and the hand
  // reader surfaced those breakdowns on an otherwise-unavailable usage row.
  // Through the door the row stays fully UNKNOWN. This pin goes RED if the
  // runtime ever reverts to a hand-rolled reader above the door call — that is
  // the delete-the-line coverage for `extractGrokUsage`.
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => new Response(JSON.stringify({
    id: "resp_grok_breakdown_only",
    model: "grok-4",
    output_text: "ok",
    usage: {
      input_tokens_details: { cached_tokens: 12 },
      output_tokens_details: { reasoning_tokens: 6 },
    },
  }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch

  try {
    const result = await invokeGrokResponsesTextModel(BASE_OPTIONS)
    assert.equal(result.usage.inputTokens, null)
    assert.equal(result.usage.outputTokens, null)
    assert.equal(result.usage.totalTokens, null)
    assert.equal(
      result.usage.cacheReadInputTokens,
      null,
      "a breakdown with no billable token is not a usage report: downgraded to absent",
    )
    assert.equal(result.usage.reasoningOutputTokens, null)
    assert.equal(result.usage.source, "unavailable")
    assert.equal(
      result.usage.providerRequestId,
      "resp_grok_breakdown_only",
      "response identity is not usage: it survives an absent usage row",
    )
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("a usage-less Grok response stays UNKNOWN on every token field — never zero", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => new Response(JSON.stringify({
    id: "resp_grok_no_usage",
    model: "grok-4",
    output_text: "ok",
  }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch

  try {
    const result = await invokeGrokResponsesTextModel(BASE_OPTIONS)
    assert.equal(result.usage.inputTokens, null)
    assert.equal(result.usage.outputTokens, null)
    assert.equal(result.usage.totalTokens, null)
    assert.equal(result.usage.cacheReadInputTokens, null)
    assert.equal(result.usage.reasoningOutputTokens, null)
    assert.equal(result.usage.source, "unavailable")
    assert.equal(
      result.usage.providerRequestId,
      "resp_grok_no_usage",
      "response identity is not usage: it survives an absent usage row",
    )
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok turns a partial native stream into a non-retryable partial-output error", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  const observed: string[] = []
  let calls = 0
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => {
    calls += 1
    return namedSseResponse([
      ["response.output_text.delta", {
        type: "response.output_text.delta",
        delta: "partial",
      }],
      ["response.incomplete", {
        type: "response.incomplete",
        message: "token limit",
      }],
    ])
  }) as typeof fetch

  try {
    await assert.rejects(
      invokeGrokResponsesTextModel({
        ...BASE_OPTIONS,
        onTextDelta: (delta) => observed.push(delta),
      }),
      (error: unknown) => error instanceof TextModelPartialOutputError
        && error.partialText === "partial"
        && error.aborted === false,
    )
    assert.deepEqual(observed, ["partial"])
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok aborts the exact request and never retries", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  const controller = new AbortController()
  let calls = 0
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async (_url, init) => {
    calls += 1
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), { once: true })
    })
  }) as typeof fetch

  try {
    const pending = invokeGrokResponsesTextModel({ ...BASE_OPTIONS, signal: controller.signal })
    controller.abort("user_cancelled")
    await assert.rejects(pending, (error: unknown) => {
      return (error instanceof Error && (error.name === "AbortError" || "error" in error))
    })
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok caller cancellation closes an in-flight native stream after partial output", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  const controller = new AbortController()
  let cancelCalls = 0
  let firstDelta: (() => void) | undefined
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => {
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new TextEncoder().encode([
          "event: response.output_text.delta",
          'data: {"type":"response.output_text.delta","delta":"partial"}',
          "",
          "",
        ].join("\n")))
      },
      cancel() {
        cancelCalls += 1
      },
    })
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    })
  }) as typeof fetch

  try {
    const pending = invokeGrokResponsesTextModel({
      ...BASE_OPTIONS,
      signal: controller.signal,
      onTextDelta: () => firstDelta?.(),
    })
    await new Promise<void>((resolve) => { firstDelta = resolve })
    controller.abort("user_cancelled")
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof TextModelPartialOutputError
        && error.partialText === "partial"
        && error.aborted === true,
    )
    assert.equal(cancelCalls, 1)
  } finally {
    globalThis.fetch = previousFetch
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok response-headers timeout is typed, sanitized, and aborts exactly one request", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  const timers = installCapturedTimers()
  let calls = 0
  let requestSignal: AbortSignal | null = null
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async (_url, init) => {
    calls += 1
    requestSignal = init?.signal ?? null
    return await new Promise<Response>((_resolve, reject) => {
      const onAbort = () => reject(requestSignal?.reason ?? new DOMException("timeout", "AbortError"))
      if (init?.signal?.aborted) onAbort()
      else init?.signal?.addEventListener("abort", onAbort, { once: true })
    })
  }) as typeof fetch

  try {
    const pending = invokeGrokResponsesTextModel(BASE_OPTIONS)
    await flushMicrotasks()
    timers.fire(timers.onlyActive(30_000))
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof GrokResponsesError
        && error.code === "grok_timeout"
        && error.timeoutPhase === "response_headers"
        && error.failureClass === "network_timeout"
        && error.retryable === true
        && error.status === null
        && error.retryAfterMs === null,
    )
    assert.equal(calls, 1)
    assert.equal(requestSignal?.aborted, true)
    assert.ok(timers.all.some((timer) => timer.delayMs === 300_000), "the explicit total deadline must be armed")
  } finally {
    globalThis.fetch = previousFetch
    timers.restore()
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok JSON-body timeout starts after headers and remains a one-fetch network timeout", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  const timers = installCapturedTimers()
  let calls = 0
  let requestSignal: AbortSignal | null = null
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async (_url, init) => {
    calls += 1
    requestSignal = init?.signal ?? null
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: null,
      json: () => new Promise<never>((_resolve, reject) => {
        const onAbort = () => reject(requestSignal?.reason ?? new DOMException("timeout", "AbortError"))
        if (requestSignal?.aborted) onAbort()
        else requestSignal?.addEventListener("abort", onAbort, { once: true })
      }),
    } as Response
  }) as typeof fetch

  try {
    const pending = invokeGrokResponsesTextModel(BASE_OPTIONS)
    await flushMicrotasks()
    timers.fire(timers.onlyActive(30_000))
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof GrokResponsesError
        && error.code === "grok_timeout"
        && error.timeoutPhase === "json_body"
        && error.failureClass === "network_timeout"
        && error.retryable === true,
    )
    assert.equal(calls, 1)
    assert.equal(requestSignal?.aborted, true)
  } finally {
    globalThis.fetch = previousFetch
    timers.restore()
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok SSE first-event timeout is typed before any text becomes visible", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  const timers = installCapturedTimers()
  let calls = 0
  let cancelCalls = 0
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(new ReadableStream<Uint8Array>({
      cancel() {
        cancelCalls += 1
      },
    }), {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    })
  }) as typeof fetch

  try {
    const pending = invokeGrokResponsesTextModel({
      ...BASE_OPTIONS,
      onTextDelta: () => undefined,
    })
    await flushMicrotasks()
    timers.fire(timers.onlyActive(30_000))
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof GrokResponsesError
        && error.code === "grok_timeout"
        && error.timeoutPhase === "sse_idle"
        && error.failureClass === "network_timeout"
        && error.retryable === true,
    )
    assert.equal(calls, 1)
    assert.equal(cancelCalls, 1)
  } finally {
    globalThis.fetch = previousFetch
    timers.restore()
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok rearms SSE idle after complete events and preserves text on internal idle timeout", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  const timers = installCapturedTimers()
  let calls = 0
  let cancelCalls = 0
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
  let resolveDelta: (() => void) | null = null
  const deltaSeen = new Promise<void>((resolve) => { resolveDelta = resolve })
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => {
    calls += 1
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
      },
      cancel() {
        cancelCalls += 1
      },
    })
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    })
  }) as typeof fetch

  try {
    const pending = invokeGrokResponsesTextModel({
      ...BASE_OPTIONS,
      onTextDelta: () => resolveDelta?.(),
    })
    await flushMicrotasks()
    streamController?.enqueue(encodeNamedSseEvent("response.output_text.delta", {
      type: "response.output_text.delta",
      delta: "still visible",
    }))
    await deltaSeen
    const activeIdle = timers.onlyActive(30_000)
    timers.fire(activeIdle)
    const error = await readRejected(pending)
    assert.ok(error instanceof TextModelPartialOutputError)
    assert.equal(error.partialText, "still visible")
    assert.equal(error.aborted, false)
    assert.ok(error.cause instanceof GrokResponsesError)
    assert.equal(error.cause.code, "grok_timeout")
    assert.equal(error.cause.timeoutPhase, "sse_idle")
    assert.equal(error.cause.failureClass, "network_timeout")
    assert.equal(error.cause.retryable, true)
    assert.equal(calls, 1)
    assert.equal(cancelCalls, 1)
    const phaseTimers = timers.all.filter((timer) => timer.delayMs === 30_000)
    assert.ok(
      phaseTimers.length >= 3,
      "headers, first-event, and rearmed idle deadlines must be distinct timers",
    )
    assert.ok(
      phaseTimers.slice(0, -1).every((timer) => timer.cleared),
      "superseded phase deadlines must be cleared instead of killing an active stream",
    )
  } finally {
    globalThis.fetch = previousFetch
    timers.restore()
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

test("Grok total timeout remains explicit while SSE idle is rearmed", async () => {
  const previousKey = process.env.XAI_API_KEY
  const previousFetch = globalThis.fetch
  const timers = installCapturedTimers()
  let calls = 0
  let cancelCalls = 0
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
  let resolveDelta: (() => void) | null = null
  const deltaSeen = new Promise<void>((resolve) => { resolveDelta = resolve })
  process.env.XAI_API_KEY = "test-xai-key"
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
      },
      cancel() {
        cancelCalls += 1
      },
    }), {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    })
  }) as typeof fetch

  try {
    const pending = invokeGrokResponsesTextModel({
      ...BASE_OPTIONS,
      onTextDelta: () => resolveDelta?.(),
    })
    await flushMicrotasks()
    streamController?.enqueue(encodeNamedSseEvent("response.output_text.delta", {
      type: "response.output_text.delta",
      delta: "bounded",
    }))
    await deltaSeen
    const total = timers.active(300_000)[0]
    const timerToFire = total ?? timers.onlyActive(30_000)
    timers.fire(timerToFire)
    const error = await readRejected(pending)
    assert.ok(total, "the invocation must own a distinct 300s total deadline")
    assert.ok(error instanceof TextModelPartialOutputError)
    assert.equal(error.partialText, "bounded")
    assert.equal(error.aborted, false)
    assert.ok(error.cause instanceof GrokResponsesError)
    assert.equal(error.cause.timeoutPhase, "total")
    assert.equal(calls, 1)
    assert.equal(cancelCalls, 1)
  } finally {
    globalThis.fetch = previousFetch
    timers.restore()
    restoreEnv("XAI_API_KEY", previousKey)
  }
})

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

function encodeNamedSseEvent(event: string, data: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode([
    `event: ${event}`,
    `data: ${JSON.stringify(data)}`,
    "",
    "",
  ].join("\n"))
}

type CapturedTimer = {
  id: number
  delayMs: number
  cleared: boolean
  fired: boolean
  run: () => void
}

function installCapturedTimers() {
  const previousSetTimeout = globalThis.setTimeout
  const previousClearTimeout = globalThis.clearTimeout
  const all: CapturedTimer[] = []
  let nextId = 1

  globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (typeof handler !== "function") throw new TypeError("Captured timers require function handlers.")
    const timer: CapturedTimer = {
      id: nextId++,
      delayMs: Number(delay ?? 0),
      cleared: false,
      fired: false,
      run: () => handler(...args),
    }
    all.push(timer)
    return timer.id as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout
  globalThis.clearTimeout = ((timerId: ReturnType<typeof setTimeout>) => {
    const timer = all.find((candidate) => candidate.id === Number(timerId))
    if (timer) timer.cleared = true
  }) as typeof clearTimeout

  return {
    all,
    active(delayMs: number) {
      return all.filter((timer) => timer.delayMs === delayMs && !timer.cleared && !timer.fired)
    },
    onlyActive(delayMs: number) {
      const active = this.active(delayMs)
      assert.equal(active.length, 1, `expected one active ${delayMs}ms timer, got ${active.length}`)
      return active[0]!
    },
    fire(timer: CapturedTimer) {
      assert.equal(timer.cleared, false, "cannot fire a cleared timer")
      assert.equal(timer.fired, false, "cannot fire a timer twice")
      timer.fired = true
      timer.run()
    },
    restore() {
      globalThis.setTimeout = previousSetTimeout
      globalThis.clearTimeout = previousClearTimeout
    },
  }
}

async function flushMicrotasks(rounds = 6) {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve()
}

async function readRejected(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => { throw new Error("Expected promise to reject.") },
    (error) => error,
  )
}

function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}
