import { resolveCodevalanchePersistedProviderDriverId } from "../../ai/providerIdentity.ts"
import { getCodevalancheDesktopAiProviderDefinition } from "../codevalancheDesktopProviderCatalog.ts"
import { assertClaudeCliSelectedModelId, ClaudeCliModelIdValidationError } from "../claudeCliInvocationIdentity.ts"
import { CodevalancheModelPreferenceSchema, type CodevalancheModelPreference } from "../../ai/codevalancheModelPreference.ts"
import { isCodevalancheHarnessDefaultModelId } from "../../ai/codevalancheHarnessDefaultModel.ts"
import { normalizeCodevalancheConnectionModelSettings, type CodevalancheConnectionModelSettings } from "./connectionModelSettings.ts"

/**
 * A stable opaque reference to a secret stored in the OS credential store.
 * The actual secret value is never held in memory beyond the moment of use.
 */
export type CodevalancheDesktopSecretRef = {
  /** Logical name of the secret, e.g. "openai_api_key". */
  readonly secretName: string
  /** Optional version tag for rotation support. */
  readonly version?: string
}
export type CodevalancheDesktopProviderActivation = "auto" | "enabled" | "disabled"
/** Per-provider configuration stored in Desktop settings. */
export type CodevalancheDesktopProviderSettings = {
  /** Provider identifier matching CodevalancheDesktopAiProviderId. */
  readonly providerId: string
  /** Persisted provider activation policy; optional during legacy-enabled compatibility. */
  readonly activation?: CodevalancheDesktopProviderActivation
  /** Legacy compatibility projection retained while consumers migrate to activation. */
  readonly enabled: boolean
  /**
   * Reference to the stored API key. Must be a secret ref, never a raw value.
   * Local providers may leave this undefined.
   */
  readonly secretRef?: CodevalancheDesktopSecretRef
  /** Override the default base URL for this provider. */
  readonly baseUrlOverride?: string
  /** When provided, the user explicitly pinned a model for this provider. */
  readonly pinnedModelId?: string
  readonly pinnedModelPreference?: CodevalancheModelPreference | null
  /** UUID-scoped presentation preferences and next-run model intent, never authority. */
  readonly connectionModelSettings?: readonly CodevalancheConnectionModelSettings[]
  /**
   * Model ids from THIS connection's own catalog that the user explicitly
   * hid from the model selector. Absent or empty means every model this
   * connection offers stays visible — the product's curated default — so a
   * profile that never touched a toggle sees no behavior change.
   *
   * Per-connection, not global: the owner's own rationale (2026-09-03) is
   * that the same model name can be served by two different connections
   * (e.g. a Z.ai API key and a future second Z.ai key) at different prices,
   * so one visibility list shared across connections could not express
   * "show it from this one, not that one".
   */
  readonly hiddenModelIds?: readonly string[]
}
export function normalizeCodevalancheDesktopLocalModelId(modelId: string): string {
  return modelId.trim()
}
export function isCodevalancheDesktopProviderActivation(value: unknown): value is CodevalancheDesktopProviderActivation {
  return value === "auto" || value === "enabled" || value === "disabled"
}

export function resolveCodevalancheDesktopProviderActivation(
  provider: CodevalancheDesktopProviderSettings,
): CodevalancheDesktopProviderActivation {
  if (isCodevalancheDesktopProviderActivation(provider.activation)) return provider.activation
  const definition = getCodevalancheDesktopAiProviderDefinition(provider.providerId)
  if (definition?.kind === "remote_subscription" && !provider.enabled) return "auto"
  return provider.enabled ? "enabled" : "disabled"
}

// ---------------------------------------------------------------------------
// normalizeCodevalancheDesktopProviderSettings
// ---------------------------------------------------------------------------
/**
 * Accepts a partial or malformed provider settings object and returns a clean,
 * fully typed CodevalancheDesktopProviderSettings.
 *
 * If the input contains a raw `apiKey` or `secret` field it is stripped and
 * not propagated – callers must supply a `secretRef` instead.
 */
export function normalizeCodevalancheDesktopProviderSettings(
  input: Record<string, unknown>,
): CodevalancheDesktopProviderSettings {
  const persistedProviderId = typeof input.providerId === "string" ? input.providerId.trim() : ""
  const canonicalProviderId = resolveCodevalanchePersistedProviderDriverId(persistedProviderId)
  const providerId = canonicalProviderId ?? persistedProviderId
  const providerDefinition = canonicalProviderId === null
    ? null
    : getCodevalancheDesktopAiProviderDefinition(canonicalProviderId)
  const requestedActivation = isCodevalancheDesktopProviderActivation(input.activation)
    ? input.activation
    : null
  const activation: CodevalancheDesktopProviderActivation | undefined = requestedActivation ?? (
    canonicalProviderId !== null
    && providerDefinition?.kind === "remote_subscription"
    && input.enabled !== true
      ? "auto"
      : undefined
  )
  const enabled = canonicalProviderId !== null && (
    activation === "enabled"
      ? true
      : activation === "disabled"
        ? false
        : input.enabled === true
  )
  // Extract secretRef if it looks valid; ignore everything else.
  let secretRef: CodevalancheDesktopSecretRef | undefined
  if (
    input.secretRef !== null &&
    typeof input.secretRef === "object" &&
    typeof (input.secretRef as Record<string, unknown>).secretName === "string" &&
    ((input.secretRef as Record<string, unknown>).secretName as string).trim().length > 0
  ) {
    const ref = input.secretRef as Record<string, unknown>
    secretRef = {
      secretName: (ref.secretName as string).trim(),
      ...(typeof ref.version === "string" ? { version: ref.version } : {}),
    }
  }
  const baseUrlOverride =
    typeof input.baseUrlOverride === "string" && input.baseUrlOverride.trim().length > 0
      ? input.baseUrlOverride.trim()
      : undefined
  const historicalDefault = typeof input.pinnedModelId === "string" && isCodevalancheHarnessDefaultModelId(input.pinnedModelId)
  if (!historicalDefault) assertClaudeCliSelectedModelId(typeof input.pinnedModelId === "string" ? input.pinnedModelId : undefined, canonicalProviderId)
  const pinnedModelId =
    typeof input.pinnedModelId === "string" && input.pinnedModelId.trim().length > 0
      ? historicalDefault ? input.pinnedModelId : normalizeCodevalancheDesktopLocalModelId(input.pinnedModelId.trim())
      : undefined
  const hiddenModelIds = normalizeCodevalancheDesktopHiddenModelIds(input.hiddenModelIds)
  const preference = CodevalancheModelPreferenceSchema.nullable().safeParse(input.pinnedModelPreference)
  return {
    providerId,
    ...(activation !== undefined ? { activation } : {}),
    enabled,
    ...(secretRef !== undefined ? { secretRef } : {}),
    ...(baseUrlOverride !== undefined ? { baseUrlOverride } : {}),
    ...(pinnedModelId !== undefined ? { pinnedModelId } : {}),
    ...(preference.success ? { pinnedModelPreference: preference.data } : {}),
    ...(input.connectionModelSettings !== undefined ? { connectionModelSettings: normalizeCodevalancheConnectionModelSettings(input.connectionModelSettings, providerId) } : {}),
    ...(hiddenModelIds !== undefined ? { hiddenModelIds } : {}),
  }
}

export type CodevalancheDesktopProviderSettingsWarning = {
  readonly code: "claude_model_id_invalid"
  readonly providerId: string
  readonly field: "pinnedModelId"
  readonly action: "ignored"
}

/** Stored/imported pins are recoverable; mutations keep the strict normalizer. */
export function normalizeCodevalancheDesktopProviderSettingsForLoad(
  input: Record<string, unknown>,
  onWarning?: (warning: CodevalancheDesktopProviderSettingsWarning) => void,
): CodevalancheDesktopProviderSettings {
  try {
    return normalizeCodevalancheDesktopProviderSettings(input)
  } catch (error) {
    if (!(error instanceof ClaudeCliModelIdValidationError)) throw error
    const recovered = { ...input }
    delete recovered.pinnedModelId
    const provider = normalizeCodevalancheDesktopProviderSettings(recovered)
    onWarning?.({
      code: error.code,
      providerId: resolveCodevalanchePersistedProviderDriverId(provider.providerId) ?? "unknown",
      field: "pinnedModelId",
      action: "ignored",
    })
    return provider
  }
}

/**
 * Trimmed, deduplicated, non-empty model ids only. `undefined` (rather than
 * an empty array) when nothing survives, so a provider row with no hidden
 * models omits the field entirely — the same "absent means default" shape
 * every other optional provider field already uses.
 */
function normalizeCodevalancheDesktopHiddenModelIds(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== "string") continue
    const trimmed = entry.trim()
    if (trimmed.length > 0 && trimmed.length <= 200) seen.add(trimmed)
  }
  // An explicit empty list means show every model. Omitting it would make
  // the settings merge retain the previously hidden models.
  return Object.freeze([...seen])
}
