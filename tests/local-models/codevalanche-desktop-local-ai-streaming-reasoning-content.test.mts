/**
 * A generation that cost tokens must never be described as an empty response.
 *
 * WHAT MEASUREMENT FOUND, AND WHY REVIEW DID NOT. gemma-4-12B — a model in
 * Codevalanche's own catalog — streams its answer into `reasoning_content` rather
 * than `content`. Run against the real engine it produced **400
 * completion_tokens and zero returned characters**. The transport read only
 * `delta.content` / `message.content`, so `text` stayed empty, and the terminal
 * decision then published:
 *
 *     "openai-compatible-local provider returned an empty response."
 *
 * on a frame whose own `usage` record said 400 completion tokens. That sentence
 * is not a bug in wording — it is the root law's failure mode. The product
 * displayed as FACT a claim its own payload contradicts. The provider did not
 * return an empty response; it returned a full generation Codevalanche could not
 * read. A user is told the engine produced nothing while the ledger books the
 * tokens.
 *
 * THE SEMANTICS THIS FILE PINS — reasoning is NOT answer.
 *
 * The repo already decided this question twice, and this file follows that
 * precedent instead of inventing a second convention:
 *
 *   - `lib/ai/providers/moonshotChatCompletionsRuntime.ts`: "`reasoning_content`,
 *     when the API returns it, is deliberately ignored. V1 never displays it and
 *     never claims preserved reasoning."
 *   - `tests/ai-provider-moonshot-kimi-conformance.test.mts` and
 *     `tests/ai-provider-openai-streaming.test.mts` both pin that a
 *     `reasoning_content` delta never becomes visible answer text.
 *
 * So the fix is deliberately NOT "concatenate reasoning into the answer". That
 * would put a model's private chain-of-thought in the user's answer bubble and
 * silently contradict two shipped providers. Reasoning is carried as REASONING
 * (`reasoningText`, a distinct channel) and answer text stays answer text.
 *
 * THE CONSEQUENCE THAT MATTERS. Once reasoning is read but kept out of the
 * answer, a reasoning-only generation still has no answer to show. The honest
 * outcome is then a TYPED, TRUE refusal — `reasoning_only_response` — that says
 * what actually happened, not `empty_response`, which says something false. The
 * distinction is the whole point: both are non-silent, only one is accurate,
 * and "a claim the product cannot substantiate must not be displayed as fact"
 * is this repo's law.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { parseCodevalancheDesktopLocalAiStreamingResponse } from "../../lib/desktop/local-models/codevalancheDesktopLocalAiStreaming.ts"
import type { CodevalancheDesktopLocalAiInvocationDelta } from "../../lib/desktop/local-models/codevalancheDesktopLocalAiInvocation.ts"

function sseResponse(frames: unknown[]): { body: ReadableStream<Uint8Array> } {
  const encoder = new TextEncoder()
  return {
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) {
          const line = typeof frame === "string" ? frame : JSON.stringify(frame)
          controller.enqueue(encoder.encode(`data: ${line}\n\n`))
        }
        controller.close()
      },
    }),
  }
}

function readStream(
  frames: unknown[],
  observed: CodevalancheDesktopLocalAiInvocationDelta[],
) {
  return parseCodevalancheDesktopLocalAiStreamingResponse(
    sseResponse(frames),
    "llama-server",
    "gemma-4-12b",
    false,
    () => null,
    (delta) => observed.push(delta),
  )
}

/**
 * The measured gemma-4-12B shape: every visible token arrives in
 * `reasoning_content`, the terminal frame reports a full generation.
 */
const GEMMA_REASONING_ONLY_FRAMES: unknown[] = [
  { id: "cmpl_gemma", choices: [{ index: 0, delta: { reasoning_content: "Let me work through it." } }] },
  { id: "cmpl_gemma", choices: [{ index: 0, delta: { reasoning_content: " The answer is 4." } }] },
  {
    id: "cmpl_gemma",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 12, completion_tokens: 400, total_tokens: 412 },
  },
  "[DONE]",
]

test("a reasoning-only generation is never reported as an empty response", async () => {
  const observed: CodevalancheDesktopLocalAiInvocationDelta[] = []
  const result = await readStream(GEMMA_REASONING_ONLY_FRAMES, observed)

  assert.ok(result, "the stream must settle")
  assert.equal(result.ok, false, "a generation with no answer text cannot be a success")

  // The precise defect: the engine spent 400 completion tokens, so "the
  // provider returned an empty response" is a false statement about a payload
  // that is right there in the frame.
  assert.notEqual(
    result.providerFailure?.causeCode,
    "empty_response",
    "the provider returned 400 completion tokens of reasoning — calling that an empty response is a claim the payload contradicts",
  )
  assert.equal(result.providerFailure?.causeCode, "reasoning_only_response")
  assert.match(result.error ?? "", /reasoning/i)
  assert.doesNotMatch(
    result.error ?? "",
    /empty response/i,
    "the user-visible sentence must not assert emptiness for a generation that produced tokens",
  )
})

test("reasoning content is carried as reasoning, never as the visible answer", async () => {
  const observed: CodevalancheDesktopLocalAiInvocationDelta[] = []
  const result = await readStream(GEMMA_REASONING_ONLY_FRAMES, observed)

  assert.ok(result)
  // Following moonshot/openai precedent: reasoning never becomes answer text.
  assert.equal(result.text, "", "reasoning must not be promoted into the answer")
  assert.equal(
    result.reasoningText,
    "Let me work through it. The answer is 4.",
    "the reasoning the model produced is preserved on its own channel",
  )

  const streamedAnswer = observed.map((delta) => delta.text).join("")
  assert.equal(streamedAnswer, "", "no reasoning byte may reach the answer channel")
  const streamedReasoning = observed.map((delta) => delta.reasoningText ?? "").join("")
  assert.equal(streamedReasoning, "Let me work through it. The answer is 4.")
})

test("a model emitting BOTH content and reasoning_content keeps them distinct", async () => {
  const observed: CodevalancheDesktopLocalAiInvocationDelta[] = []
  const result = await readStream([
    { id: "cmpl_both", choices: [{ index: 0, delta: { reasoning_content: "thinking hard" } }] },
    { id: "cmpl_both", choices: [{ index: 0, delta: { content: "The answer" } }] },
    { id: "cmpl_both", choices: [{ index: 0, delta: { reasoning_content: " still thinking" } }] },
    { id: "cmpl_both", choices: [{ index: 0, delta: { content: " is 4." } }] },
    {
      id: "cmpl_both",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 9, completion_tokens: 21, total_tokens: 30 },
    },
    "[DONE]",
  ], observed)

  assert.ok(result)
  assert.equal(result.ok, true, "there IS an answer here, so this is a success")
  assert.equal(result.text, "The answer is 4.", "the answer is exactly the content channel")
  assert.equal(result.reasoningText, "thinking hard still thinking")

  // The two channels must not bleed into one another in either direction.
  assert.doesNotMatch(result.text, /thinking/, "reasoning must not leak into the answer")
  assert.doesNotMatch(result.reasoningText ?? "", /The answer/, "the answer must not leak into reasoning")
  assert.equal(observed.map((delta) => delta.text).join(""), "The answer is 4.")
  assert.equal(observed.map((delta) => delta.reasoningText ?? "").join(""), "thinking hard still thinking")
})

test("a generation that reported tokens never settles as a silent empty turn", async () => {
  const observed: CodevalancheDesktopLocalAiInvocationDelta[] = []
  const result = await readStream(GEMMA_REASONING_ONLY_FRAMES, observed)

  assert.ok(result)
  // "Not silent" is the load-bearing property: whatever the outcome, the user
  // must receive a typed, non-empty, visible statement rather than a blank turn.
  assert.equal(result.ok, false)
  assert.ok(
    (result.error ?? "").trim().length > 0,
    "an outcome the user sees as a blank bubble is exactly the defect",
  )
  assert.ok(result.providerFailure, "the condition must be typed, not merely a string")
  assert.equal(result.providerFailure?.failureClass, "schema_validation")
})

test("a genuinely empty stream is still an empty response, not a reasoning claim", async () => {
  // The discriminator: without reasoning, the honest label is unchanged. The new
  // cause code must not swallow the old one.
  const observed: CodevalancheDesktopLocalAiInvocationDelta[] = []
  const result = await readStream([
    { id: "cmpl_silent", choices: [{ index: 0, delta: {} }] },
    { id: "cmpl_silent", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    "[DONE]",
  ], observed)

  assert.ok(result)
  assert.equal(result.ok, false)
  assert.equal(result.providerFailure?.causeCode, "empty_response")
  assert.equal(result.reasoningText, undefined)
})

test("whitespace-only reasoning does not manufacture a reasoning claim", async () => {
  // Fail-closed direction: `reasoning_only_response` asserts the model REASONED.
  // Blank reasoning cannot substantiate that, so it must fall back to the
  // weaker, still-true `empty_response`.
  const observed: CodevalancheDesktopLocalAiInvocationDelta[] = []
  const result = await readStream([
    { id: "cmpl_blank", choices: [{ index: 0, delta: { reasoning_content: "   " } }] },
    { id: "cmpl_blank", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    "[DONE]",
  ], observed)

  assert.ok(result)
  assert.equal(result.providerFailure?.causeCode, "empty_response")
})

test("the codevalanche-native dialect reads reasoning on its own wire shape", async () => {
  // The managed engine's NDJSON wire nests under `message`, not `delta`. A
  // reasoning-only answer there is the same product defect and must resolve the
  // same way, or the fix covers one dialect and lies on the other.
  const observed: CodevalancheDesktopLocalAiInvocationDelta[] = []
  const result = await parseCodevalancheDesktopLocalAiStreamingResponse(
    sseResponse([
      { message: { reasoning_content: "native side reasoning" }, done: false },
      { message: { content: "" }, done: true },
    ]),
    "creator-local",
    "gemma-4-12b",
    false,
    () => null,
    (delta) => observed.push(delta),
  )

  assert.ok(result)
  assert.equal(result.text, "")
  assert.equal(result.reasoningText, "native side reasoning")
  assert.equal(result.providerFailure?.causeCode, "reasoning_only_response")
})
