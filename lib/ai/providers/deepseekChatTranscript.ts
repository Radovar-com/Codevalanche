import { buildTextChatTranscript, type TextChatInput, type ProviderTextTurn } from "./textChatTranscript.ts"

export type { ProviderTextTurn as DeepSeekChatWireMessage }

export class DeepSeekChatTranscriptError extends Error {
  readonly code = "deepseek_transcript_invalid"

  constructor(detail: string) {
    super(`deepseek_transcript_invalid: ${detail}`)
    this.name = "DeepSeekChatTranscriptError"
  }
}

// https://api-docs.deepseek.com (see deepseekModelContract.ts)
/** DeepSeek rejects replayed reasoning_content. The shared builder projects only role and content. */
export function buildDeepSeekChatTranscript(input: TextChatInput): ProviderTextTurn[] {
  return buildTextChatTranscript(input, {
    provider: "DeepSeek",
    Error: DeepSeekChatTranscriptError,
    emptyContent: "DeepSeek's chat-completions surface rejects an empty content field.",
  })
}
