type MixAgentKind = "post" | "montage"
type MixProvider = "creator-local" | "anthropic-cli" | "anthropic" | "gemini" | "codex"
export type MixText = Readonly<{ kind: MixAgentKind; prompt: string }>
export type MixStudioChoice = Readonly<{ driverId: string; modelId: string; connectionId: string }>
export type MixPreview = MixText & (
  | Readonly<{ provider: "creator-local" }>
  | Readonly<{ provider: "anthropic" | "gemini"; modelId: string; connectionId: string }>
)
type MixJob = MixText & Readonly<{ jobId: string }>
type MixStudioJob = MixJob & MixStudioChoice & Readonly<{ textOnlyConfirmed: true }>
export type MixAgentBridge = {
  mixPost: (request: MixJob) => Promise<string>
  mixStudioText: (request: MixStudioJob) => Promise<string>
  mixPostCancel: (request: { jobId: string }) => Promise<boolean>
}

export type MixAgentOptions = {
  signal: AbortSignal
  confirmText: (preview: MixPreview) => boolean | Promise<boolean>
}

export const mixErrorCodes = [
  "mix_post_invalid", "mix_post_unauthorized", "mix_post_busy", "mix_post_duplicate",
  "mix_post_unavailable", "mix_post_cancelled", "mix_post_timeout", "mix_post_invalid_reply",
  "mix_post_consent_required",
] as const

export class MixAgentError extends Error {
  readonly code: typeof mixErrorCodes[number]
  constructor(code: typeof mixErrorCodes[number]) {
    super(code)
    this.name = "MixAgentError"
    this.code = code
  }
}
