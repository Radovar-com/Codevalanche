import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheOutboundDispatchPlan } from "../lib/runtime/codevalancheOutboundHttpClient.ts"
import { invokeTextModelWithUsage } from "../lib/ai/textModels.ts"
import { getProvider } from "../lib/ai/providers/registry.ts"
import { moonshotProvider } from "../lib/ai/providers/moonshot.ts"
import {
  invokeMoonshotChatCompletionsTextModel,
  MoonshotChatCompletionsError,
} from "../lib/ai/providers/moonshotChatCompletionsRuntime.ts"
import { MOONSHOT_KIMI_K3_MODEL_ID } from "../lib/ai/providers/moonshotModelContract.ts"
import { buildMoonshotChatTranscript } from "../lib/ai/providers/moonshotChatTranscript.ts"
import {
  buildOpenAiChatMessages,
  TextModelAssistantTurnUnsupportedError,
  type TextModelMessage,
} from "../lib/ai/textModelMessages.ts"
import {
  createRecordingOutboundDoor,
  decodeDispatchedJson,
  type CodevalancheRecordingOutboundDoor,
} from "./helpers/codevalancheOutboundRecordingDoor.mts"

/**
 * Multi-turn is where a provider lies by omission: drop every earlier turn and
 * a single-turn test still passes, the request still succeeds, and the user
 * silently loses the conversation. So nothing here asserts "a request was
 * formed". Every assertion reads the BYTES the production outbound door was
 * about to hand to the socket, decoded back out of the real dispatch plan.
 *
 * No live Moonshot call is made anywhere in this file, and no MOONSHOT_API_KEY
 * exists in this environment.
 */

function readDispatchedMessages(
  plan: CodevalancheOutboundDispatchPlan,
): Array<{ role: string; content: string }> {
  const body = decodeDispatchedJson(plan)
  assert.ok(Array.isArray(body.messages), "the dispatched body must carry a messages array")
  return body.messages as Array<{ role: string; content: string }>
}

function chatCompletionResponse(text: string, id: string): Response {
  return new Response(
    JSON.stringify({
      id,
      model: "kimi-k3",
      choices: [{ message: { content: text } }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  )
}

async function withMoonshotKey<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.MOONSHOT_API_KEY
  process.env.MOONSHOT_API_KEY = "hermetic-multiturn-key"
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.MOONSHOT_API_KEY
    else process.env.MOONSHOT_API_KEY = previous
  }
}

/**
 * Injects the recording door into the registry's OWN provider object, then
 * delegates to the real runtime function. Everything upstream -- invocation
 * validation, billing mode, secret authority, provider resolution -- runs
 * unmodified, so the transcript under test is the one production would send.
 */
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

test("a real three-turn Kimi exchange puts every earlier turn on the wire with its own role", async () => {
  const SYSTEM = "You are Codevalanche's conversational assistant inside Studio."
  const USER_TURNS = [
    "Which file owns the Moonshot outbound request?",
    "And which function builds its request body?",
    "Does it send the whole conversation every time?",
  ] as const
  const MODEL_REPLIES = [
    "moonshotChatCompletionsRuntime.ts owns it.",
    "buildMoonshotKimiK3RequestBody builds it.",
    "Yes, Kimi is stateless.",
  ] as const

  const door = createRecordingOutboundDoor((_plan, index) =>
    chatCompletionResponse(MODEL_REPLIES[index]!, `chatcmpl_turn_${index + 1}`))

  assert.equal(getProvider("moonshot"), moonshotProvider)

  // The transcript grows the way a real conversation grows, and each assistant
  // turn is the text the PREVIOUS request actually returned, read back through
  // the production response parser. No assistant content in this transcript is
  // a literal the runtime could satisfy without a real round trip.
  const transcript: TextModelMessage[] = []
  await withMoonshotKey(() => withRecordedMoonshotTransport(door, async () => {
    for (const userTurn of USER_TURNS) {
      transcript.push({ role: "user", content: userTurn })
      const result = await invokeTextModelWithUsage({
        modelId: MOONSHOT_KIMI_K3_MODEL_ID,
        prompt: [...transcript],
        systemInstruction: SYSTEM,
        responseFormat: "text",
      })
      transcript.push({ role: "assistant", content: result.text })
    }
  }))

  assert.equal(door.plans.length, 3, "each turn is exactly one request; Kimi keeps no state")
  assert.deepEqual(
    transcript.map((message) => message.content),
    [
      USER_TURNS[0], MODEL_REPLIES[0],
      USER_TURNS[1], MODEL_REPLIES[1],
      USER_TURNS[2], MODEL_REPLIES[2],
    ],
    "the conversation itself must have advanced before the wire is judged",
  )

  const finalPlan = door.plans[2]!
  assert.equal(finalPlan.method, "POST")
  assert.equal(finalPlan.url.pathname, "/v1/chat/completions")

  // What the caller handed to the FINAL request: 5 turns, 2 of them the model's.
  const sentTranscript = transcript.slice(0, 5)
  const wire = readDispatchedMessages(finalPlan)

  // 1. Nothing dropped, nothing invented.
  assert.equal(
    wire.length,
    sentTranscript.length + 1,
    `expected system + ${sentTranscript.length} turns, saw ${JSON.stringify(wire)}`,
  )
  assert.deepEqual(wire[0], { role: "system", content: SYSTEM })

  // 2. Derived from the input transcript, not from a hardcoded layout: turn i
  //    of the conversation must be message i+1 on the wire, with ITS role and
  //    ITS exact text. An implementation that keeps only the last assistant
  //    turn, or only handles a three-message array, fails here.
  assert.deepEqual(
    wire.slice(1),
    sentTranscript.map((message) => ({ role: message.role, content: message.content })),
  )

  // 3. Both of the model's earlier answers are attributed to the model. This is
  //    the assertion a flatten-to-user provider fails while still returning a
  //    perfectly happy answer.
  assert.deepEqual(
    wire.filter((message) => message.role === "assistant").map((message) => message.content),
    [MODEL_REPLIES[0], MODEL_REPLIES[1]],
  )

  // 4. No message swallowed another: a concatenating "multi-turn" that joins the
  //    transcript into one blob would carry two distinct turns in one message.
  for (const message of wire) {
    const carried = sentTranscript.filter((turn) => message.content.includes(turn.content))
    assert.ok(
      carried.length <= 1,
      `one wire message merged ${carried.length} distinct turns: ${message.content}`,
    )
  }

  // 5. Turn 1 really was a single turn, so the growth above is the transcript
  //    and not an artifact of the stub.
  assert.deepEqual(readDispatchedMessages(door.plans[0]!), [
    { role: "system", content: SYSTEM },
    { role: "user", content: USER_TURNS[0] },
  ])
})

test("a serializer that flattens the prompt refuses an assistant turn instead of mislabelling it", () => {
  const transcript: TextModelMessage[] = [
    { role: "user", content: "first question" },
    { role: "assistant", content: "model answer" },
    { role: "user", content: "second question" },
  ]

  assert.throws(
    () => buildOpenAiChatMessages({ prompt: transcript }),
    (error: unknown) => {
      assert.ok(error instanceof TextModelAssistantTurnUnsupportedError)
      assert.equal(error.code, "text_model_assistant_turn_unsupported")
      return true
    },
    "the shared flattening helper must deny, not silently relabel the model's words as the user's",
  )

  // The Moonshot builder is the one that may carry it.
  assert.deepEqual(buildMoonshotChatTranscript({ prompt: transcript }), [
    { role: "user", content: "first question" },
    { role: "assistant", content: "model answer" },
    { role: "user", content: "second question" },
  ])
})

test("a single-turn prompt with tool evidence keeps its shape under multi-turn support", () => {
  const wire = buildMoonshotChatTranscript({
    systemInstruction: "system rules",
    prompt: [
      { role: "tool", toolName: "agent_observations", content: "prior turn evidence" },
      { role: "user", content: "do the thing" },
    ],
  })

  assert.deepEqual(wire.map((message) => message.role), ["system", "user", "user"])
  assert.ok(
    wire[1]!.content.startsWith('<tool_result name="agent_observations">'),
    "Codevalanche's fenced evidence must keep its containment fence and stay a user turn",
  )
  assert.ok(
    !wire.some((message) => message.role === "assistant"),
    "tool evidence must not start claiming assistant authorship",
  )
})

test("an empty transcript turn is refused before any socket is opened", async () => {
  const door = createRecordingOutboundDoor(() => chatCompletionResponse("unused", "unused"))
  await withMoonshotKey(async () => {
    await assert.rejects(
      () => invokeMoonshotChatCompletionsTextModel(
        {
          modelId: MOONSHOT_KIMI_K3_MODEL_ID,
          prompt: [
            { role: "user", content: "first" },
            { role: "assistant", content: "" },
          ],
        },
        { outboundFetch: door.outboundFetch as never },
      ),
      (error: unknown) => {
        assert.ok(error instanceof MoonshotChatCompletionsError)
        assert.equal(error.code, "moonshot_transcript_invalid")
        return true
      },
    )
  })
  assert.equal(door.plans.length, 0, "a refused transcript must never reach the network")
})
