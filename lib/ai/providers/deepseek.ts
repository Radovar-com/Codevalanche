import type { JsonSchemaSpec } from "../jsonSchema.ts"
import type {
  TextModelInvocationOptions,
  TextModelInvocationResult,
} from "../textModelTypes.ts"
import type { Provider, ToolCall, ToolDefinition } from "./Provider.ts"
import {
  invokeDeepSeekChatCompletionsTextModel,
  DeepSeekChatCompletionsError,
} from "./deepseekChatCompletionsRuntime.ts"

export { DeepSeekChatCompletionsError } from "./deepseekChatCompletionsRuntime.ts"

/**
 * Provider adapter for Codevalanche's DeepSeek text routes.
 *
 * It deliberately avoids `createProvider`, exactly as `moonshot.ts` does: that
 * helper owns generic retries and fallback JSON/tool behavior, and V1
 * authorizes none of them for this route. `invokeToolCallingFallback` in
 * `baseProvider.ts` returns `toolCalls: []` for every family, which would make
 * this route silently answer "the model requested no tools" to a caller that
 * had asked for tools — an unimplemented capability reported as a negative
 * result. A typed refusal is the honest answer instead.
 */
export const deepseekProvider: Provider = {
  id: "deepseek",
  invokeText: invokeDeepSeekChatCompletionsTextModel,
  invokeJsonSchema: async <T>(
    _options: TextModelInvocationOptions,
    _schema: JsonSchemaSpec,
  ): Promise<TextModelInvocationResult & { parsed: T }> => {
    throw new DeepSeekChatCompletionsError(
      "deepseek_json_schema_unsupported",
      "The Codevalanche DeepSeek route does not expose structured output.",
    )
  },
  invokeToolCalling: async (
    _options: TextModelInvocationOptions,
    _tools: ToolDefinition[],
  ): Promise<TextModelInvocationResult & { toolCalls: ToolCall[] }> => {
    throw new DeepSeekChatCompletionsError(
      "deepseek_tool_calling_unsupported",
      "The Codevalanche DeepSeek route does not expose tool calling.",
    )
  },
  countTokens: async (text: string) => Math.max(1, Math.ceil(text.length / 4)),
}
