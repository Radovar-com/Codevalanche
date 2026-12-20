import assert from "node:assert/strict"
import test from "node:test"

import { invokeMoonshotChatCompletionsTextModel } from "../../lib/ai/providers/moonshotChatCompletionsRuntime.ts"
import { MOONSHOT_KIMI_K3_MODEL_ID } from "../../lib/ai/providers/moonshotModelContract.ts"
import {
  buildOpenAiChatMessages,
  serializeTextModelPromptForMeasurement,
  serializeTextModelPromptForProvider,
  TextModelAssistantTurnUnsupportedError,
  type TextModelMessage,
} from "../../lib/ai/textModelMessages.ts"
import {
  createRecordingOutboundDoor,
  decodeDispatchedJson,
} from "../helpers/codevalancheOutboundRecordingDoor.mts"

/**
 * Measurement serialization must measure assistant turns without refusing
 * them. Provider serializers still decide whether a family can carry the role
 * safely; Moonshot can, while flattening providers must fail closed.
 */

const ASSISTANT_TEXT = "the model's own earlier answer"

function assistantTranscript(): TextModelMessage[] {
  return [
    { role: "user", content: "q1" },
    { role: "assistant", content: ASSISTANT_TEXT },
    { role: "user", content: "q2" },
  ]
}

function chatCompletionResponse(): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl_blast_radius",
      model: "kimi-k3",
      choices: [{ message: { content: "ok" } }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  )
}

async function withMoonshotKey<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.MOONSHOT_API_KEY
  process.env.MOONSHOT_API_KEY = "hermetic-blast-radius-key"
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.MOONSHOT_API_KEY
    else process.env.MOONSHOT_API_KEY = previous
  }
}

test("Moonshot carries an assistant turn to the provider wire", async () => {
  const transcript = assistantTranscript()

  const door = createRecordingOutboundDoor(() => chatCompletionResponse())
  const result = await withMoonshotKey(() => invokeMoonshotChatCompletionsTextModel(
    {
      modelId: MOONSHOT_KIMI_K3_MODEL_ID,
      prompt: transcript,
      responseFormat: "text",
    },
    { outboundFetch: door.outboundFetch as never },
  ))

  assert.equal(result.text, "ok")
  assert.equal(door.plans.length, 1, "the provider seam must reach the outbound door")
  assert.deepEqual(decodeDispatchedJson(door.plans[0]!).messages, [
    { role: "user", content: "q1" },
    { role: "assistant", content: ASSISTANT_TEXT },
    { role: "user", content: "q2" },
  ])
})

test("measurement stays byte-identical to provider serialization for a prompt without an assistant turn", () => {
  const messages: TextModelMessage[] = [
    { role: "tool", toolName: "agent_observations", content: "prior turn evidence" },
    { role: "tool", toolName: "agent_context", content: "workspace context" },
    { role: "user", content: "do the thing" },
  ]
  assert.equal(
    serializeTextModelPromptForMeasurement(messages),
    serializeTextModelPromptForProvider(messages),
    "measurement must not shift the length of any prompt Codevalanche produces today",
  )
  assert.equal(serializeTextModelPromptForMeasurement("plain text"), "plain text")
})

test("flattening providers still refuse an assistant turn after the measurement split", () => {
  const transcript = assistantTranscript()

  for (const [label, run] of [
    ["serializeTextModelPromptForProvider", () => serializeTextModelPromptForProvider(transcript)],
    ["buildOpenAiChatMessages", () => buildOpenAiChatMessages({ prompt: transcript })],
  ] as const) {
    assert.throws(
      run,
      (error: unknown) => {
        assert.ok(error instanceof TextModelAssistantTurnUnsupportedError, `${label} threw ${String(error)}`)
        return true
      },
      `${label} must still deny an assistant turn rather than mislabel it`,
    )
  }
})
