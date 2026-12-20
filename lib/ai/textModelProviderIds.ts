import { stripCodevalancheModelProviderPrefix } from "./providerIdentity.ts"
import { classifyCodevalancheModelSelection } from "./codevalancheProviderContracts.ts"
import { SUPPORTED_AI_PROVIDER_IDS } from "./textModelProviderTypes.ts"

export { SUPPORTED_AI_PROVIDER_IDS } from "./textModelProviderTypes.ts"

export type SupportedAiProvider = (typeof SUPPORTED_AI_PROVIDER_IDS)[number]
const SUPPORTED_AI_PROVIDER_ID_SET: ReadonlySet<string> = new Set(SUPPORTED_AI_PROVIDER_IDS)

export class UnsupportedTextModelProviderError extends Error {
  readonly modelId: string
  readonly providerId: string | null

  constructor(modelId: string, providerId: string | null, message: string) {
    super(message)
    this.name = "UnsupportedTextModelProviderError"
    this.modelId = modelId
    this.providerId = providerId
  }
}

export function resolveTextModelProviderId(modelId: string): SupportedAiProvider {
  const normalized = modelId.trim().toLowerCase()
  const selection = classifyCodevalancheModelSelection(modelId)
  if (selection.kind === "qualified") {
    const driverId = selection.driverId
    // A catalog identity does not grant generic text execution. Preserve the
    // legacy `claude:` resolution while canonical CLI ids keep their dedicated
    // native-agent route; the registry's anthropic-cli adapter refuses text.
    if (driverId === "anthropic-cli" && !normalized.startsWith("claude:")) {
      return refuseUnsupportedTextProvider(normalized)
    }
    if (SUPPORTED_AI_PROVIDER_ID_SET.has(driverId)) return driverId as SupportedAiProvider
    return refuseUnsupportedTextProvider(normalized)
  }

  // Legacy bare-id convenience applies only to unqualified selections. A
  // qualified unknown prefix must never be captured by a bare model grammar.
  if (selection.kind !== "unqualified") {
    if (selection.kind === "auto") {
      throw new UnsupportedTextModelProviderError(
        normalized,
        null,
        "Auto model routing must resolve to a concrete supported model before text invocation.",
      )
    }
    return refuseUnsupportedTextProvider(normalized)
  }
  // Z.ai's bare GLM spelling remains a documented compatibility shortcut.
  if (normalized.startsWith("glm-")) return "zai"
  if (
    normalized.startsWith("gpt-") ||
    normalized.startsWith("chatgpt-") ||
    normalized.startsWith("o1") ||
    normalized.startsWith("o3") ||
    normalized.startsWith("o4")
  ) {
    return "openai"
  }
  if (normalized.startsWith("claude-")) return "anthropic"
  if (normalized.startsWith("gemini-")) return "gemini"

  return refuseUnsupportedTextProvider(normalized)
}

function refuseUnsupportedTextProvider(normalized: string): never {
  const providerId = normalized.includes(":")
    ? normalized.slice(0, normalized.indexOf(":")) || null
    : null
  throw new UnsupportedTextModelProviderError(
    normalized,
    providerId,
    providerId
      ? `Text model provider "${providerId}" is not supported by the generic text runtime.`
      : `Text model id "${normalized || "(empty)"}" does not identify a supported provider.`,
  )
}

export function stripProviderPrefix(modelId: string): string {
  return stripCodevalancheModelProviderPrefix(modelId)
}
