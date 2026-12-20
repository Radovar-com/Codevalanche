import { buildTextChatTranscript, type TextChatInput, type ProviderTextTurn } from "./textChatTranscript.ts"

export type { ProviderTextTurn as MetaChatWireMessage }

export class MetaChatTranscriptError extends Error {
  readonly code = "meta_transcript_invalid"

  constructor(detail: string) {
    super(`meta_transcript_invalid: ${detail}`)
    this.name = "MetaChatTranscriptError"
  }
}

// https://dev.meta.ai/docs/protocols/chat-completions (2026-09-05)
/** Meta also supports developer. Preserve the system role and reject empty turns locally. */
export function buildMetaChatTranscript(input: TextChatInput): ProviderTextTurn[] {
  return buildTextChatTranscript(input, {
    provider: "Meta",
    Error: MetaChatTranscriptError,
    emptyContent: "Codevalanche does not dispatch an empty turn to Meta.",
  })
}
