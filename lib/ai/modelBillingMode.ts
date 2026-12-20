import { resolveCodevalancheModelProviderDriverId } from "./providerIdentity.ts"
import { classifyCodevalancheModelSelection } from "./codevalancheProviderContracts.ts"
import { normalizeConfiguredTextModelId } from "./codevalancheModelPolicy.ts"
import { resolveCodevalancheDesktopAiProviderBillingMode } from "../desktop/codevalancheDesktopProviderCatalog.ts"
import type { CodevalancheAiBillingMode } from "./textModelBillingTypes.ts"

export type { CodevalancheAiBillingMode } from "./textModelBillingTypes.ts"

export class CodevalancheAiBillingModeResolutionError extends Error {
  readonly code = "codevalanche_ai_billing_mode_unknown_provider"
  readonly modelId: string | null
  readonly providerId: string | null

  constructor(modelId: string | null, providerId: string | null) {
    super(
      providerId
        ? `No authoritative billing mode is registered for provider "${providerId}".`
        : `Model "${modelId || "(empty)"}" does not identify a provider with an authoritative billing mode.`,
    )
    this.name = "CodevalancheAiBillingModeResolutionError"
    this.modelId = modelId
    this.providerId = providerId
  }
}

export function resolveCodevalancheAiBillingMode(input: {
  modelId?: string | null
  billingMode?: CodevalancheAiBillingMode | null
}): CodevalancheAiBillingMode {
  const authoritative = resolveAuthoritativeBillingMode(input.modelId)
  if (input.billingMode && input.billingMode !== authoritative) {
    throw new Error(`codevalanche_ai_billing_mode_authority_mismatch:${input.billingMode}:${authoritative}`)
  }
  return authoritative
}

export function codevalancheAiBillingModeUsesFinancialStop(input: {
  modelId?: string | null
  billingMode?: CodevalancheAiBillingMode | null
}) {
  try {
    return resolveCodevalancheAiBillingMode(input) === "metered_api"
  } catch (error) {
    if (error instanceof CodevalancheAiBillingModeResolutionError) {
      return true
    }
    throw error
  }
}

function resolveAuthoritativeBillingMode(modelId: string | null | undefined): CodevalancheAiBillingMode {
  const normalized = modelId
    ? normalizeConfiguredTextModelId(modelId) || null
    : null
  // Shape comes from the shared classifier: only a fully-qualified id (known
  // prefix, non-empty model) may reach the provider catalog. The grant itself
  // stays on the case-sensitive model-prefix resolver: billing is a financial
  // gate, so a spelling the strict resolver refuses (e.g. the persisted-row
  // alias "claude-cli:") keeps failing closed instead of inheriting the
  // classifier's wider alias table.
  const selection = normalized === null ? null : classifyCodevalancheModelSelection(normalized)
  const providerId = normalized !== null && selection?.kind === "qualified"
    ? resolveCodevalancheModelProviderDriverId(normalized)
    : null
  const billingMode = providerId
    ? resolveCodevalancheDesktopAiProviderBillingMode(providerId)
    : null
  if (!billingMode) {
    throw new CodevalancheAiBillingModeResolutionError(normalized, providerId)
  }
  return billingMode
}
