import type { CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog"
import type { CodevalancheModelChoice } from "@/lib/ai/codevalancheProviderContracts"
import type { CodevalancheHarnessExecutabilityProjection } from "@/lib/ai/codevalancheHarnessExecutability"
import type { CodevalancheProviderConnectionEntry } from "@/lib/ai/codevalancheProviderConnections"
import type { CodevalancheProviderCatalogState } from "./codevalancheStudioProviderCatalogRows"
import type { CodevalancheConfiguredConnectionInventory } from "@/lib/ai/codevalancheConfiguredConnections"

export type CodevalancheChatModelsFallbackReason =
  | "missing_api_key"
  | "empty_live_discovery"
  | "live_discovery_failed"
  | "settings_authority_unavailable"
  | null

export type CodevalancheChatModelsResponse = {
  source: "live" | "fallback" | "mixed"
  degraded: boolean
  fallbackReason: CodevalancheChatModelsFallbackReason
  defaultModelId: string
  models: CodevalancheChatModelOption[]
  /** Native inventory before picker visibility preferences, for Settings. */
  catalogModels?: CodevalancheChatModelOption[]
  selectedModelChoice?: CodevalancheModelChoice | null
  connections?: readonly CodevalancheProviderConnectionEntry[]
  configuredConnectionInventory?: CodevalancheConfiguredConnectionInventory
  configuredConnectionInventoryError?: "invalid_snapshot"
  /** The host's harness-executability verdict; projected onto each option. */
  harnessExecutability?: CodevalancheHarnessExecutabilityProjection | null
  /**
   * True when the host served a previous answer (memory or on-disk snapshot)
   * and is recomputing behind it; the discovery client polls again until
   * this clears, so the picker never waits for a live sweep to paint.
   */
  revalidating?: boolean
  /**
   * 4B.1: one state per provider — fresh / stale / loading / error — from the
   * host's per-provider catalog resource. The response carried these and every
   * consumer dropped them (review finding, 2026-09-12), so a catalog that was
   * published early BECAUSE one provider was still loading looked simply short:
   * nothing on screen said which provider was missing or why. They are
   * presentation only and grant nothing — what is selectable stays the resolved
   * selection's and the readiness rules' answer.
   */
  providerCatalogs?: readonly CodevalancheProviderCatalogState[]
  /**
   * P5: an opaque token for the WORLD this answer describes — the host's model
   * authority plus its own retirement generation, published as an ordinal so it
   * carries no credential, path or epoch. Two answers with the same token
   * describe the same machine and differ only in how much of it has been read;
   * a changed token means the machine changed (a saved key, a Codex sign-in, a
   * settings write the host retired its answers for), which is what tells the
   * discovery client to start its bounded revalidation over instead of counting
   * the new answer against the old one's budget.
   */
  catalogGeneration?: string
  /**
   * Rows no list offers, served only so a saved conversation still resolves
   * and runs (owner, 11 Oct 2026: Codex's retired "Default" row). Read through
   * `mergeCodevalancheStudioStoredOnlyModels`; the phone never sees them.
   */
  storedOnlyModels?: CodevalancheChatModelOption[]
}

export type CodevalancheChatModelsStatus = "loading" | "live" | "mixed" | "fallback"

/**
 * The models a surface RESOLVES against: the offered list plus the host's
 * stored-only rows, each marked `storedOnly` so no list ever offers it.
 */
export function mergeCodevalancheStudioStoredOnlyModels(response: {
  readonly models?: readonly CodevalancheChatModelOption[] | null
  readonly storedOnlyModels?: readonly CodevalancheChatModelOption[] | null
}): CodevalancheChatModelOption[] {
  const models = Array.isArray(response.models) ? [...response.models] : []
  if (!Array.isArray(response.storedOnlyModels) || response.storedOnlyModels.length === 0) return models
  const offered = new Set(models.map((model) => model.id))
  return [
    ...models,
    ...response.storedOnlyModels
      .filter((model) => !offered.has(model.id))
      .map((model) => ({ ...model, storedOnly: true as const })),
  ]
}
