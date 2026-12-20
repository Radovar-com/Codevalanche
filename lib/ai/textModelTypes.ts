import type { JsonSchemaSpec } from "./jsonSchema.ts"
import type { CodevalancheAiBillingMode } from "./textModelBillingTypes.ts"
import type { SUPPORTED_AI_PROVIDER_IDS } from "./textModelProviderTypes.ts"

export type TextModelMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  /**
   * A turn the MODEL produced earlier in the same conversation. Only providers
   * that send a genuine multi-turn transcript may carry this role onto the wire
   * (today: Moonshot Kimi, via moonshotChatTranscript.ts). Every other consumer
   * in this file refuses it on sight rather than folding it into user text,
   * because a fold is invisible: the request still succeeds, and the model is
   * simply told the user wrote the model's own previous answers.
   */
  | { role: "assistant"; content: string }
  | { role: "tool"; toolName: string; content: string }

export type TextModelReasoningEffort = "low" | "medium" | "high" | "extra_high" | "max" | "ultra"

export type TextModelInputPart =
  | { type: "text"; text: string }
  | {
    type: "image"
    mimeType: string
    data: string
    detail?: "low" | "high" | "auto"
    fileName?: string
  }
  | {
    type: "document"
    mimeType: string
    data: string
    fileName?: string
  }

export type TextModelInvocationOptions = {
  modelId: string
  /** Opaque selected instance. Credential values remain server-private. */
  connectionId?: string
  /** Server-owned route billing. Subscription/local usage is measured, never cost-gated. */
  billingMode?: CodevalancheAiBillingMode
  /** Text prompts may be string or structured messages; multipart is multimodal. */
  prompt: string | TextModelMessage[] | TextModelInputPart[]
  systemInstruction?: string
  responseFormat?: "text" | "json"
  jsonSchema?: JsonSchemaSpec
  reasoningEffort?: TextModelReasoningEffort
  temperature?: number
  maxOutputTokens?: number
  signal?: AbortSignal
  /**
   * Optional observer for user-visible provider text. Providers call it only
   * for plain-text output, never for structured JSON or hidden reasoning.
   * Once a non-empty delta is observed the invocation is externally committed:
   * retry/fallback layers must not start a second response.
   */
  onTextDelta?: (delta: string) => void
  /**
   * Internal observer for raw structured response fragments. Callers must
   * project an explicitly safe human field before publishing anything to UI.
   * Presence commits the invocation exactly like onTextDelta: retry/fallback
   * must not start a second response after the first non-empty fragment.
   */
  onStructuredTextDelta?: (delta: string) => void
}

export type TextModelUsage = {
  provider: (typeof SUPPORTED_AI_PROVIDER_IDS)[number]
  modelId: string
  providerRequestId?: string | null
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  /** Provider-reported prompt-cache reads. Unknown stays null. */
  cacheReadInputTokens?: number | null
  /** Provider-reported prompt-cache writes/creation. Unknown stays null. */
  cacheCreationInputTokens?: number | null
  /** Provider-reported hidden reasoning output. Unknown stays null. */
  reasoningOutputTokens?: number | null
  source: "provider" | "unavailable" | "cache"
}

export type TextModelInvocationResult = {
  text: string
  usage: TextModelUsage
  diagnostics?: Record<string, unknown> | null
}
