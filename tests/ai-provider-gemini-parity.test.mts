import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"
import { createProvider } from "../lib/ai/providers/baseProvider.ts"

import { toGeminiResponseSchema } from "../lib/ai/providers/geminiSchema.ts"
import {
  buildGeminiResponseSchema,
  buildGeminiContents,
  buildGeminiSystemInstruction,
  invokeGeminiNativeTextModel,
  invokeGeminiTextModelWithClient,
} from "../lib/ai/providers/nativeTextModels.ts"

test("Gemini Stop suppresses buffered SDK chunks and performs no replacement request", async () => {
  const controller = new AbortController()
  const observed: string[] = []
  let calls = 0
  let closed = false
  const provider = createProvider("gemini", options => invokeGeminiTextModelWithClient(options, {
    models: {
      async generateContent() { throw new Error("unexpected buffered request") },
      async generateContentStream(request) {
        calls++
        assert.equal((request.config as { abortSignal: unknown }).abortSignal, controller.signal)
        return (async function* () {
          try { yield { text: "first" }; yield { text: "obsolete" } }
          finally { closed = true }
        })()
      },
    },
  }))
  await assert.rejects(provider.invokeText({
    modelId: "gemini:gemini-2.5-flash", prompt: "Stop during output.", signal: controller.signal,
    onTextDelta(delta) { observed.push(delta); controller.abort() },
  }), { name: "AbortError" })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(observed, ["first"])
  assert.equal(calls, 1)
  assert.equal(closed, true)
})
import { TextModelPartialOutputError } from "../lib/ai/textModelPartialOutputError.ts"

test("Gemini rejects Claude-only reasoning efforts before credential/client work", async () => {
  const previousKey = process.env.GEMINI_API_KEY
  let clientCalls = 0
  delete process.env.GEMINI_API_KEY

  try {
    for (const reasoningEffort of ["max", "ultra"] as const) {
      await assert.rejects(
        invokeGeminiNativeTextModel({
          modelId: "gemini:gemini-2.5-pro",
          prompt: "fail closed",
          reasoningEffort,
        }),
        new RegExp(`gemini_reasoning_effort_unsupported:${reasoningEffort}`),
      )
      await assert.rejects(
        invokeGeminiTextModelWithClient({
          modelId: "gemini:gemini-2.5-pro",
          prompt: "fail closed",
          reasoningEffort,
        }, {
          models: {
            async generateContent() {
              clientCalls += 1
              return { text: "wrong" }
            },
            async generateContentStream() {
              clientCalls += 1
              return (async function* () {})()
            },
          },
        }),
        new RegExp(`gemini_reasoning_effort_unsupported:${reasoningEffort}`),
      )
    }
    assert.equal(clientCalls, 0)
  } finally {
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = previousKey
  }
})

test("Gemini response schema adapter removes unsupported JSON Schema keywords", () => {
  const schema = toGeminiResponseSchema({
    type: "object",
    additionalProperties: false,
    properties: {
      kind: {
        oneOf: [
          { const: "create" },
          { const: "modify" },
        ],
      },
      path: {
        type: "string",
        pattern: "^app/",
        minLength: 4,
        maxLength: 120,
        format: "uri-reference",
      },
      optionalText: {
        type: ["string", "null"],
        default: null,
      },
      scores: {
        type: "array",
        minItems: 1,
        maxItems: 3,
        uniqueItems: true,
        items: {
          type: "number",
          minimum: 0,
          maximum: 1,
        },
      },
    },
    required: ["kind", "path"],
  })

  assert.deepEqual(schema, {
    type: "object",
    additionalProperties: false,
    properties: {
      kind: {
        oneOf: [
          { type: "string", enum: ["create"] },
          { type: "string", enum: ["modify"] },
        ],
      },
      path: {
        type: "string",
        format: "uri-reference",
      },
      optionalText: {
        type: "string",
        nullable: true,
      },
      scores: {
        type: "array",
        minItems: 1,
        maxItems: 3,
        items: {
          type: "number",
          minimum: 0,
          maximum: 1,
        },
      },
    },
    required: ["kind", "path"],
  })
  assertNoUnsupportedGeminiSchemaKeys(schema)
})

test("Gemini response schema adapter preserves supported union schemas", () => {
  const schema = toGeminiResponseSchema({
    oneOf: [
      {
        type: "object",
        properties: { title: { type: "string" } },
      },
      {
        type: "object",
        properties: { count: { type: "number" } },
      },
    ],
  })

  assert.deepEqual(schema, {
    oneOf: [
      {
        type: "object",
        properties: { title: { type: "string" } },
      },
      {
        type: "object",
        properties: { count: { type: "number" } },
      },
    ],
  })
  assertNoUnsupportedGeminiSchemaKeys(schema)
})

test("Gemini native provider keeps system messages in systemInstruction, not user turns", async () => {
  const source = await fs.readFile("lib/ai/providers/nativeTextModels.ts", "utf8")

  assert.match(source, /systemInstruction:\s*buildGeminiSystemInstruction\(options\)/)
  assert.match(source, /responseJsonSchema/)
  assert.match(source, /filter\(\(message\) => message\.role !== "system"\)/)
  assert.match(source, /filter\(\(message\) => message\.role === "system"\)/)
})

test("Gemini native provider only sends responseJsonSchema when caller supplies jsonSchema", () => {
  assert.equal(buildGeminiResponseSchema({ responseFormat: "json" }), undefined)
  assert.deepEqual(
    buildGeminiResponseSchema({
      responseFormat: "json",
      jsonSchema: {
        name: "example",
        schema: {
          type: "object",
          properties: {
            summary: { type: "string" },
          },
        },
      },
    }),
    {
      type: "object",
      properties: {
        summary: { type: "string" },
      },
    },
  )
})

test("Gemini payload builder preserves structured message turns", () => {
  const contents = buildGeminiContents([
    { role: "system", content: "System rules stay out of contents." },
    { role: "user", content: "First request" },
    { role: "tool", toolName: "read_file", content: "Tool result" },
    { role: "user", content: "Second request" },
  ])

  assert.deepEqual(contents, [
    {
      role: "user",
      parts: [{ text: "First request" }],
    },
    {
      role: "user",
      parts: [{ text: "<tool_result name=\"read_file\">\nTool result\n</tool_result>" }],
    },
    {
      role: "user",
      parts: [{ text: "Second request" }],
    },
  ])
})

test("Gemini payload builder combines explicit and message-level system instructions", () => {
  const instruction = buildGeminiSystemInstruction({
    modelId: "gemini:gemini-2.5-flash",
    prompt: [
      { role: "system", content: "Message system rule." },
      { role: "user", content: "Do the task." },
    ],
    systemInstruction: "Root system rule.",
  })

  assert.equal(instruction, "Root system rule.\n\nMessage system rule.")
})

test("Gemini native text uses generateContentStream and forwards real chunks in order", async () => {
  const observed: string[] = []
  let bufferedCalls = 0
  const result = await invokeGeminiTextModelWithClient({
    modelId: "gemini:gemini-2.5-flash",
    prompt: "Stream this.",
    responseFormat: "text",
    onTextDelta: (delta) => observed.push(delta),
  }, {
    models: {
      async generateContent() {
        bufferedCalls += 1
        return { text: "wrong path" }
      },
      async generateContentStream() {
        return (async function* () {
          yield { text: "real ", responseId: "response-old" }
          yield {
            text: "stream",
            responseId: "response-with-usage",
            usageMetadata: {
              promptTokenCount: 3,
              candidatesTokenCount: 2,
              totalTokenCount: 5,
            },
          }
          yield { text: "", responseId: "response-final" }
        })()
      },
    },
  })

  assert.equal(bufferedCalls, 0)
  assert.deepEqual(observed, ["real ", "stream"])
  assert.equal(result.text, "real stream")
  assert.equal(result.usage.providerRequestId, "response-final")
  assert.equal(result.usage.totalTokens, 5)
})

test("Gemini structured JSON stays buffered and never leaks raw JSON deltas", async () => {
  const observed: string[] = []
  let streamCalls = 0
  const result = await invokeGeminiTextModelWithClient({
    modelId: "gemini:gemini-2.5-flash",
    prompt: "Return JSON.",
    responseFormat: "json",
    onTextDelta: (delta) => observed.push(delta),
  }, {
    models: {
      async generateContent() {
        return {
          text: "{\"ok\":true}",
          usageMetadata: { totalTokenCount: 4 },
        }
      },
      async generateContentStream() {
        streamCalls += 1
        return (async function* () {})()
      },
    },
  })

  assert.equal(result.text, "{\"ok\":true}")
  assert.equal(streamCalls, 0)
  assert.deepEqual(observed, [])
})

test("Gemini buffered responses preserve provider identity and distinguish malformed from empty output", async () => {
  for (const scenario of [
    {
      causeCode: "malformed_json",
      marker: /malformed json/i,
      generateContent: async () => JSON.parse("{not-json"),
    },
    {
      causeCode: "empty_response",
      marker: /empty response/i,
      generateContent: async () => ({ text: "" }),
    },
  ]) {
    await assert.rejects(
      invokeGeminiTextModelWithClient({
        modelId: "gemini:gemini-2.5-flash",
        prompt: "fail with exact provider truth",
      }, {
        models: {
          generateContent: scenario.generateContent,
          async generateContentStream() {
            return (async function* () {})()
          },
        },
      }),
      (error: unknown) => {
        const failure = error as Error & {
          providerId?: unknown
          failureClass?: unknown
          causeCode?: unknown
        }
        assert.equal(failure.providerId, "gemini")
        assert.equal(failure.failureClass, "schema_validation")
        assert.equal(failure.causeCode, scenario.causeCode)
        assert.match(failure.message, /gemini/i)
        assert.match(failure.message, scenario.marker)
        return true
      },
    )
  }
})

test("Gemini structured JSON streams only through the private structured observer", async () => {
  const structured: string[] = []
  const plain: string[] = []
  let bufferedCalls = 0
  const result = await invokeGeminiTextModelWithClient({
    modelId: "gemini:gemini-2.5-flash",
    prompt: "Return JSON.",
    responseFormat: "json",
    onTextDelta: (delta) => plain.push(delta),
    onStructuredTextDelta: (delta) => structured.push(delta),
  }, {
    models: {
      async generateContent() {
        bufferedCalls += 1
        return { text: "wrong path" }
      },
      async generateContentStream() {
        return (async function* () {
          yield { text: '{"summary":"safe"' }
          yield { text: ",\"files\":[]}" }
        })()
      },
    },
  })

  assert.equal(bufferedCalls, 0)
  assert.equal(result.text, '{"summary":"safe","files":[]}')
  assert.deepEqual(structured, ['{"summary":"safe"', ',"files":[]}'])
  assert.deepEqual(plain, [])
})

test("Gemini stream interruption surfaces typed partial output with latest usage", async () => {
  await assert.rejects(
    invokeGeminiTextModelWithClient({
      modelId: "gemini:gemini-2.5-flash",
      prompt: "Stream this.",
      onTextDelta: () => undefined,
    }, {
      models: {
        async generateContent() {
          throw new Error("buffered path must not run")
        },
        async generateContentStream() {
          return (async function* () {
            yield {
              text: "partial",
              responseId: "gemini_partial",
              usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 },
            }
            throw new Error("stream disconnected")
          })()
        },
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof TextModelPartialOutputError)
      assert.equal(error.partialText, "partial")
      assert.equal(error.usage?.providerRequestId, "gemini_partial")
      assert.equal(error.usage?.inputTokens, 3)
      assert.equal(error.usage?.outputTokens, 1)
      assert.equal(error.aborted, false)
      return true
    },
  )
})

test("Gemini usage is read through the capability SPI door: documented cache and thoughts fields survive to the usage row", async () => {
  // The pre-kernel Gemini-private reader dropped `cachedContentTokenCount` and
  // `thoughtsTokenCount` on the floor. Only the SPI parser reads them, so this
  // pin goes RED if the runtime ever reverts to a hand-rolled reader — that is
  // the delete-the-line coverage for the door call in `extractGeminiUsage`.
  const result = await invokeGeminiTextModelWithClient({
    modelId: "gemini:gemini-2.5-flash",
    prompt: "Buffered.",
  }, {
    models: {
      async generateContent() {
        return {
          text: "done",
          responseId: "gemini_door_receipt",
          usageMetadata: {
            promptTokenCount: 11,
            candidatesTokenCount: 3,
            totalTokenCount: 14,
            cachedContentTokenCount: 7,
            thoughtsTokenCount: 5,
          },
        }
      },
      async generateContentStream() {
        return (async function* () {})()
      },
    },
  })

  assert.equal(result.usage.providerRequestId, "gemini_door_receipt")
  assert.equal(result.usage.inputTokens, 11)
  assert.equal(result.usage.outputTokens, 3)
  assert.equal(result.usage.totalTokens, 14)
  assert.equal(result.usage.cacheReadInputTokens, 7)
  assert.equal(result.usage.reasoningOutputTokens, 5)
  assert.equal(result.usage.source, "provider")
})

test("Gemini streaming usage flows through the SPI door too, not only the buffered path", async () => {
  const result = await invokeGeminiTextModelWithClient({
    modelId: "gemini:gemini-2.5-flash",
    prompt: "Stream this.",
    responseFormat: "text",
    onTextDelta: () => undefined,
  }, {
    models: {
      async generateContent() {
        throw new Error("buffered path must not run")
      },
      async generateContentStream() {
        return (async function* () {
          yield {
            text: "streamed",
            responseId: "gemini_stream_door",
            usageMetadata: {
              promptTokenCount: 6,
              candidatesTokenCount: 4,
              totalTokenCount: 10,
              cachedContentTokenCount: 2,
              thoughtsTokenCount: 1,
            },
          }
        })()
      },
    },
  })

  assert.equal(result.usage.cacheReadInputTokens, 2)
  assert.equal(result.usage.reasoningOutputTokens, 1)
  assert.equal(result.usage.inputTokens, 6)
  assert.equal(result.usage.outputTokens, 4)
})

test("a usage-less Gemini response stays UNKNOWN on every token field — never zero", async () => {
  const result = await invokeGeminiTextModelWithClient({
    modelId: "gemini:gemini-2.5-flash",
    prompt: "Buffered.",
  }, {
    models: {
      async generateContent() {
        return { text: "done", responseId: "gemini_no_usage" }
      },
      async generateContentStream() {
        return (async function* () {})()
      },
    },
  })

  assert.equal(result.usage.inputTokens, null)
  assert.equal(result.usage.outputTokens, null)
  assert.equal(result.usage.totalTokens, null)
  assert.equal(result.usage.cacheReadInputTokens, null)
  assert.equal(result.usage.reasoningOutputTokens, null)
  assert.equal(result.usage.source, "unavailable")
  assert.equal(
    result.usage.providerRequestId,
    "gemini_no_usage",
    "response identity is not usage: it survives an absent usage row",
  )
})

function assertNoUnsupportedGeminiSchemaKeys(value: unknown) {
  const unsupported = new Set([
    "$schema",
    "allOf",
    "contains",
    "default",
    "dependentRequired",
    "dependentSchemas",
    "examples",
    "exclusiveMaximum",
    "exclusiveMinimum",
    "if",
    "maxLength",
    "minLength",
    "multipleOf",
    "not",
    "pattern",
    "patternProperties",
    "propertyNames",
    "readOnly",
    "then",
    "unevaluatedProperties",
    "uniqueItems",
    "writeOnly",
    "const",
  ])
  const stack = [value]
  while (stack.length > 0) {
    const candidate = stack.pop()
    if (Array.isArray(candidate)) {
      stack.push(...candidate)
      continue
    }
    if (!candidate || typeof candidate !== "object") {
      continue
    }
    for (const [key, child] of Object.entries(candidate)) {
      assert.equal(unsupported.has(key), false, `Unsupported Gemini schema key leaked: ${key}`)
      stack.push(child)
    }
  }
}
