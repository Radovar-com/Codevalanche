import assert from "node:assert/strict"
import test from "node:test"

import * as jsonSchema from "../../lib/ai/jsonSchema.ts"
import { extractJsonCandidateFromLocalModelText } from "../../lib/ai/localJsonExtraction.ts"
import { createProvider } from "../../lib/ai/providers/baseProvider.ts"
import type { TextModelUsage } from "../../lib/ai/textModels.ts"

const UNAVAILABLE_USAGE: TextModelUsage = {
  provider: "openai",
  modelId: "openai:gpt-5-mini",
  providerRequestId: null,
  inputTokens: null,
  outputTokens: null,
  totalTokens: null,
  estimatedCostUsd: null,
  source: "unavailable",
}

test("the JSON schema entry owns the extractor used by local text models", () => {
  assert.equal(jsonSchema.extractJsonCandidateFromLocalModelText, extractJsonCandidateFromLocalModelText)
})

test("safeParseJsonObject extracts the first balanced object from model prose", () => {
  assert.deepEqual(
    jsonSchema.safeParseJsonObject([
      "<think>planning</think>",
      "Here is the JSON:",
      "```json",
      "{\"ok\":true,\"nested\":{\"count\":2}}",
      "```",
    ].join("\n")),
    { ok: true, nested: { count: 2 } },
  )
})

test("provider JSON schema path parses fenced JSON instead of raw provider text", async () => {
  const provider = createProvider("openai", async () => ({
    text: [
      "Sure, here is the structured result:",
      "```json",
      "{\"answer\":\"done\",\"confidence\":1}",
      "```",
    ].join("\n"),
    usage: UNAVAILABLE_USAGE,
  }))

  const result = await provider.invokeJsonSchema<{ answer: string; confidence: number }>({
    modelId: "openai:gpt-5-mini",
    prompt: "Return JSON",
    responseFormat: "json",
  }, {
    name: "Answer",
    schema: {
      type: "object",
      properties: {
        answer: { type: "string" },
        confidence: { type: "number" },
      },
      required: ["answer", "confidence"],
    },
  })

  assert.deepEqual(result.parsed, { answer: "done", confidence: 1 })
})

test("provider JSON schema parse failures use the same-model retry contract", async () => {
  let calls = 0
  const provider = createProvider("openai", async () => {
    calls += 1
    return {
      text: calls === 1 ? "Here is prose without JSON" : "{\"answer\":\"recovered\"}",
      usage: UNAVAILABLE_USAGE,
    }
  })

  const result = await provider.invokeJsonSchema<{ answer: string }>({
    modelId: "openai:gpt-5-mini",
    prompt: "Return JSON",
    responseFormat: "json",
  }, {
    name: "Answer",
    schema: {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
    },
  })

  assert.equal(calls, 2)
  assert.deepEqual(result.parsed, { answer: "recovered" })
})
