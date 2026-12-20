import type { JsonSchemaSpec } from "../jsonSchema.ts"
import type {
  TextModelInvocationOptions,
  TextModelInvocationResult,
} from "../textModelTypes.ts"
import type { Provider, ToolCall, ToolDefinition } from "./Provider.ts"
import {
  invokeMoonshotChatCompletionsTextModel,
  MoonshotChatCompletionsError,
} from "./moonshotChatCompletionsRuntime.ts"

export { MoonshotChatCompletionsError } from "./moonshotChatCompletionsRuntime.ts"

/**
 * Provider adapter for the single attested Moonshot Kimi K3 text route.
 * It deliberately avoids createProvider: that helper owns generic retries and
 * fallback JSON/tool behavior, neither of which this route authorizes.
 */
export const moonshotProvider: Provider = {
  id: "moonshot",
  invokeText: invokeMoonshotChatCompletionsTextModel,
  invokeJsonSchema: async <T>(
    _options: TextModelInvocationOptions,
    _schema: JsonSchemaSpec,
  ): Promise<TextModelInvocationResult & { parsed: T }> => {
    throw new MoonshotChatCompletionsError(
      "moonshot_json_schema_unsupported",
      "The Codevalanche Moonshot route does not expose structured output.",
    )
  },
  invokeToolCalling: async (
    _options: TextModelInvocationOptions,
    _tools: ToolDefinition[],
  ): Promise<TextModelInvocationResult & { toolCalls: ToolCall[] }> => {
    throw new MoonshotChatCompletionsError(
      "moonshot_tool_calling_unsupported",
      "The Codevalanche Moonshot route does not expose tool calling.",
    )
  },
  countTokens: async (text: string) => Math.max(1, Math.ceil(text.length / 4)),
}
