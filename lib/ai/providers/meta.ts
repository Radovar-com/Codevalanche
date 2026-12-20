import type { JsonSchemaSpec } from "../jsonSchema.ts"
import type {
  TextModelInvocationOptions,
  TextModelInvocationResult,
} from "../textModelTypes.ts"
import type { Provider, ToolCall, ToolDefinition } from "./Provider.ts"
import {
  invokeMetaChatCompletionsTextModel,
  MetaChatCompletionsError,
} from "./metaChatCompletionsRuntime.ts"

export { MetaChatCompletionsError } from "./metaChatCompletionsRuntime.ts"

/**
 * Provider adapter for the single attested Meta Muse Spark text route.
 *
 * It deliberately avoids createProvider, exactly as `moonshot.ts` and
 * `deepseek.ts` do: that helper owns generic retries and fallback JSON/tool
 * behavior, and V1 of this route authorizes neither.
 */
export const metaProvider: Provider = {
  id: "meta",
  invokeText: invokeMetaChatCompletionsTextModel,
  invokeJsonSchema: async <T>(
    _options: TextModelInvocationOptions,
    _schema: JsonSchemaSpec,
  ): Promise<TextModelInvocationResult & { parsed: T }> => {
    throw new MetaChatCompletionsError(
      "meta_json_schema_unsupported",
      "The Codevalanche Meta route does not expose structured output.",
    )
  },
  invokeToolCalling: async (
    _options: TextModelInvocationOptions,
    _tools: ToolDefinition[],
  ): Promise<TextModelInvocationResult & { toolCalls: ToolCall[] }> => {
    throw new MetaChatCompletionsError(
      "meta_tool_calling_unsupported",
      "The Codevalanche Meta route does not expose tool calling.",
    )
  },
  countTokens: async (text: string) => Math.max(1, Math.ceil(text.length / 4)),
}
