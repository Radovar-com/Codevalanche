import type { TextModelInputPart, TextModelInvocationOptions } from "./textModels.ts"

import type { TextModelMessage } from "./textModelTypes.ts"

export type { TextModelMessage } from "./textModelTypes.ts"

/**
 * Raised when an assistant turn reaches a serializer that flattens a transcript
 * into one attributed blob. Refusing is deliberate and fails closed: a caller
 * that wants real multi-turn must route through a provider that implements it.
 */
export class TextModelAssistantTurnUnsupportedError extends Error {
  readonly code = "text_model_assistant_turn_unsupported"

  constructor(detail: string) {
    super(`text_model_assistant_turn_unsupported: ${detail}`)
    this.name = "TextModelAssistantTurnUnsupportedError"
  }
}

export function isTextModelMessageArray(value: unknown): value is TextModelMessage[] {
  return Array.isArray(value) &&
    value.every((item) => {
      if (!isRecord(item) || typeof item.role !== "string" || typeof item.content !== "string") {
        return false
      }
      if (item.role === "system" || item.role === "user" || item.role === "assistant") {
        return true
      }
      return item.role === "tool" && typeof item.toolName === "string"
    })
}

export function isTextModelMultipartPrompt(
  value: TextModelInvocationOptions["prompt"],
): value is TextModelInputPart[] {
  return Array.isArray(value) && !isTextModelMessageArray(value)
}

export function isTextModelTextPrompt(
  value: TextModelInvocationOptions["prompt"],
): value is string | TextModelMessage[] {
  return typeof value === "string" || isTextModelMessageArray(value)
}

export function serializeTextModelPromptForProvider(prompt: string | TextModelMessage[]) {
  if (typeof prompt === "string") {
    return prompt
  }
  return prompt.map((message) => formatTextModelMessageForProvider(message)).join("\n\n")
}

/**
 * Serialization for consumers that MEASURE or HASH a prompt -- cache keys and
 * the workspace aggregate character cap -- rather than send one to a model.
 *
 * Why this is separate from the provider serializer. A hash and a character
 * count deliver nothing to any model, so an assistant turn cannot be
 * mislabelled by passing through them. Making them throw does not fail closed;
 * it fails EVERYWHERE, taking down providers such as Moonshot Kimi that carry
 * the turn correctly, before provider selection has even happened. The refusal
 * stays where the mislabelling would occur: `formatTextModelMessageForProvider`
 * and `buildOpenAiChatMessages` still deny, so no flattening provider can
 * receive an assistant turn.
 *
 * Output is byte-identical to `serializeTextModelPromptForProvider` for every
 * prompt without an assistant turn -- which is every prompt Codevalanche produces
 * today -- so no existing cap or cache key shifts.
 */
export function serializeTextModelPromptForMeasurement(prompt: string | TextModelMessage[]) {
  if (typeof prompt === "string") {
    return prompt
  }
  return prompt
    .map((message) => message.role === "assistant"
      ? `<assistant_message>\n${message.content}\n</assistant_message>`
      : formatTextModelMessageForProvider(message))
    .join("\n\n")
}

export function buildOpenAiChatMessages(input: {
  systemInstruction?: string
  prompt: string | TextModelMessage[] | TextModelInputPart[]
}) {
  const messages: Array<{ role: "system" | "user"; content: string }> = []
  if (input.systemInstruction) messages.push({ role: "system", content: input.systemInstruction })
  if (typeof input.prompt === "string") {
    messages.push({ role: "user", content: input.prompt })
    return messages
  }
  if (!isTextModelMessageArray(input.prompt)) {
    throw new Error("OpenAI chat completions adapter only accepts text prompts.")
  }
  for (const message of input.prompt) {
    messages.push(message.role === "system"
      ? { role: "system", content: message.content }
      : { role: "user", content: formatTextModelMessageForProvider(message) })
  }
  return messages
}

export function formatTextModelMessageForProvider(message: TextModelMessage) {
  if (message.role === "system") {
    return `<system_message>\n${message.content}\n</system_message>`
  }
  if (message.role === "tool") {
    return `<tool_result name="${escapeXmlAttribute(message.toolName)}">\n${message.content}\n</tool_result>`
  }
  if (message.role === "assistant") {
    // Deny before the side effect. This serializer produces a single attributed
    // blob, so an assistant turn passing through it would be delivered to the
    // model as something the user said. There is no correct flattening.
    throw new TextModelAssistantTurnUnsupportedError(
      "This provider flattens the prompt into one turn and cannot carry an assistant turn.",
    )
  }
  return message.content
}

function escapeXmlAttribute(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
