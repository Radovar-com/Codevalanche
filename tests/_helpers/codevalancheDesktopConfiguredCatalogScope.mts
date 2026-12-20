import { createHash } from "node:crypto"
import type { CodevalancheConnectionPublicDto } from "../../lib/ai/codevalancheConnectionsContracts.ts"
import { resolveCodevalancheProviderDriverAlias } from "../../lib/ai/providerIdentity.ts"
import type { CodevalancheDesktopProviderCatalogExplicitScope, CodevalancheDesktopScopedProviderCatalogEntry } from "../../lib/desktop/codevalancheDesktopProviderCatalogResource.ts"
import type { CodevalancheProviderModelDescriptorSource } from "../../lib/ai/codevalancheProviderModelDescriptors.ts"
import { normalizeCodevalancheCompatibleCloudBaseUrl } from "../../lib/ai/codevalancheCompatibleCloudEndpointPolicy.ts"
export type CodevalancheConfiguredScopedCatalog = CodevalancheDesktopScopedProviderCatalogEntry<readonly { readonly id: string; readonly source?: CodevalancheProviderModelDescriptorSource }[]>

/** Descriptive scope for connection-specific model discovery, never a run capability. */
export function buildCodevalancheConfiguredApiCatalogObservation(row: CodevalancheConnectionPublicDto, storeEpoch: string) {
  const driverId = resolveCodevalancheProviderDriverAlias(row.providerId)
  if (!driverId || !row.activation || !row.credentialRef || row.configurationState === "unsupported_version") return null
  let scopeId = "desktop-global"
  if (row.providerId === "openai-compatible-cloud") {
    try {
      if (row.runConfig?.protocol !== "chat_completions") return null
      const baseUrl = normalizeCodevalancheCompatibleCloudBaseUrl(row.runConfig.baseUrl)
      scopeId = "cloud-" + createHash("sha256").update(JSON.stringify([baseUrl, row.runConfig.protocol])).digest("hex")
    } catch { return null }
  }
  const explicitScope: CodevalancheDesktopProviderCatalogExplicitScope = {
    connectionId: row.connectionId, configRevision: row.configRevision, credentialRef: row.credentialRef,
    activationId: row.activation.activationId, storeEpoch, runtimeRevision: "connections-provider-models@1",
    policyId: row.activation.policyId, policyRevision: row.activation.policyRevision,
    context: { routeId: "provider-models", methodId: "api_key", environmentId: storeEpoch, accountId: null, selectionId: null, scopeId },
  }
  return { providerId: driverId, explicitScope,
    authorityGeneration: createHash("sha256").update(JSON.stringify(explicitScope)).digest("hex") }
}

/** Compatible old catalog knowledge can be shown stale; its verification is not transferred. */
export function findCodevalancheConfiguredApiCatalog(row: CodevalancheConnectionPublicDto, storeEpoch: string,
  observations: readonly CodevalancheConfiguredScopedCatalog[]): { current: CodevalancheConfiguredScopedCatalog | null; knowledge: CodevalancheConfiguredScopedCatalog | null } {
  const expected = buildCodevalancheConfiguredApiCatalogObservation(row, storeEpoch)
  if (!expected) return { current: null, knowledge: null }
  let knowledge: CodevalancheConfiguredScopedCatalog | null = null
  for (const entry of observations) {
    const scope = entry.explicitScope, desired = expected.explicitScope
    if (entry.providerId !== expected.providerId || scope.connectionId !== desired.connectionId || scope.storeEpoch !== desired.storeEpoch
      || scope.runtimeRevision !== desired.runtimeRevision || scope.policyId !== desired.policyId || scope.policyRevision !== desired.policyRevision
      || scope.credentialRef?.credentialId !== desired.credentialRef?.credentialId || scope.credentialRef?.version !== desired.credentialRef?.version
      || scope.context.routeId !== desired.context.routeId || scope.context.methodId !== desired.context.methodId
      || scope.context.environmentId !== desired.context.environmentId || scope.context.accountId !== desired.context.accountId
      || scope.context.selectionId !== desired.context.selectionId || scope.context.scopeId !== desired.context.scopeId) continue
    if (scope.configRevision === desired.configRevision && scope.activationId === desired.activationId && entry.authorityGeneration === expected.authorityGeneration) {
      return { current: entry, knowledge: entry }
    }
    if (entry.value !== null && (!knowledge || (entry.observedAtMs ?? -1) > (knowledge.observedAtMs ?? -1))) knowledge = entry
  }
  return { current: null, knowledge }
}
