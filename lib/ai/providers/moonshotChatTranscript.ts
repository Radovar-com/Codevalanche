import { buildTextChatTranscript, type TextChatInput, type ProviderTextTurn } from "./textChatTranscript.ts"

export type { ProviderTextTurn as MoonshotChatWireMessage }

export class MoonshotChatTranscriptError extends Error {
  readonly code = "moonshot_transcript_invalid"

  constructor(detail: string) {
    super(`moonshot_transcript_invalid: ${detail}`)
    this.name = "MoonshotChatTranscriptError"
  }
}

// https://platform.kimi.ai/docs/openapi.json (2026-08-05)
/** Moonshot Kimi requires nonempty content and accepts consecutive turns from the same author. */
export function buildMoonshotChatTranscript(input: TextChatInput): ProviderTextTurn[] {
  return buildTextChatTranscript(input, {
    provider: "Moonshot",
    Error: MoonshotChatTranscriptError,
    emptyContent: "Moonshot documents that content must not be empty.",
  })
}
