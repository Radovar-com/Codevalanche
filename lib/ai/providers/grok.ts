import type { JsonSchemaSpec } from "../jsonSchema.ts"
import type {
  TextModelInvocationOptions,
  TextModelInvocationResult,
} from "../textModelTypes.ts"
import type { Provider, ToolCall, ToolDefinition } from "./Provider.ts"
import {
  GrokResponsesError,
  invokeGrokResponsesTextModel,
} from "./grokResponsesRuntime.ts"

export { GrokResponsesError } from "./grokResponsesRuntime.ts"

export const grokProvider: Provider = {
  id: "grok",
  invokeText: invokeGrokResponsesTextModel,
  invokeJsonSchema: async <T>(
    _options: TextModelInvocationOptions,
    _schema: JsonSchemaSpec,
  ): Promise<TextModelInvocationResult & { parsed: T }> => {
    throw new GrokResponsesError(
      "grok_json_schema_unsupported",
      "Grok chat-only does not expose structured output.",
    )
  },
  invokeToolCalling: async (
    _options: TextModelInvocationOptions,
    _tools: ToolDefinition[],
  ): Promise<TextModelInvocationResult & { toolCalls: ToolCall[] }> => {
    throw new GrokResponsesError(
      "grok_tool_calling_unsupported",
      "Grok chat-only does not expose tool calling.",
    )
  },
  countTokens: async (text: string) => Math.max(1, Math.ceil(text.length / 4)),
}
