import {
  formatTextModelMessageForProvider,
  isTextModelMessageArray,
  type TextModelMessage,
} from "../textModelMessages.ts"

export type TextChatInput = {
  readonly systemInstruction?: string
  readonly prompt: string | TextModelMessage[]
}

export type ProviderTextTurn = {
  readonly role: Exclude<TextModelMessage["role"], "tool">
  readonly content: string
}

type TranscriptPolicy = {
  readonly provider: string
  readonly emptyContent: string
  readonly Error: new (detail: string) => Error
}

/** Preserve every turn and its author. Tool evidence has no tool_call_id and stays fenced as user text. */
export function buildTextChatTranscript(input: TextChatInput, policy: TranscriptPolicy): ProviderTextTurn[] {
  const messages: ProviderTextTurn[] = []
  function checked(content: string, label: string): string {
    if (typeof content !== "string" || content.length === 0) {
      throw new policy.Error(`${label} has empty content; ${policy.emptyContent}`)
    }
    return content
  }

  if (input.systemInstruction) {
    messages.push({ role: "system", content: input.systemInstruction })
  }
  if (typeof input.prompt === "string") {
    messages.push({ role: "user", content: checked(input.prompt, "prompt") })
    return messages
  }
  if (!isTextModelMessageArray(input.prompt)) {
    throw new policy.Error(`The ${policy.provider} transcript accepts a text prompt or a text message array only.`)
  }
  if (input.prompt.length === 0) {
    throw new policy.Error(`A ${policy.provider} transcript must contain at least one message.`)
  }

  for (const [index, message] of input.prompt.entries()) {
    const content = message.role === "tool" ? formatTextModelMessageForProvider(message) : message.content
    const role = message.role
    // Explicit projection also keeps private fields such as reasoning_content off the wire.
    messages.push({
      role: role === "system" || role === "assistant" ? role : "user",
      content: checked(content, `prompt[${index}]`),
    })
  }
  return messages
}
