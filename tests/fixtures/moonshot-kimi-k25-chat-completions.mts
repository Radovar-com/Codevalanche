/**
 * Frozen protocol evidence for a parser-conformance test only.
 *
 * Primary sources reviewed 2026-08-04:
 * - Kimi OpenAPI 3.1.0 / API version 1.0.0:
 *   https://platform.kimi.ai/docs/openapi.json
 * - Streaming contract:
 *   https://platform.kimi.ai/docs/guide/utilize-the-streaming-output-feature-of-kimi-api
 * - Kimi K2.5 thinking contract:
 *   https://platform.kimi.ai/docs/guide/use-thinking-models
 *
 * This fixture neither registers nor authorizes a Codevalanche provider. Image,
 * video, reasoning, and tool fields below are evidence of wire shape only.
 */
export const MOONSHOT_KIMI_K25_CHAT_COMPLETIONS_EVIDENCE = {
  evidenceReviewedOn: "2026-08-04",
  openApiVersion: "1.0.0",
  authority: "https://api.moonshot.ai",
  path: "/v1/chat/completions",
  modelSuffix: "kimi-k2.5",
  dialect: "openai-chat-completions",
  successfulStreamTerminal: "data: [DONE]",
  usageLocations: ["chunk.usage", "chunk.choices[0].usage"],
  thinking: {
    defaultType: "enabled",
    explicitTypes: ["enabled", "disabled"],
    responseField: "reasoning_content",
  },
  multimodalInputPartTypes: ["text", "image_url", "video_url"],
  toolCall: {
    requestFields: ["tools", "tool_choice"],
    responseField: "tool_calls",
    finishReason: "tool_calls",
  },
} as const

export function documentedMoonshotKimiK25Stream(
  options: { includeChoiceUsage?: boolean; includeTerminal?: boolean } = {},
): Response {
  const evidence = MOONSHOT_KIMI_K25_CHAT_COMPLETIONS_EVIDENCE
  return new Response([
    sse({
      id: "cmpl_kimi_k25_conformance",
      object: "chat.completion.chunk",
      model: evidence.modelSuffix,
      choices: [{
        index: 0,
        delta: { role: "assistant", reasoning_content: "private reasoning" },
        finish_reason: null,
      }],
    }),
    sse({
      id: "cmpl_kimi_k25_conformance",
      object: "chat.completion.chunk",
      model: evidence.modelSuffix,
      choices: [{
        index: 0,
        delta: { content: "visible answer" },
        finish_reason: null,
      }],
    }),
    sse({
      id: "cmpl_kimi_k25_conformance",
      object: "chat.completion.chunk",
      model: evidence.modelSuffix,
      choices: [{
        index: 0,
        delta: {},
        finish_reason: "stop",
        ...(options.includeChoiceUsage === false ? {} : {
          usage: {
            prompt_tokens: 19,
            completion_tokens: 13,
            total_tokens: 32,
          },
        }),
      }],
    }),
    ...(options.includeTerminal === false
      ? []
      : [`${evidence.successfulStreamTerminal}\n\n`]),
  ].join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  })
}

function sse(payload: Record<string, unknown>) {
  return `data: ${JSON.stringify(payload)}\n\n`
}
