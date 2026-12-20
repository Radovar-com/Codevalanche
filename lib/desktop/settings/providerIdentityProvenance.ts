import { resolveCodevalanchePersistedProviderDriverId } from "../../ai/providerIdentity.ts"
import type { CodevalancheDesktopProviderSettings } from "./providerSettings.ts"
// ---------------------------------------------------------------------------
// Internal constants
// ---------------------------------------------------------------------------
export type CodevalancheDesktopProviderIdentityProvenance = "canonical" | "alias" | "unknown"

export const CODEVALANCHE_DESKTOP_PROVIDER_IDENTITY_PROVENANCE = new WeakMap<
  object,
  CodevalancheDesktopProviderIdentityProvenance
>()


export function resolveCodevalancheDesktopProviderIdentityProvenance(
  provider: Record<string, unknown>,
): CodevalancheDesktopProviderIdentityProvenance {
  const preserved = CODEVALANCHE_DESKTOP_PROVIDER_IDENTITY_PROVENANCE.get(provider)
  if (preserved) return preserved
  const persistedProviderId = typeof provider.providerId === "string" ? provider.providerId.trim() : ""
  const canonicalProviderId = resolveCodevalanchePersistedProviderDriverId(persistedProviderId)
  if (!canonicalProviderId) return "unknown"
  return canonicalProviderId === persistedProviderId ? "canonical" : "alias"
}


export function copyCodevalancheDesktopProviderIdentityProvenance(
  source: CodevalancheDesktopProviderSettings,
  target: CodevalancheDesktopProviderSettings,
): void {
  CODEVALANCHE_DESKTOP_PROVIDER_IDENTITY_PROVENANCE.set(
    target,
    resolveCodevalancheDesktopProviderIdentityProvenance(source as CodevalancheDesktopProviderSettings & Record<string, unknown>),
  )
}
