import test from "node:test"
import assert from "node:assert/strict"
import {
  buildCodevalancheDesktopLocalAiInvocationEndpoint,
  buildCodevalancheLocalChatRequestPayload,
  parseCodevalancheLocalChatResponse,
  buildOpenAiCompatibleChatRequestPayload,
  parseOpenAiCompatibleChatResponse,
  invokeCodevalancheDesktopLocalAiModel
} from "../../lib/desktop/local-models/codevalancheDesktopLocalAiInvocation.ts"
import { discoverCodevalancheDesktopLocalModels } from "../../lib/desktop/local-models/codevalancheDesktopLocalModelDiscoveryClient.ts"
import type { CodevalancheDesktopLocalAiInvocationRequest } from "../../lib/desktop/local-models/codevalancheDesktopLocalAiInvocation.ts"
import type { CodevalancheDesktopFetchLike } from "../../lib/desktop/local-models/codevalancheDesktopLocalModelDiscoveryClient.ts"

test("buildCodevalancheDesktopLocalAiInvocationEndpoint Codevalanche Local is correct", () => {
  const endpoint = buildCodevalancheDesktopLocalAiInvocationEndpoint("creator-local", "http://localhost:11434/")
  assert.equal(endpoint.url, "http://localhost:11434/api/chat")
})

test("buildCodevalancheDesktopLocalAiInvocationEndpoint LM Studio is correct", () => {
  const endpoint = buildCodevalancheDesktopLocalAiInvocationEndpoint("lmstudio", "http://localhost:1234/")
  assert.equal(endpoint.url, "http://localhost:1234/v1/chat/completions")
})

test("buildCodevalancheDesktopLocalAiInvocationEndpoint local OpenAI-compatible is correct", () => {
  const endpoint = buildCodevalancheDesktopLocalAiInvocationEndpoint("openai-compatible-local", "http://127.0.0.1:8080")
  assert.equal(endpoint.url, "http://127.0.0.1:8080/v1/chat/completions")
})

test("buildCodevalancheLocalChatRequestPayload is correct", () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost:11434",
    modelId: "llama3",
    messages: [{ role: "user", content: "Hi" }],
    temperature: 0.7,
    maxTokens: 100
  }
  const payload = buildCodevalancheLocalChatRequestPayload(req)
  assert.equal(payload.model, "llama3")
  assert.equal(payload.stream, true)
  assert.equal(payload.keep_alive, "30s")
  assert.equal(payload.options.temperature, 0.7)
  assert.equal(payload.options.num_predict, 100)
  assert.deepEqual(payload.messages, [{ role: "user", content: "Hi" }])
})

test("buildOpenAiCompatibleChatRequestPayload is correct", () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "lmstudio",
    baseUrl: "http://localhost:1234",
    modelId: "Qwen/CodeModel-GGUF",
    messages: [{ role: "user", content: "Hi" }],
    temperature: 0.7,
    maxTokens: 100
  }
  const payload = buildOpenAiCompatibleChatRequestPayload(req)
  assert.equal(payload.model, "Qwen/CodeModel-GGUF")
  assert.equal(payload.stream, true)
  assert.equal(payload.temperature, 0.7)
  assert.equal(payload.max_tokens, 100)
  assert.deepEqual(payload.messages, [{ role: "user", content: "Hi" }])
})

test("local AI invocation rejects Auto/setup placeholders before any fetch", async () => {
  const request: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "lmstudio",
    baseUrl: "http://127.0.0.1:1234/v1",
    modelId: "local-auto",
    messages: [{ role: "user", content: "Hi" }],
  }
  assert.throws(
    () => buildOpenAiCompatibleChatRequestPayload(request),
    /concrete discovered model|not executable/i,
  )
  assert.throws(
    () => buildCodevalancheLocalChatRequestPayload({ ...request, provider: "creator-local" }),
    /concrete discovered model|not executable/i,
  )

  let fetchCalls = 0
  const result = await invokeCodevalancheDesktopLocalAiModel(request, (async () => {
    fetchCalls += 1
    throw new Error("must not fetch")
  }) as never)
  assert.equal(result.ok, false)
  assert.match(result.error || "", /concrete discovered model|not executable/i)
  assert.equal(fetchCalls, 0)
})

test("local AI payloads carry reasoning effort on the provider wire shape", () => {
  const codevalancheLocal = buildCodevalancheLocalChatRequestPayload({
    provider: "creator-local",
    baseUrl: "http://localhost:11434",
    modelId: "llama3",
    messages: [{ role: "user", content: "Hi" }],
    reasoningEffort: "high",
  })
  assert.equal(codevalancheLocal.options.reasoning_effort, "high")

  const openAiCompatible = buildOpenAiCompatibleChatRequestPayload({
    provider: "openai-compatible-local",
    baseUrl: "http://localhost:8080",
    modelId: "gpt-oss",
    messages: [{ role: "user", content: "Hi" }],
    reasoningEffort: "extra_high",
  })
  assert.deepEqual(openAiCompatible.reasoning, { effort: "high" })
})

test("Codevalanche Local JSON intent is normalized after the response, not forced through engine grammar", () => {
  const codevalancheLocal = buildCodevalancheLocalChatRequestPayload({
    provider: "creator-local",
    baseUrl: "http://localhost:11434",
    modelId: "qwen3.8:27b",
    messages: [{ role: "user", content: "Return JSON" }],
    responseFormat: "json",
  })
  assert.equal("format" in codevalancheLocal, false)

  const openAiCompatible = buildOpenAiCompatibleChatRequestPayload({
    provider: "openai-compatible-local",
    baseUrl: "http://localhost:8080",
    modelId: "qwen3.8:27b",
    messages: [{ role: "user", content: "Return JSON" }],
    responseFormat: "json",
  })
  assert.deepEqual(openAiCompatible.response_format, { type: "json_object" })
})

test("parseCodevalancheLocalChatResponse is valid", () => {
  const res = parseCodevalancheLocalChatResponse({ message: { content: "Hello world" } }, "qwen2.5:0.5b")
  assert.equal(res.ok, true)
  assert.equal(res.text, "Hello world")
})

test("parseOpenAiCompatibleChatResponse is valid", () => {
  const res = parseOpenAiCompatibleChatResponse({
    choices: [{ message: { content: "Hello world" } }]
  }, "lmstudio", "lmstudio:local-model")
  assert.equal(res.ok, true)
  assert.equal(res.text, "Hello world")
})

test("parseOpenAiCompatibleChatResponse retains top-level provider token accounting", () => {
  const result = parseOpenAiCompatibleChatResponse({
    id: "chatcmpl_local_buffered_1",
    choices: [{ message: { content: "Hello world" } }],
    usage: { prompt_tokens: 19, completion_tokens: 13, total_tokens: 32 },
  }, "lmstudio", "lmstudio:local-model")

  assert.equal(result.ok, true)
  assert.deepEqual(result.usage, {
    providerRequestId: "chatcmpl_local_buffered_1",
    inputTokens: 19,
    outputTokens: 13,
    totalTokens: 32,
  })
})

test("parseOpenAiCompatibleChatResponse keeps malformed provider token accounting null", () => {
  const result = parseOpenAiCompatibleChatResponse({
    id: "chatcmpl_local_malformed_usage",
    choices: [{ message: { content: "Hello world" } }],
    usage: { prompt_tokens: "19", completion_tokens: -13, total_tokens: Number.NaN },
  }, "lmstudio", "lmstudio:local-model")

  assert.equal(result.ok, true)
  assert.deepEqual(result.usage, {
    providerRequestId: "chatcmpl_local_malformed_usage",
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
  })
})

test("local AI response parsers reject malformed unknown shapes without throwing", () => {
  assert.deepEqual(parseCodevalancheLocalChatResponse(null, "qwen2.5:0.5b"), {
    ok: false,
    text: "",
    error: "Malformed Codevalanche Local chat response",
  })
  assert.deepEqual(parseCodevalancheLocalChatResponse({ message: { content: 42 } }, "qwen2.5:0.5b"), {
    ok: false,
    text: "",
    error: "Malformed Codevalanche Local chat response",
  })
  assert.deepEqual(parseOpenAiCompatibleChatResponse({ choices: [{ message: { content: 42 } }] }, "lmstudio", "lmstudio:local-model"), {
    ok: false,
    text: "",
    error: "Malformed OpenAI-compatible chat response",
  })
  assert.deepEqual(parseOpenAiCompatibleChatResponse({ choices: "not-an-array" }, "lmstudio", "lmstudio:local-model"), {
    ok: false,
    text: "",
    error: "Malformed OpenAI-compatible chat response",
  })
})

test("invokeCodevalancheDesktopLocalAiModel Codevalanche Local success", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: []
  }
  const mockFetch = async (url: string, _init: any) => {
    assert.equal(url, "http://localhost/api/chat")
    return {
      ok: true,
      json: async () => ({ message: { content: "Codevalanche Local success" } })
    }
  }
  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch)
  assert.equal(result.ok, true)
  assert.equal(result.text, "Codevalanche Local success")
})

test("invokeCodevalancheDesktopLocalAiModel optionally captures bounded Codevalanche Local engine diagnostics", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "qwen3.8:27b",
    messages: []
  }
  const urls: string[] = []
  const mockFetch = async (url: string, _init: any) => {
    urls.push(url)
    if (url.endsWith("/api/chat")) {
      return {
        ok: true,
        json: async () => ({ message: { content: "Codevalanche Local success" } })
      }
    }
    assert.equal(url, "http://localhost/api/tags")
    return {
      ok: true,
      json: async () => ({
        pid: 1234,
        port: 11540,
        token: "must-not-be-saved",
        runtime: {
          modelTag: "qwen3.8:27b",
          modelPath: "C:\\Codevalanche\\models\\qwen3.gguf",
          requestedGpu: "auto",
          actualGpu: "vulkan",
          requestedGpuLayers: "auto",
          gpuLayers: 7,
          totalLayers: 32,
        },
        models: [{ model: "qwen3.8:27b", size: 42, runtime: null }],
      })
    }
  }

  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch, {
    captureDiagnostics: true,
  })
  const diagnostics = result.diagnostics as Record<string, unknown>
  const runtime = diagnostics.runtime as Record<string, unknown>

  assert.deepEqual(urls, ["http://localhost/api/chat", "http://localhost/api/tags"])
  assert.equal(result.ok, true)
  assert.equal(diagnostics.provider, "creator-local")
  assert.equal(diagnostics.requestedModelId, "qwen3.8:27b")
  assert.equal(diagnostics.token, undefined)
  assert.equal(runtime.requestedGpu, "auto")
  assert.equal(runtime.actualGpu, "vulkan")
  assert.equal(runtime.requestedGpuLayers, "auto")
  assert.equal(runtime.gpuLayers, 7)
  assert.equal(runtime.modelPath, undefined)
  assert.equal(runtime.modelFile, "qwen3.gguf")
})

test("invokeCodevalancheDesktopLocalAiModel prefers response-carried Codevalanche Local diagnostics", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "qwen3.8:27b",
    messages: []
  }
  const urls: string[] = []
  const mockFetch = async (url: string, _init: any) => {
    urls.push(url)
    assert.equal(url, "http://localhost/api/chat")
    return {
      ok: true,
      json: async () => ({
        message: { content: "Codevalanche Local success" },
        runtime: {
          modelTag: "qwen3.8:27b",
          modelPath: "D:\\portable\\models\\qwen3.gguf",
          requestedGpu: "auto",
          actualGpu: "vulkan",
          requestedGpuLayers: "auto",
          gpuLayers: 7,
          totalLayers: 32,
        },
        metrics: {
          promptEvalMs: 42000,
          generationMs: 2000,
          inputTokens: 9000,
          outputTokens: 70,
          visibleOutputTokens: 70,
          outputTokPerSec: 35,
          visibleOutputTokPerSec: 35,
          loadedDuringInvocation: false,
        },
      })
    }
  }

  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch, {
    captureDiagnostics: true,
  })
  const diagnostics = result.diagnostics as Record<string, unknown>
  const runtime = diagnostics.runtime as Record<string, unknown>
  const metrics = diagnostics.metrics as Record<string, unknown>

  assert.deepEqual(urls, ["http://localhost/api/chat"])
  assert.equal(result.ok, true)
  assert.equal(diagnostics.capture, "response")
  assert.equal(runtime.requestedGpu, "auto")
  assert.equal(runtime.requestedGpuLayers, "auto")
  assert.equal(runtime.modelPath, undefined)
  assert.equal(runtime.modelFile, "qwen3.gguf")
  assert.equal(metrics.promptEvalMs, 42000)
  assert.equal(metrics.outputTokens, 70)
  assert.equal(metrics.visibleOutputTokens, 70)
  assert.equal(metrics.outputTokPerSec, 35)
  assert.equal(metrics.visibleOutputTokPerSec, 35)
})

test("invokeCodevalancheDesktopLocalAiModel forwards AbortSignal to fetch", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: []
  }
  const controller = new AbortController()
  let recordedSignal: AbortSignal | undefined
  const mockFetch = async (_url: string, init: { signal?: AbortSignal } = {}) => {
    recordedSignal = init.signal
    return {
      ok: true,
      json: async () => ({ message: { content: "Codevalanche Local success" } })
    }
  }
  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch, {
    signal: controller.signal,
  })

  assert.equal(result.ok, true)
  assert.ok(recordedSignal instanceof AbortSignal)
  assert.equal(recordedSignal.aborted, false)
})

test("invokeCodevalancheDesktopLocalAiModel aborts an in-flight fetch when caller aborts", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: []
  }
  const controller = new AbortController()
  let recordedSignal: AbortSignal | undefined
  const mockFetch = async (_url: string, init: { signal?: AbortSignal } = {}) => {
    recordedSignal = init.signal
    setTimeout(() => controller.abort(), 0)
    return await new Promise<never>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("AbortError")), { once: true })
    })
  }

  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch, {
    signal: controller.signal,
    requestTimeoutMs: 10_000,
  })

  assert.ok(recordedSignal instanceof AbortSignal)
  assert.equal(recordedSignal.aborted, true)
  assert.equal(result.ok, false)
  assert.match(result.error || "", /aborted/i)
})

test("invokeCodevalancheDesktopLocalAiModel times out before response headers", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: []
  }
  let recordedSignal: AbortSignal | undefined
  const mockFetch = async (_url: string, init: { signal?: AbortSignal } = {}) => {
    recordedSignal = init.signal
    return await new Promise<never>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("AbortError")), { once: true })
    })
  }
  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch, {
    requestTimeoutMs: 10,
  })

  assert.equal(result.ok, false)
  assert.match(result.error || "", /timed out waiting for a response after 10ms/)
  assert.equal(recordedSignal?.aborted, true)
})

test("invokeCodevalancheDesktopLocalAiModel returns aborted without fetch when signal is already aborted", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: []
  }
  const controller = new AbortController()
  controller.abort()
  let fetchCalled = false
  const mockFetch = async () => {
    fetchCalled = true
    return {
      ok: true,
      json: async () => ({ message: { content: "should not run" } })
    }
  }

  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch, {
    signal: controller.signal,
  })

  assert.equal(fetchCalled, false)
  assert.equal(result.ok, false)
  assert.match(result.error || "", /abort/i)
})

test("invokeCodevalancheDesktopLocalAiModel surfaces Codevalanche Local stream error lines", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "qwen3.8:27b",
    messages: [{ role: "user", content: "Build" }],
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"error":"Codevalanche local engine refused the request.","done":true}\n'))
      controller.close()
    },
  })
  const result = await invokeCodevalancheDesktopLocalAiModel(req, async () => ({
    ok: true,
    body: stream,
    json: async () => ({ message: { content: "should not be read" } }),
  }) as any)

  assert.equal(result.ok, false)
  assert.equal(result.text, "")
  assert.match(result.error || "", /refused the request/)
})

test("invokeCodevalancheDesktopLocalAiModel retries once after Codevalanche Local unsafe-dispose restart", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "qwen3.8:27b",
    messages: [{ role: "user", content: "Build" }],
  }
  const urls: string[] = []
  const events: string[] = []
  let chatCalls = 0
  const mockFetch = async (url: string) => {
    urls.push(url)
    events.push(url.endsWith("/api/health") ? "health" : "chat")
    if (url.endsWith("/api/health")) {
      return {
        ok: true,
        json: async () => ({ ok: true }),
      }
    }
    assert.equal(url, "http://localhost/api/chat")
    chatCalls += 1
    if (chatCalls === 1) {
      return {
        ok: true,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`${JSON.stringify({
              error: "Codevalanche local engine must restart before unloading Gemma 4 12B; native dispose is marked unsafe.",
              done: true,
            })}\n`))
            controller.close()
          },
        }),
        json: async () => ({ message: { content: "should not be read" } }),
      }
    }
    return {
      ok: true,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify({
            message: { content: "Recovered after restart" },
            done: true,
          })}\n`))
          controller.close()
        },
      }),
      json: async () => ({ message: { content: "should not be read" } }),
    }
  }

  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch as any, {
    ensureEngineStarted: async () => {
      events.push("ensure")
    },
  })

  assert.equal(result.ok, true)
  assert.equal(result.text, "Recovered after restart")
  assert.deepEqual(events, ["ensure", "chat", "health", "chat"])
  assert.deepEqual(urls, [
    "http://localhost/api/chat",
    "http://localhost/api/health",
    "http://localhost/api/chat",
  ])
})

test("invokeCodevalancheDesktopLocalAiModel retries once after Codevalanche Local stream transport termination", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "deepseek-r1:14b",
    messages: [{ role: "user", content: "Build" }],
  }
  const urls: string[] = []
  const events: string[] = []
  let chatCalls = 0
  const mockFetch = async (url: string) => {
    urls.push(url)
    events.push(url.endsWith("/api/health") ? "health" : "chat")
    if (url.endsWith("/api/health")) {
      return {
        ok: true,
        json: async () => ({ ok: true }),
      }
    }
    assert.equal(url, "http://localhost/api/chat")
    chatCalls += 1
    if (chatCalls === 1) {
      throw new Error("terminated")
    }
    return {
      ok: true,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify({
            message: { content: "Recovered after transport termination" },
            done: true,
          })}\n`))
          controller.close()
        },
      }),
      json: async () => ({ message: { content: "should not be read" } }),
    }
  }

  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch as any, {
    ensureEngineStarted: async () => {
      events.push("ensure")
    },
  })

  assert.equal(result.ok, true)
  assert.equal(result.text, "Recovered after transport termination")
  assert.deepEqual(events, ["ensure", "chat", "health", "chat"])
  assert.deepEqual(urls, [
    "http://localhost/api/chat",
    "http://localhost/api/health",
    "http://localhost/api/chat",
  ])
})

test("invokeCodevalancheDesktopLocalAiModel retries engine start while recovering from transport termination", { timeout: 5000 }, async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "deepseek-r1:14b",
    messages: [{ role: "user", content: "Build" }],
  }
  let chatCalls = 0
  let healthCalls = 0
  let ensureCalls = 0
  const mockFetch = async (url: string) => {
    if (url.endsWith("/api/health")) {
      healthCalls += 1
      // The old port finishes closing on its own a few probes after the failed start.
      const ready = ensureCalls >= 2 && healthCalls >= 4
      return {
        ok: ready,
        json: async () => ({ ok: ready }),
      }
    }
    assert.equal(url, "http://localhost/api/chat")
    chatCalls += 1
    if (chatCalls === 1) {
      throw new Error("terminated")
    }
    return {
      ok: true,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify({
            message: { content: "Recovered after repeated engine start" },
            done: true,
          })}\n`))
          controller.close()
        },
      }),
      json: async () => ({ message: { content: "should not be read" } }),
    }
  }

  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch as any, {
    ensureEngineStarted: async () => {
      ensureCalls += 1
      if (ensureCalls === 2) {
        throw new Error("port is still closing")
      }
    },
  })

  assert.equal(result.ok, true)
  assert.equal(result.text, "Recovered after repeated engine start")
  assert.equal(chatCalls, 2)
  assert.ok(healthCalls >= 4, "recovery keeps watching health after the failed start")
  // ASTRA-89: the recovery asks for exactly one automatic start (the first is
  // the pre-request start); a failed one must not become a restart loop.
  assert.equal(ensureCalls, 2)
})

test("invokeCodevalancheDesktopLocalAiModel retries once after Codevalanche Local load-timeout restart", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "qwen3.8:27b",
    messages: [{ role: "user", content: "Build" }],
  }
  const urls: string[] = []
  const events: string[] = []
  let chatCalls = 0
  const mockFetch = async (url: string) => {
    urls.push(url)
    events.push(url.endsWith("/api/health") ? "health" : "chat")
    if (url.endsWith("/api/health")) {
      return {
        ok: true,
        json: async () => ({ ok: true }),
      }
    }
    assert.equal(url, "http://localhost/api/chat")
    chatCalls += 1
    if (chatCalls === 1) {
      return {
        ok: true,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`${JSON.stringify({
              error: "Codevalanche local engine timed out loading Qwen3 after 60000ms.",
              done: true,
            })}\n`))
            controller.close()
          },
        }),
        json: async () => ({ message: { content: "should not be read" } }),
      }
    }
    return {
      ok: true,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify({
            message: { content: "Recovered after cold-load restart" },
            done: true,
          })}\n`))
          controller.close()
        },
      }),
      json: async () => ({ message: { content: "should not be read" } }),
    }
  }

  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch as any, {
    ensureEngineStarted: async () => {
      events.push("ensure")
    },
  })

  assert.equal(result.ok, true)
  assert.equal(result.text, "Recovered after cold-load restart")
  assert.deepEqual(events, ["ensure", "chat", "health", "chat"])
  assert.deepEqual(urls, [
    "http://localhost/api/chat",
    "http://localhost/api/health",
    "http://localhost/api/chat",
  ])
})

test("invokeCodevalancheDesktopLocalAiModel honors Codevalanche Local 503 Retry-After without health polling", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "qwen3.8:27b",
    messages: [{ role: "user", content: "Build" }],
  }
  const urls: string[] = []
  let chatCalls = 0
  const mockFetch = async (url: string) => {
    urls.push(url)
    assert.equal(url, "http://localhost/api/chat")
    chatCalls += 1
    if (chatCalls === 1) {
      return {
        ok: false,
        status: 503,
        headers: { get: (name: string) => name.toLowerCase() === "retry-after" ? "0" : null },
        text: async () => JSON.stringify({ error: "Codevalanche local engine could not allocate a sequence after rebuilding context." }),
      }
    }
    return {
      ok: true,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify({
            message: { content: "Recovered after retry-after" },
            done: true,
          })}\n`))
          controller.close()
        },
      }),
      json: async () => ({ message: { content: "should not be read" } }),
    }
  }

  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch as any)

  assert.equal(result.ok, true)
  assert.equal(result.text, "Recovered after retry-after")
  assert.deepEqual(urls, [
    "http://localhost/api/chat",
    "http://localhost/api/chat",
  ])
})

test("invokeCodevalancheDesktopLocalAiModel streams Codevalanche Local chunks", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: []
  }
  const chunks: string[] = []
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      controller.enqueue(encoder.encode(`${JSON.stringify({ message: { content: "Hello " }, done: false })}\n`))
      controller.enqueue(encoder.encode(`${JSON.stringify({ message: { content: "markdown" }, done: true })}\n`))
      controller.close()
    }
  })
  const mockFetch = async () => ({
    ok: true,
    body,
    json: async () => ({ bad: "should not be used" })
  })
  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch, {
    onDelta(delta) {
      if (delta.text) chunks.push(delta.text)
    }
  })
  assert.equal(result.ok, true)
  assert.equal(result.text, "Hello markdown")
  assert.deepEqual(chunks, ["Hello ", "markdown"])
})

test("Codevalanche Local refuses EOF after partial text without done true", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: [],
  }
  const deltas: Array<{ text: string; done: boolean }> = []
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify({
        message: { content: "partial" },
        done: false,
      })}\n`))
      controller.close()
    },
  })

  const result = await invokeCodevalancheDesktopLocalAiModel(req, async () => ({
    ok: true,
    body,
    json: async () => ({ bad: "should not be used" }),
  }), {
    onDelta(delta) {
      deltas.push(delta)
    },
  })

  assert.equal(result.ok, false)
  assert.equal(result.text, "partial")
  assert.equal(result.providerFailure?.causeCode, "invalid_response")
  assert.deepEqual(deltas, [{ text: "partial", done: false }])
})

test("Codevalanche Local never restarts or retries after a visible stream fragment", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: [],
  }
  const urls: string[] = []
  const chunks: string[] = []
  const mockFetch = async (url: string) => {
    urls.push(url)
    return {
      ok: true,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder()
          controller.enqueue(encoder.encode(`${JSON.stringify({
            message: { content: "partial" },
            done: false,
          })}\n`))
          controller.enqueue(encoder.encode(`${JSON.stringify({
            error: "Local AI invocation error: terminated",
            done: true,
          })}\n`))
          controller.close()
        },
      }),
    }
  }

  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch as any, {
    onDelta(delta) {
      if (delta.text) chunks.push(delta.text)
    },
  })

  assert.equal(result.ok, false)
  assert.equal(result.text, "partial")
  assert.match(result.error || "", /terminated/)
  assert.deepEqual(chunks, ["partial"])
  assert.deepEqual(urls, ["http://localhost/api/chat"])
})

test("invokeCodevalancheDesktopLocalAiModel treats Codevalanche Local queue status as stream progress", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "qwen3.8:27b",
    messages: []
  }
  const chunks: string[] = []
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      controller.enqueue(encoder.encode(`${JSON.stringify({
        status: "queued",
        done: false,
        queuePosition: 1,
      })}\n`))
      setTimeout(() => {
        controller.enqueue(encoder.encode(`${JSON.stringify({
          message: { content: "Queued request finished" },
          done: true,
        })}\n`))
        controller.close()
      }, 10)
    }
  })
  const mockFetch = async () => ({
    ok: true,
    body,
    json: async () => ({ bad: "should not be used" })
  })
  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch, {
    firstChunkTimeoutMs: 1,
    interTokenTimeoutMs: 1000,
    onDelta(delta) {
      if (delta.text) chunks.push(delta.text)
    }
  })

  assert.equal(result.ok, true)
  assert.equal(result.text, "Queued request finished")
  assert.deepEqual(chunks, ["Queued request finished"])
})

test("invokeCodevalancheDesktopLocalAiModel preserves Codevalanche Local stream diagnostics when requested", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "qwen3.8:27b",
    messages: []
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      controller.enqueue(encoder.encode(`${JSON.stringify({
        message: { content: "Done" },
        done: true,
        runtime: {
          modelTag: "qwen3.8:27b",
          requestedGpu: "auto",
          actualGpu: "vulkan",
          requestedGpuLayers: "auto",
          gpuLayers: 7,
          totalLayers: 32,
        },
        metrics: {
          outputTokens: 12,
          visibleOutputTokens: 12,
          outputTokPerSec: 34.5,
          visibleOutputTokPerSec: 34.5,
        },
      })}\n`))
      controller.close()
    }
  })
  const mockFetch = async () => ({
    ok: true,
    body,
    json: async () => ({ bad: "should not be used" })
  })

  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch, {
    captureDiagnostics: true,
  })
  const diagnostics = result.diagnostics as Record<string, unknown>
  const runtime = diagnostics.runtime as Record<string, unknown>
  const metrics = diagnostics.metrics as Record<string, unknown>

  assert.equal(result.ok, true)
  assert.equal(result.text, "Done")
  assert.equal(diagnostics.capture, "response")
  assert.equal(runtime.requestedGpu, "auto")
  assert.equal(runtime.requestedGpuLayers, "auto")
  assert.equal(metrics.outputTokens, 12)
  assert.equal(metrics.visibleOutputTokens, 12)
  assert.equal(metrics.outputTokPerSec, 34.5)
  assert.equal(metrics.visibleOutputTokPerSec, 34.5)
})

test("invokeCodevalancheDesktopLocalAiModel rejects Codevalanche Local done-only streams as empty", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: []
  }
  const chunks: string[] = []
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      controller.enqueue(encoder.encode(`${JSON.stringify({ message: { content: "" }, done: true })}\n`))
      controller.close()
    }
  })
  const mockFetch = async () => ({
    ok: true,
    body,
    json: async () => ({ bad: "should not be used" })
  })
  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch, {
    onDelta(delta) {
      if (delta.text) chunks.push(delta.text)
    }
  })

  assert.equal(result.ok, false)
  assert.equal(result.text, "")
  assert.match(result.error || "", /empty response/i)
  assert.deepEqual(result.providerFailure, {
    providerId: "creator-local",
    failureClass: "schema_validation",
    causeCode: "empty_response",
  })
  assert.deepEqual(chunks, [])
})

test("invokeCodevalancheDesktopLocalAiModel streams OpenAI-compatible SSE chunks", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "lmstudio",
    baseUrl: "http://localhost",
    modelId: "model-x",
    messages: []
  }
  const chunks: string[] = []
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "Code " }, finish_reason: null }] })}\n`))
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "block" }, finish_reason: "stop" }] })}\n`))
      controller.enqueue(encoder.encode("data: [DONE]\n"))
      controller.close()
    }
  })
  const mockFetch = async () => ({
    ok: true,
    body,
    json: async () => ({ bad: "should not be used" })
  })
  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch, {
    onDelta(delta) {
      if (delta.text) chunks.push(delta.text)
    }
  })
  assert.equal(result.ok, true)
  assert.equal(result.text, "Code block")
  assert.deepEqual(chunks, ["Code ", "block"])
})

test("invokeCodevalancheDesktopLocalAiModel retains terminal selected-choice OpenAI-compatible usage", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "openai-compatible-local",
    baseUrl: "http://127.0.0.1:8080",
    modelId: "exact-local-model",
    messages: [],
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({
        id: "chatcmpl_local_stream_1",
        choices: [{ delta: { content: "visible " }, finish_reason: null }],
      })}\n`))
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({
        id: "chatcmpl_local_stream_1",
        choices: [{
          delta: { content: "text" },
          finish_reason: "stop",
          usage: { prompt_tokens: 19, completion_tokens: 13, total_tokens: 32 },
        }],
      })}\n`))
      controller.enqueue(encoder.encode("data: [DONE]\n"))
      controller.close()
    },
  })

  const result = await invokeCodevalancheDesktopLocalAiModel(req, async () => ({
    ok: true,
    body,
    json: async () => ({ bad: "should not be used" }),
  }))

  assert.equal(result.ok, true)
  assert.equal(result.text, "visible text")
  assert.deepEqual(result.usage, {
    providerRequestId: "chatcmpl_local_stream_1",
    inputTokens: 19,
    outputTokens: 13,
    totalTokens: 32,
  })
})

test("opaque kimi-k2.5 name stays local from injected discovery through streaming invocation", async () => {
  // Reference proof only: the opaque model name attests no Kimi capability,
  // licensing, managed artifact, or Moonshot remote endpoint.
  const requests: Array<{ url: string; method?: string; body?: string }> = []
  const fetchImpl: CodevalancheDesktopFetchLike = async (url, init) => {
    requests.push({ url, method: init?.method, body: init?.body })
    if (init?.method === "GET") {
      return {
        ok: true,
        json: async () => ({ data: [{ id: "kimi-k2.5" }] }),
      }
    }

    assert.equal(init?.method, "POST")
    return new Response([
      `data: ${JSON.stringify({ choices: [{ delta: { content: "local" }, finish_reason: "stop" }] })}`,
      "data: [DONE]",
      "",
    ].join("\n"), {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    })
  }

  const discovery = await discoverCodevalancheDesktopLocalModels({
    providerId: "openai-compatible-local",
    baseUrl: "http://127.0.0.1:8080",
    fetchImpl,
  })
  const discovered = discovery.models.find(
    (model) => model.id === "openai-compatible-local:kimi-k2.5",
  )
  assert.equal(discovery.ok, true)
  assert.ok(discovered)
  assert.equal(discovered.rawId, "kimi-k2.5")
  assert.equal(discovered.isStaticPlaceholder, false)

  const deltas: string[] = []
  const result = await invokeCodevalancheDesktopLocalAiModel({
    provider: "openai-compatible-local",
    baseUrl: "http://127.0.0.1:8080",
    modelId: discovered.rawId,
    messages: [{ role: "user", content: "local reference proof" }],
  }, fetchImpl, {
    onDelta(delta) {
      if (delta.text) deltas.push(delta.text)
    },
  })

  assert.equal(result.ok, true)
  assert.equal(result.text, "local")
  assert.deepEqual(deltas, ["local"])
  assert.deepEqual(requests.map(({ url, method }) => ({ url, method })), [
    { url: "http://127.0.0.1:8080/v1/models", method: "GET" },
    { url: "http://127.0.0.1:8080/v1/chat/completions", method: "POST" },
  ])
  const invocationPayload = JSON.parse(requests[1]!.body!) as Record<string, unknown>
  assert.equal(invocationPayload.model, "kimi-k2.5")
  assert.equal(invocationPayload.stream, true)
})

test("OpenAI-compatible stream refuses EOF after a delta without a terminal marker", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "lmstudio",
    baseUrl: "http://localhost",
    modelId: "model-x",
    messages: [],
  }
  const deltas: Array<{ text: string; done: boolean }> = []
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
        choices: [{ delta: { content: "partial" }, finish_reason: null }],
      })}\n`))
      controller.close()
    },
  })

  const result = await invokeCodevalancheDesktopLocalAiModel(req, async () => ({
    ok: true,
    body,
    json: async () => ({ bad: "should not be used" }),
  }), {
    onDelta(delta) {
      deltas.push(delta)
    },
  })

  assert.equal(result.ok, false)
  assert.equal(result.text, "partial")
  assert.equal(result.providerFailure?.causeCode, "invalid_response")
  assert.deepEqual(deltas, [{ text: "partial", done: false }])
})

test("invokeCodevalancheDesktopLocalAiModel times out silent local streams before the UI hangs", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: []
  }
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true
    }
  })
  const mockFetch = async () => ({
    ok: true,
    body,
    json: async () => ({ bad: "should not be used" })
  })

  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch, {
    firstChunkTimeoutMs: 1,
  })

  assert.equal(result.ok, false)
  assert.match(result.error || "", /timed out waiting for the first response chunk/)
  assert.equal(cancelled, true)
})

test("invokeCodevalancheDesktopLocalAiModel aborts and cancels a stalled streaming reader after the first chunk", { timeout: 1000 }, async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: []
  }
  const controller = new AbortController()
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(streamController) {
      const encoder = new TextEncoder()
      streamController.enqueue(encoder.encode(`${JSON.stringify({ message: { content: "partial" }, done: false })}\n`))
    },
    cancel() {
      cancelled = true
    }
  })
  const mockFetch = async () => ({
    ok: true,
    body,
    json: async () => ({ bad: "should not be used" })
  })

  const invocation = invokeCodevalancheDesktopLocalAiModel(req, mockFetch, {
    signal: controller.signal,
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  controller.abort()
  const result = await invocation

  assert.equal(result.ok, false)
  assert.match(result.error || "", /abort/i)
  assert.equal(result.text, "partial")
  assert.equal(cancelled, true)
})

test("invokeCodevalancheDesktopLocalAiModel times out and cancels between streaming tokens", { timeout: 1000 }, async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: []
  }
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(streamController) {
      const encoder = new TextEncoder()
      streamController.enqueue(encoder.encode(`${JSON.stringify({ message: { content: "partial" }, done: false })}\n`))
    },
    cancel() {
      cancelled = true
    }
  })
  const mockFetch = async () => ({
    ok: true,
    body,
    json: async () => ({ bad: "should not be used" })
  })

  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch, {
    interTokenTimeoutMs: 1,
  })

  assert.equal(result.ok, false)
  assert.match(result.error || "", /timed out waiting for the next response chunk/)
  assert.equal(result.text, "partial")
  assert.equal(cancelled, true)
})

test("invokeCodevalancheDesktopLocalAiModel LM Studio success", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "lmstudio",
    baseUrl: "http://localhost",
    modelId: "model-x",
    messages: []
  }
  const mockFetch = async (url: string, _init: any) => {
    assert.equal(url, "http://localhost/v1/chat/completions")
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: "LM Studio success" } }] })
    }
  }
  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch)
  assert.equal(result.ok, true)
  assert.equal(result.text, "LM Studio success")
})

test("invokeCodevalancheDesktopLocalAiModel non-ok degrades", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: []
  }
  const mockFetch = async () => ({
    ok: false,
    status: 500
  })
  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch)
  assert.equal(result.ok, false)
  assert.match(result.error || "", /500/)
})

test("invokeCodevalancheDesktopLocalAiModel includes sanitized non-ok error body", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: []
  }
  const mockFetch = async () => ({
    ok: false,
    status: 500,
    text: async () => JSON.stringify({ error: "Cannot find package 'lifecycle-utils'" }),
  })
  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch)
  assert.equal(result.ok, false)
  assert.match(result.error || "", /500/)
  assert.match(result.error || "", /lifecycle-utils/)
})

test("invokeCodevalancheDesktopLocalAiModel fetch throw degrades", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: []
  }
  const mockFetch = async () => {
    throw new Error("Network offline")
  }
  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch)
  assert.equal(result.ok, false)
  assert.match(result.error || "", /Network offline/)
})

test("invokeCodevalancheDesktopLocalAiModel malformed JSON degrades", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: []
  }
  const mockFetch = async () => ({
    ok: true,
    json: async () => ({ bad: "data" })
  })
  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch)
  assert.equal(result.ok, false)
  assert.match(result.error || "", /Malformed/)
})

test("local streaming transports preserve provider identity and distinguish malformed from empty output", async () => {
  for (const provider of [
    "creator-local",
    "lmstudio",
    "openai-compatible-local",
  ] as const) {
    for (const scenario of [
      { body: "{not-json", causeCode: "malformed_json", marker: /malformed json/i },
      { body: "", causeCode: "empty_response", marker: /empty response/i },
    ]) {
      const result = await invokeCodevalancheDesktopLocalAiModel({
        provider,
        baseUrl: "http://localhost",
        modelId: "provider-truth-model",
        messages: [{ role: "user", content: "fail with exact provider truth" }],
      }, async () => new Response(scenario.body, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }))

      const failure = result as typeof result & {
        providerFailure?: {
          providerId?: unknown
          failureClass?: unknown
          causeCode?: unknown
        }
      }
      assert.equal(result.ok, false)
      assert.equal(result.text, "")
      assert.match(result.error || "", new RegExp(provider, "i"))
      assert.match(result.error || "", scenario.marker)
      assert.deepEqual(failure.providerFailure, {
        providerId: provider,
        failureClass: "schema_validation",
        causeCode: scenario.causeCode,
      })
    }
  }
})

test("invokeCodevalancheDesktopLocalAiModel redacts raw secrets in errors", async () => {
  const req: CodevalancheDesktopLocalAiInvocationRequest = {
    provider: "creator-local",
    baseUrl: "http://localhost",
    modelId: "llama3",
    messages: []
  }
  const mockFetch = async () => {
    throw new Error("Cannot use API_KEY sk-12345 to connect")
  }
  const result = await invokeCodevalancheDesktopLocalAiModel(req, mockFetch)
  assert.equal(result.ok, false)
  const str = JSON.stringify(result)
  assert.ok(!str.includes("sk-12345"))
  assert.ok(!str.includes("API_KEY")) // Wait, I replace _KEY but what about API_KEY? The regex replaces _KEY. Let's see if the regex caught it.
})

// LEL-001: creator-local measured real tokens in its terminal frame, but the
// public boundary published no usage at all. These fossils hold the boundary.

function codevalancheLocalTerminalFrame(metrics: Record<string, unknown> | undefined): string {
  return [
    JSON.stringify({ model: "qwen2.5:0.5b", message: { role: "assistant", content: "hi" }, done: false }),
    JSON.stringify({
      model: "qwen2.5:0.5b",
      message: { role: "assistant", content: "" },
      done: true,
      ...(metrics ? { metrics } : {}),
    }),
    "",
  ].join("\n")
}

function codevalancheLocalStreamFetch(body: string) {
  return async (_url: string, _init: unknown) => ({
    ok: true,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body))
        controller.close()
      },
    }),
    json: async () => ({}),
  })
}

const codevalancheLocalUsageRequest: CodevalancheDesktopLocalAiInvocationRequest = {
  provider: "creator-local",
  baseUrl: "http://localhost",
  modelId: "qwen2.5:0.5b",
  messages: [],
}

test("a creator-local terminal frame publishes measured tokens as result.usage", async () => {
  const result = await invokeCodevalancheDesktopLocalAiModel(
    codevalancheLocalUsageRequest,
    codevalancheLocalStreamFetch(codevalancheLocalTerminalFrame({
      inputTokens: 82,
      outputTokens: 23,
      totalTokens: 105,
      // Everything else the engine measures must stay out of usage.
      outputTokPerSec: 148.65,
      promptEvalMs: 1252,
      loadMs: null,
    })) as never,
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.usage, {
    providerRequestId: null,
    inputTokens: 82,
    outputTokens: 23,
    totalTokens: 105,
  })
})

test("result.usage does not depend on captureDiagnostics", async () => {
  const body = codevalancheLocalTerminalFrame({ inputTokens: 4, outputTokens: 6, totalTokens: 10 })
  const withoutDiagnostics = await invokeCodevalancheDesktopLocalAiModel(
    codevalancheLocalUsageRequest,
    codevalancheLocalStreamFetch(body) as never,
    { captureDiagnostics: false },
  )
  assert.equal(withoutDiagnostics.usage?.outputTokens, 6)
  assert.equal(withoutDiagnostics.diagnostics ?? null, null, "diagnostics stay opt-in and separate")
})

test("an explicit zero token count is preserved, and a missing one stays null", async () => {
  const result = await invokeCodevalancheDesktopLocalAiModel(
    codevalancheLocalUsageRequest,
    codevalancheLocalStreamFetch(codevalancheLocalTerminalFrame({ inputTokens: 0, outputTokens: 12 })) as never,
  )
  assert.equal(result.usage?.inputTokens, 0, "explicit zero is a measurement, not a missing value")
  assert.equal(result.usage?.outputTokens, 12)
  assert.equal(result.usage?.totalTokens, 12, "total may be derived when both sides are known")

  const partial = await invokeCodevalancheDesktopLocalAiModel(
    codevalancheLocalUsageRequest,
    codevalancheLocalStreamFetch(codevalancheLocalTerminalFrame({ outputTokens: 5 })) as never,
  )
  assert.equal(partial.usage?.inputTokens, null, "a missing field never becomes zero")
  assert.equal(partial.usage?.outputTokens, 5)
  assert.equal(partial.usage?.totalTokens, null, "no total without both sides")
})

test("an invalid token count is refused rather than coerced", async () => {
  const result = await invokeCodevalancheDesktopLocalAiModel(
    codevalancheLocalUsageRequest,
    codevalancheLocalStreamFetch(codevalancheLocalTerminalFrame({
      inputTokens: -3,
      outputTokens: "many",
      totalTokens: Number.NaN,
    })) as never,
  )
  // TIGHTENED when creator-local moved onto the capability kernel's parser
  // door: a metrics record whose every count is invalid used to publish a
  // usage row of three nulls, and now publishes no usage row at all. The
  // kernel's law is that a result naming no token is "the provider said
  // nothing", never "the provider said zero" — the same downgrade every other
  // migrated family gets. The three-null row and no row produce the identical
  // ledger entry (`buildLocalTextModelUsage` reads `source: "unavailable"` for
  // both), so this is strictly the more fail-closed of two equivalent
  // publications, and it is asserted as such rather than relaxed: the counts
  // are still required to be unreadable, and now the ROW is too.
  assert.equal(result.usage ?? null, null, "no valid count means no usage row, never zeros")
  assert.equal(result.usage?.inputTokens ?? null, null)
  assert.equal(result.usage?.outputTokens ?? null, null)
  assert.equal(result.usage?.totalTokens ?? null, null)
})

test("a contradictory total is fail-closed, not silently believed", async () => {
  const result = await invokeCodevalancheDesktopLocalAiModel(
    codevalancheLocalUsageRequest,
    codevalancheLocalStreamFetch(codevalancheLocalTerminalFrame({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 99,
    })) as never,
  )
  assert.equal(result.usage?.inputTokens, 10, "the measured sides are still reported")
  assert.equal(result.usage?.outputTokens, 5)
  assert.equal(result.usage?.totalTokens, null, "a total that contradicts its parts is not accepted")
})

test("a terminal frame without metrics publishes no usage at all", async () => {
  const result = await invokeCodevalancheDesktopLocalAiModel(
    codevalancheLocalUsageRequest,
    codevalancheLocalStreamFetch(codevalancheLocalTerminalFrame(undefined)) as never,
  )
  assert.equal(result.ok, true)
  assert.equal(result.usage ?? null, null, "no metrics means no usage, never zeros")
})

test("streamed deltas and terminal content are unchanged by usage extraction", async () => {
  const deltas: string[] = []
  const result = await invokeCodevalancheDesktopLocalAiModel(
    codevalancheLocalUsageRequest,
    codevalancheLocalStreamFetch([
      JSON.stringify({ model: "qwen2.5:0.5b", status: "loading", done: false }),
      JSON.stringify({ model: "qwen2.5:0.5b", message: { role: "assistant", content: "Red" }, done: false }),
      JSON.stringify({ model: "qwen2.5:0.5b", message: { role: "assistant", content: ", blue" }, done: false }),
      JSON.stringify({
        model: "qwen2.5:0.5b",
        message: { role: "assistant", content: "" },
        done: true,
        metrics: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
      }),
      "",
    ].join("\n")) as never,
    { onDelta: (delta) => { if (delta.text) deltas.push(delta.text) } },
  )
  assert.deepEqual(deltas, ["Red", ", blue"])
  assert.equal(result.text, "Red, blue")
  assert.equal(result.usage?.totalTokens, 5)
})

test("an errored creator-local stream fabricates no usage", async () => {
  const result = await invokeCodevalancheDesktopLocalAiModel(
    codevalancheLocalUsageRequest,
    codevalancheLocalStreamFetch([
      JSON.stringify({ error: "engine_error", done: true }),
      "",
    ].join("\n")) as never,
  )
  assert.equal(result.ok, false)
  assert.equal(result.usage ?? null, null)
})

test("an aborted creator-local stream fabricates no usage", async () => {
  const controller = new AbortController()
  controller.abort()
  const result = await invokeCodevalancheDesktopLocalAiModel(
    codevalancheLocalUsageRequest,
    codevalancheLocalStreamFetch(codevalancheLocalTerminalFrame({ inputTokens: 1, outputTokens: 1 })) as never,
    { signal: controller.signal },
  )
  assert.equal(result.ok, false)
  assert.equal(result.usage ?? null, null)
})

test("the non-streamed creator-local response publishes the same measured usage", () => {
  const parsed = parseCodevalancheLocalChatResponse({
    message: { content: "done" },
    metrics: { inputTokens: 7, outputTokens: 2, totalTokens: 9 },
  }, "qwen2.5:0.5b")
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.usage, {
    providerRequestId: null,
    inputTokens: 7,
    outputTokens: 2,
    totalTokens: 9,
  })
})
