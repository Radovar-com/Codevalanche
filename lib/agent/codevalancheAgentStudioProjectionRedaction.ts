import { maskProviderTokenShapes, providerTokenPatterns } from "../codevalanche/redaction/secretShapes.ts"
import { redactSecretLikeJsonLines } from "./codevalancheSecretLikeRedaction.ts"

const STUDIO_TOKEN_RULES = providerTokenPatterns("studioProjection")

export function redactCodevalancheAgentStudioProjectionText(text: string): string {
  // Apply the short-token pass after literal-aware processing of source and diff text.
  const projected = redactSecretLikeJsonLines(text, { policy: "provider", keyRule: true })
  return maskProviderTokenShapes(projected, STUDIO_TOKEN_RULES, "[REDACTED]")
}
