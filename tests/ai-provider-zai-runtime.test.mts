import assert from "node:assert/strict"
import test from "node:test"

import { invokeZaiTextModel } from "../lib/ai/providers/zaiTextModelRuntime.ts"
import { createProvider } from "../lib/ai/providers/baseProvider.ts"
import {
  type TextModelReasoningEffort,
} from "../lib/ai/textModels.ts"
import { parseOptionalTextModelReasoningEffort } from "../lib/ai/textModelInvocationValidation.ts"

/**
 * Was `normalizeCodevalancheDesktopTextChatSelection` from
 * `lib/desktop/codevalancheDesktopTextChatRequest.ts`, which went with Quick Chat in
 * 0de444e14. Inlined here, byte-for-byte from the deleted implementation, rather
 * than dropped — the block below is the Z.ai ROUTE-TO-RUNTIME proof, and the
 * normalizer is only how it feeds a selection in. Losing the proof to keep a
 * dependency on a retired module would be the wrong trade.
 *
 * `parseOptionalTextModelReasoningEffort` is still live and does the real work,
 * so this stays honest: it is the same validation the product uses, not a
 * test-local approximation of it.
 */
function normalizeCodevalancheDesktopTextChatSelection(input: {
  modelId?: unknown
  reasoningEffort?: unknown
}) {
  return {
    modelId: typeof input.modelId === "string" && input.modelId.trim()
      ? input.modelId.trim().slice(0, 160)
      : "auto",
    reasoningEffort: parseOptionalTextModelReasoningEffort(input.reasoningEffort),
  }
}
import { CODEVALANCHE_DESKTOP_ZAI_MODELS } from "../lib/desktop/codevalancheDesktopModelPickerBridge.ts"
import { CODEVALANCHE_MODEL_CAPABILITY_MANIFEST } from "../lib/ai/modelRoutingCapabilityManifest.ts"
import { CODEVALANCHE_ZAI_MODEL_CAPABILITIES } from "../lib/ai/providers/zaiModelReasoningContract.ts"
import {
  getChatModelAvailableIntelligence,
  getChatModelIntelligenceLabel,
  getChatModelReasoningControlLabel,
} from "../app/studio/_components/codevalancheChatModelPolicy.ts"
import {
  createCodevalancheOutboundFetch,
  createCodevalancheOutboundHttpClient,
  CodevalancheOutboundHttpError,
  type CodevalancheOutboundFetchInit,
} from "../lib/runtime/codevalancheOutboundHttpClient.ts"

type CapturedRequest = { url: string; headers: Record<string, string>; body: string }

function stubFetchOk(): { captured: CapturedRequest | null; calls: number; restore: () => void } {
  const original = globalThis.fetch
  const state: { captured: CapturedRequest | null; calls: number } = { captured: null, calls: 0 }
  globalThis.fetch = (async (
    url: string,
    init: { headers?: Record<string, string>; body?: string },
  ) => {
    state.calls += 1
    state.captured = {
      url: String(url),
      headers: init?.headers ?? {},
      body: init?.body ?? "",
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          id: "msg_zai_1",
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 10, output_tokens: 20 },
        }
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
    get calls() {
      return state.calls
    },
    restore() {
      globalThis.fetch = original
    },
  } as { captured: CapturedRequest | null; calls: number; restore: () => void }
}

function stubFetchStatus(status: number, body: string): { restore: () => void } {
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    return {
      ok: false,
      status,
      async json() {
        return {}
      },
      async text() {
        return body
      },
    }
  }) as unknown as typeof fetch
  return {
    restore() {
      globalThis.fetch = original
    },
  }
}

function withEnv(
  entries: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const previous: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(entries)) {
    previous[key] = process.env[key]
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
  return fn().finally(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  })
}

const ZAI_PROMPT = { modelId: "zai:glm-5.2", prompt: "hi", maxOutputTokens: 64_000 } as const

type ZaiTestDependencies = NonNullable<Parameters<typeof invokeZaiTextModel>[1]> & {
  readonly outboundFetch?: (
    url: string,
    init?: CodevalancheOutboundFetchInit,
  ) => Promise<Response>
}

function invokeZaiUnderTest(
  options: Parameters<typeof invokeZaiTextModel>[0],
  dependencies: ZaiTestDependencies = {},
) {
  return invokeZaiTextModel(options, {
    ...dependencies,
    outboundFetch: dependencies.outboundFetch
      ?? ((url, init) => globalThis.fetch(url, init as RequestInit)),
  } as Parameters<typeof invokeZaiTextModel>[1])
}

test("Z.ai reasoning policy exposes the exact model-aware label matrix", () => {
  assert.deepEqual(
    CODEVALANCHE_DESKTOP_ZAI_MODELS.map(({ id, label }) => ({ id, label })),
    [
      { id: "zai:glm-5.2", label: "GLM-5.2" },
      { id: "zai:glm-5-turbo", label: "GLM-5-Turbo" },
    ],
  )
  // The levels and their names are ZCode's, so they belong to the route ZCode
  // runs (Coding Plan); the `zai` API-key route is Claude Code's gateway, where
  // Claude Code declares none (tests/codevalanche-reasoning-harness-vocabulary.test.mts).
  for (const glm of [{ id: "zai:glm-5.2" }, { id: "zai:glm-5.2", harnessId: "claude-code" }]) {
    assert.deepEqual(getChatModelAvailableIntelligence(glm), [])
  }
  for (const prefix of ["zai-plan"] as const) {
    const glm = { id: `${prefix}:glm-5.2` }
    assert.deepEqual(getChatModelAvailableIntelligence(glm), ["low", "high", "extra_high"])
    assert.deepEqual(
      getChatModelAvailableIntelligence(glm).map((level) => getChatModelIntelligenceLabel(glm, level)),
      ["No thinking", "High", "Max"],
    )
    const turbo = { id: `${prefix}:glm-5-turbo` }
    assert.deepEqual(getChatModelAvailableIntelligence(turbo), ["low", "high"])
    assert.deepEqual(
      getChatModelAvailableIntelligence(turbo).map((level) => getChatModelIntelligenceLabel(turbo, level)),
      ["Off", "On"],
    )
    assert.equal(getChatModelReasoningControlLabel(turbo), "Reasoning")
  }
})

test("GLM-5-Turbo publishes the exact provider maximum in provider and routing contracts", () => {
  assert.equal(
    CODEVALANCHE_ZAI_MODEL_CAPABILITIES.find(({ modelId }) => modelId === "glm-5-turbo")?.maxOutputTokens,
    131_072,
  )
  assert.equal(
    CODEVALANCHE_MODEL_CAPABILITY_MANIFEST.find(({ modelId }) => modelId === "zai:glm-5-turbo")?.maxOutputTokens,
    131_072,
  )
})

test("zai:glm-5.2 posts to the Z.ai URL with Bearer auth and strips the prefix in the body", async () => {
  const stub = stubFetchOk()
  try {
    await withEnv(
      { ZAI_API_KEY: "zai-secret-key" },
      async () => {
        const result = await invokeZaiUnderTest({ ...ZAI_PROMPT })
        assert.equal(
          stub.captured?.url,
          "https://api.z.ai/api/anthropic/v1/messages",
        )
        assert.equal(
          stub.captured?.headers["Authorization"],
          "Bearer zai-secret-key",
        )
        assert.equal(stub.captured?.headers["x-api-key"], undefined)
        const body = JSON.parse(stub.captured?.body ?? "{}")
        assert.equal(body.model, "glm-5.2")
        assert.equal(result.usage.provider, "zai")
      },
    )
  } finally {
    stub.restore()
  }
})

test("Z.ai pins one buffered request to the canonical remote_api door and preserves qualified usage identity", async () => {
  const originalFetch = globalThis.fetch
  const controller = new AbortController()
  const observedDeltas: string[] = []
  let ambientFetchCalls = 0
  let outboundCalls = 0
  let outboundClass: string | null = null
  let captured: { url: string; init?: CodevalancheOutboundFetchInit } | null = null
  globalThis.fetch = (async () => {
    ambientFetchCalls += 1
    throw new Error("ambient_fetch_must_not_run")
  }) as typeof fetch

  try {
    await withEnv({ ZAI_API_KEY: "zai-door-secret" }, async () => {
      const result = await invokeZaiUnderTest({
        ...ZAI_PROMPT,
        signal: controller.signal,
        onTextDelta: (delta) => observedDeltas.push(delta),
      }, {
        outboundFetch: createCodevalancheOutboundFetch("remote_api", {
          async fetch(kind, url, init) {
            outboundCalls += 1
            outboundClass = kind
            captured = { url, init }
            return Response.json({
              id: "msg_zai_door",
              content: [{ type: "text", text: "ok" }],
              usage: { input_tokens: 2, output_tokens: 1 },
            })
          },
        }),
      })

      assert.equal(result.text, "ok")
      assert.equal(result.usage.provider, "zai")
      assert.equal(result.usage.modelId, "zai:glm-5.2")
      assert.equal(result.diagnostics, undefined, "Z.ai must not fabricate executed-model evidence")
    })

    assert.equal(ambientFetchCalls, 0)
    assert.equal(outboundCalls, 1)
    assert.equal(outboundClass, "remote_api")
    assert.equal(captured?.url, "https://api.z.ai/api/anthropic/v1/messages")
    assert.equal(captured?.init?.method, "POST")
    assert.equal(captured?.init?.redirect, undefined)
    assert.equal(captured?.init?.signal, controller.signal)
    assert.equal(new Headers(captured?.init?.headers).get("authorization"), "Bearer zai-door-secret")
    assert.equal(JSON.parse(String(captured?.init?.body ?? "{}")).model, "glm-5.2")
    assert.deepEqual(observedDeltas, [], "Z.ai remains buffered until native SSE is attested")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("Z.ai caller cancellation settles the one canonical request without fallback", async () => {
  const originalFetch = globalThis.fetch
  const controller = new AbortController()
  const abortError = new Error("Codevalanche cancelled Z.ai")
  let ambientFetchCalls = 0
  let outboundCalls = 0
  let observedSignal: AbortSignal | null | undefined
  let requestEntered!: () => void
  const entered = new Promise<void>((resolve) => { requestEntered = resolve })
  globalThis.fetch = (async () => {
    ambientFetchCalls += 1
    throw new Error("ambient_fetch_must_not_run")
  }) as typeof fetch

  try {
    await withEnv({ ZAI_API_KEY: "zai-abort-key" }, async () => {
      const invocation = invokeZaiUnderTest({ ...ZAI_PROMPT, signal: controller.signal }, {
        outboundFetch: async (_url, init) => {
          outboundCalls += 1
          observedSignal = init?.signal
          requestEntered()
          if (init?.signal?.aborted) throw init.signal.reason
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
          })
        },
      })
      // Exercise cancellation of an observed in-flight request. Cancelling
      // during async preflight correctly performs zero outbound calls.
      await entered
      controller.abort(abortError)
      await assert.rejects(invocation, (error: unknown) => error === abortError)
    })
    assert.equal(ambientFetchCalls, 0)
    assert.equal(outboundCalls, 1)
    assert.equal(observedSignal, controller.signal)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("Z.ai exposes terminal sanitized remote phase-timeout evidence", async () => {
  let outboundCalls = 0
  await withEnv({ ZAI_API_KEY: "zai-timeout-secret" }, async () => {
    await assert.rejects(
      invokeZaiUnderTest({ ...ZAI_PROMPT }, {
        async outboundFetch() {
          outboundCalls += 1
          throw new CodevalancheOutboundHttpError(
            "response_headers_timeout",
            "provider payload secret must not escape",
          )
        },
      }),
      (error: unknown) => {
        const failure = error as Error & {
          code?: unknown
          status?: unknown
          failureClass?: unknown
          retryable?: unknown
        }
        assert.equal(failure.code, "zai_network_error")
        assert.equal(failure.status, null)
        assert.equal(failure.failureClass, "network_timeout")
        assert.equal(failure.retryable, false)
        assert.equal(failure.message.includes("provider payload secret"), false)
        return true
      },
    )
  })
  assert.equal(outboundCalls, 1)
})

test("Z.ai reports a terminal request-size failure before remote_api network dispatch", async () => {
  let resolverCalls = 0
  let dispatchCalls = 0
  const outboundFetch = createCodevalancheOutboundFetch(
    "remote_api",
    createCodevalancheOutboundHttpClient({
      async resolve() {
        resolverCalls += 1
        return [{ address: "8.8.8.8", family: 4 }]
      },
      async dispatch() {
        dispatchCalls += 1
        return Response.json({
          id: "must_not_dispatch",
          content: [{ type: "text", text: "must not dispatch" }],
        })
      },
    }),
  )
  const secret = "zai-oversized-prompt-secret"

  await withEnv({ ZAI_API_KEY: "zai-size-key" }, async () => {
    await assert.rejects(
      invokeZaiTextModel({
        ...ZAI_PROMPT,
        prompt: `${secret}${"x".repeat(4 * 1024 * 1024)}`,
      }, { outboundFetch }),
      (error: unknown) => {
        const failure = error as Error & {
          code?: unknown
          status?: unknown
          failureClass?: unknown
          retryable?: unknown
        }
        assert.equal(failure.code, "zai_request_too_large")
        assert.equal(failure.status, null)
        assert.equal(failure.failureClass, "schema_validation")
        assert.equal(failure.retryable, false)
        assert.equal(failure.message.includes(secret), false)
        return true
      },
    )
  })

  assert.equal(resolverCalls, 0)
  assert.equal(dispatchCalls, 0)
})

test("Z.ai's registry-equivalent provider makes one terminal transient attempt", async () => {
  let physicalAttempts = 0
  const provider = createProvider("zai", (options) => invokeZaiTextModel(options, {
    async outboundFetch() {
      physicalAttempts += 1
      throw new CodevalancheOutboundHttpError(
        "response_headers_timeout",
        "provider timeout detail must stay private",
      )
    },
  }))

  await withEnv({ ZAI_API_KEY: "zai-one-attempt-key" }, async () => {
    await assert.rejects(
      provider.invokeText({ ...ZAI_PROMPT }),
      (error: unknown) => {
        const failure = error as { failureClass?: unknown; retryable?: unknown }
        assert.equal(failure.failureClass, "network_timeout")
        assert.equal(failure.retryable, false)
        return true
      },
    )
  })

  assert.equal(physicalAttempts, 1)
})

test("Z.ai route selection reaches the runtime and fetch with the exact raw model-specific body", async () => {
  const cases = [
    {
      modelId: "zai:glm-5.2",
      reasoningEffort: "low",
      expected: { thinking: { type: "disabled" } },
    },
    {
      modelId: "zai:glm-5.2",
      reasoningEffort: "high",
      expected: { reasoning_effort: "high", thinking: { type: "enabled" } },
    },
    {
      modelId: "zai:glm-5.2",
      reasoningEffort: "extra_high",
      expected: { reasoning_effort: "max", thinking: { type: "enabled" } },
    },
    {
      modelId: "zai:glm-5-turbo",
      reasoningEffort: "low",
      expected: { thinking: { type: "disabled" } },
    },
    {
      modelId: "zai:glm-5-turbo",
      reasoningEffort: "high",
      expected: { thinking: { type: "enabled" } },
    },
  ] satisfies readonly {
    modelId: string
    reasoningEffort: TextModelReasoningEffort
    expected: Record<string, unknown>
  }[]

  for (const item of cases) {
    const stub = stubFetchOk()
    try {
      await withEnv({
        ZAI_API_KEY: "zai-secret-key",
        CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH: undefined,
        CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH: undefined,
      }, async () => {
        const selection = normalizeCodevalancheDesktopTextChatSelection({
          modelId: item.modelId,
          reasoningEffort: item.reasoningEffort,
        })
        await invokeZaiUnderTest({
          modelId: selection.modelId,
          prompt: "hi",
          reasoningEffort: selection.reasoningEffort,
          maxOutputTokens: item.modelId === "zai:glm-5.2" ? 64_000 : 131_072,
        })
        const body = JSON.parse(stub.captured?.body ?? "{}")
        assert.deepEqual(
          body,
          {
            model: item.modelId.slice("zai:".length),
            max_tokens: item.modelId === "zai:glm-5.2" ? 64_000 : 131_072,
            temperature: 0.1,
            messages: [{ role: "user", content: "hi" }],
            ...item.expected,
          },
        )
        for (const forbidden of ["budgetTokens", "budget_tokens", "effort"]) {
          assert.equal(Object.hasOwn(body, forbidden), false, `${item.modelId}:${forbidden}`)
        }
      })
    } finally {
      stub.restore()
    }
  }
})

test("Z.ai rejects unsupported model/effort combinations before fetch", async () => {
  const cases = [
    { modelId: "zai:glm-5.2", reasoningEffort: "medium", error: /zai_reasoning_effort_unsupported:glm-5\.2:medium/ },
    { modelId: "zai:glm-5-turbo", reasoningEffort: "extra_high", error: /zai_reasoning_effort_unsupported:glm-5-turbo:extra_high/ },
    { modelId: "zai:glm-5-turbo", reasoningEffort: "ultra", error: /zai_reasoning_effort_unsupported:glm-5-turbo:ultra/ },
    { modelId: "zai:glm-unknown", reasoningEffort: "high", error: /zai_model_unsupported/ },
  ] satisfies readonly {
    modelId: string
    reasoningEffort: TextModelReasoningEffort
    error: RegExp
  }[]
  for (const item of cases) {
    const stub = stubFetchOk()
    try {
      await withEnv({ ZAI_API_KEY: "zai-secret-key" }, async () => {
        await assert.rejects(() => invokeZaiUnderTest({
          modelId: item.modelId,
          prompt: "hi",
          reasoningEffort: item.reasoningEffort,
        }), item.error)
        assert.equal(stub.calls, 0)
      })
    } finally {
      stub.restore()
    }
  }
})

test("GLM-5-Turbo accepts 131072 exactly and rejects larger output before credential or fetch", async () => {
  const allowed = stubFetchOk()
  try {
    await withEnv({ ZAI_API_KEY: "zai-secret-key" }, async () => {
      await invokeZaiUnderTest({
        modelId: "zai:glm-5-turbo",
        prompt: "hi",
        reasoningEffort: "high",
        maxOutputTokens: 131_072,
      })
      assert.equal(JSON.parse(allowed.captured?.body ?? "{}").max_tokens, 131_072)
    })
  } finally {
    allowed.restore()
  }

  const rejected = stubFetchOk()
  try {
    await withEnv({ ZAI_API_KEY: undefined }, async () => {
      await assert.rejects(
        () => invokeZaiUnderTest({
          modelId: "zai:glm-5-turbo",
          prompt: "hi",
          reasoningEffort: "high",
          maxOutputTokens: 131_073,
        }),
        /zai_max_output_tokens_unsupported:glm-5-turbo:131073:131072/,
      )
      assert.equal(rejected.calls, 0)
    })
  } finally {
    rejected.restore()
  }
})

test("GLM-5-Turbo rejects malformed output limits before credential or fetch", async () => {
  const previousKey = process.env.ZAI_API_KEY
  delete process.env.ZAI_API_KEY
  let fetchCalls = 0
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => {
    fetchCalls += 1
    throw new Error("fetch_must_not_run")
  }
  try {
    for (const maxOutputTokens of [0, -1, 1.5, Number.NaN]) {
      await assert.rejects(
        invokeZaiUnderTest({
          modelId: "zai:glm-5-turbo",
          prompt: "Reject malformed output limits.",
          reasoningEffort: "high",
          maxOutputTokens,
        }),
        /zai_max_output_tokens_invalid/,
      )
    }
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.ZAI_API_KEY
    else process.env.ZAI_API_KEY = previousKey
  }
})

test("Z.ai rejects an unknown model without an effort before credential lookup or fetch", async () => {
  const stub = stubFetchOk()
  try {
    await withEnv({ ZAI_API_KEY: undefined, ZAI_PLAN_TOKEN: undefined }, async () => {
      await assert.rejects(
        () => invokeZaiUnderTest({ modelId: "zai:glm-unknown", prompt: "hi" }),
        /zai_model_unsupported/,
      )
      assert.equal(stub.calls, 0)
    })
  } finally {
    stub.restore()
  }
})

test("zai BYOK uses the provider-published native maximum and keeps independent sampling behavior", async () => {
  const stub = stubFetchOk()
  try {
    await withEnv({ ZAI_API_KEY: "zai-secret-key" }, async () => {
      await invokeZaiUnderTest({
        modelId: "zai:glm-5-turbo",
        prompt: "hi",
        reasoningEffort: "high",
        temperature: 0.6,
      })
      const body = JSON.parse(stub.captured?.body ?? "{}")
      assert.equal(body.temperature, 0.6)
      assert.equal(body.max_tokens, 131_072)
      assert.notEqual(body.max_tokens, 4096)
      assert.deepEqual(body.thinking, { type: "enabled" })
    })
  } finally {
    stub.restore()
  }
})

test("zai BYOK fails closed when a model has no attested native maximum", async () => {
  const stub = stubFetchOk()
  try {
    await withEnv({ ZAI_API_KEY: "zai-secret-key" }, async () => {
      await assert.rejects(() => invokeZaiUnderTest({
        modelId: "zai:glm-5.2",
        prompt: "hi",
        reasoningEffort: "extra_high",
      }), /zai_byok_native_max_tokens_unattested:glm-5\.2/u)
      assert.equal(stub.calls, 0)
    })
  } finally {
    stub.restore()
  }
})

test("missing ZAI_API_KEY for zai: throws a zai_api_key_missing error", async () => {
  await withEnv({ ZAI_API_KEY: undefined }, async () => {
    await assert.rejects(
      () => invokeZaiUnderTest({ ...ZAI_PROMPT }),
      /zai_api_key_missing/,
    )
  })
})

test("Z.ai normalizes HTTP auth, quota, and provider failures as terminal structured errors", async () => {
  const cases = [
    { status: 401, body: '{"error":"unauthorized"}', code: "zai_not_signed_in", failureClass: "auth" },
    { status: 429, body: '{"error":"rate limited"}', code: "zai_quota_unavailable", failureClass: "rate_limit" },
    { status: 503, body: '{"error":"unavailable"}', code: "zai_request_failed", failureClass: "provider_5xx" },
  ] as const

  for (const item of cases) {
    const stub = stubFetchStatus(item.status, item.body)
    try {
      await withEnv({ ZAI_API_KEY: "zai-secret-key" }, async () => {
        await assert.rejects(
          () => invokeZaiUnderTest({ ...ZAI_PROMPT }),
          (error: unknown) => {
            const failure = error as Error & {
              code?: unknown
              status?: unknown
              failureClass?: unknown
              retryable?: unknown
            }
            assert.equal(failure.code, item.code)
            assert.equal(failure.status, item.status)
            assert.equal(failure.failureClass, item.failureClass)
            assert.equal(failure.retryable, false)
            return true
          },
        )
      })
    } finally {
      stub.restore()
    }
  }
})

test("Z.ai malformed and empty responses preserve typed truth through the provider wrapper", async () => {
  for (const scenario of [
    { body: "{not-json", causeCode: "malformed_json" },
    { body: "", causeCode: "empty_response" },
  ] as const) {
    let calls = 0
    const provider = createProvider("zai", (options) => invokeZaiTextModel(options, {
      async outboundFetch() {
        calls += 1
        return new Response(scenario.body, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      },
    }))

    await withEnv({ ZAI_API_KEY: "zai-secret-key" }, async () => {
      await assert.rejects(
        provider.invokeText({ ...ZAI_PROMPT }),
          (error: unknown) => {
            const failure = error as Error & {
              providerId?: unknown
              failureClass?: unknown
              causeCode?: unknown
            }
            assert.equal(failure.providerId, "zai")
            assert.equal(failure.failureClass, "schema_validation")
            assert.equal(failure.causeCode, scenario.causeCode)
            return true
          },
        )
    })
    assert.equal(calls, 1)
  }
})

test("error messages never contain the credential", async () => {
  const secret = "super-secret-do-not-leak"
  const stub = stubFetchStatus(500, `{"error":"boom","key":"${secret}"}`)
  try {
    await withEnv({ ZAI_API_KEY: secret }, async () => {
      await assert.rejects(
        () => invokeZaiUnderTest({ ...ZAI_PROMPT }),
        (error: Error) => {
          assert.equal(
            error.message.includes(secret),
            false,
            "credential leaked into error message",
          )
          return true
        },
      )
    })
  } finally {
    stub.restore()
  }
})
