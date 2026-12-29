import { getCodevalancheDesktopAiProviderDefinition } from "../../desktop/codevalancheDesktopProviderCatalog.ts"
import { resolveCodevalancheProviderDriverAlias } from "../providerIdentity.ts"
import { resolveTextModelProviderId, stripProviderPrefix } from "../textModelProviderIds.ts"

/**
 * Does this provider take pictures itself? The provider catalog's `vision`
 * token is the only authority; an unregistered spelling answers no.
 */
export function providerReadsImages(driverId: string): boolean {
  const id = resolveCodevalancheProviderDriverAlias(driverId)
  return id !== null
    && (getCodevalancheDesktopAiProviderDefinition(id)?.capabilities.includes("vision") ?? false)
}

/**
 * The same question for one text model. Some models of a provider that takes
 * pictures have no image endpoint, so the model may only narrow the answer.
 */
export function textModelReadsImages(modelId: string): boolean {
  const provider = resolveTextModelProviderId(modelId)
  if (!providerReadsImages(provider)) return false
  const name = stripProviderPrefix(modelId).trim().toLowerCase()
  if (name.includes("embedding")) return false
  return provider !== "openai" || !(name.startsWith("gpt-3.5") || name.startsWith("text-"))
}
