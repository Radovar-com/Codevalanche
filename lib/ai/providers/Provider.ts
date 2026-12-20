import type { JsonSchemaSpec } from "../jsonSchema.ts"
import type {
  SupportedAiProvider,
  TextModelInvocationOptions,
  TextModelInvocationResult,
} from "../textModels.ts"

export type ToolDefinition = {
  name: string
  description?: string
  parameters: Record<string, unknown>
}

export type ToolCall = {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface Provider {
  id: SupportedAiProvider
  invokeText(options: TextModelInvocationOptions): Promise<TextModelInvocationResult>
  invokeJsonSchema<T>(
    options: TextModelInvocationOptions,
    schema: JsonSchemaSpec,
  ): Promise<TextModelInvocationResult & { parsed: T }>
  invokeToolCalling(
    options: TextModelInvocationOptions,
    tools: ToolDefinition[],
  ): Promise<TextModelInvocationResult & { toolCalls: ToolCall[] }>
  countTokens(text: string, modelId: string): Promise<number>
}
