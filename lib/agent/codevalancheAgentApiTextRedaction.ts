import { redactSecretLikeJsonLines, redactSecretLikeStructure } from "./codevalancheSecretLikeRedaction.ts"

/**
 * Lot G — G3 (TR-13e): the text pass the agent API applies to every answer it
 * serializes (`sanitizeCodevalancheAgentApiResponse`), in ONE place. The Studio
 * applies the same pass to the run events its stream delivers as stored
 * (`codevalancheAgentStudioClientRunLedger.ts`), so a driven run's events match
 * what `/events` answers. The shared rules in codevalancheSecretLikeRedaction
 * use only the browser-safe provider catalog, so both runtimes load them.
 */
export function redactCodevalancheAgentApiText(text: string): string {
  return redactSecretLikeJsonLines(text, { policy: "api" })
}

export function redactCodevalancheAgentApiStructure<T>(value: T): T {
  return redactSecretLikeStructure(value, { policy: "api" })
}
