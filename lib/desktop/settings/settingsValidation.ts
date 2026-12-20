import { classifyCodevalancheModelSelection } from "../../ai/codevalancheProviderContracts.ts"
import { resolveCodevalanchePersistedProviderDriverId } from "../../ai/providerIdentity.ts"
import { getCodevalancheDesktopAiProviderDefinition } from "../codevalancheDesktopProviderCatalog.ts"
import { validateCodevalancheDesktopProviderBaseUrlOverride } from "../codevalancheDesktopProviderEndpointPolicy.ts"
import { isCodevalancheDesktopProviderActivation, type CodevalancheDesktopProviderSettings } from "./providerSettings.ts"
import { LOCAL_PROVIDER_IDS, REMOTE_PROVIDER_IDS } from "./providerReadiness.ts"
import { isValidCodevalancheModelFavorites } from "./modelFavoritesSettings.ts"
import { CodevalancheModelPreferenceSchema } from "../../ai/codevalancheModelPreference.ts"
import type {
  CodevalancheDesktopRoutingPolicy,
  CodevalancheDesktopSettings,
  CodevalancheDesktopSettingsValidationResult,
} from "../codevalancheDesktopSettings.ts"

export const SCHEMA_VERSION = "1.0.0"
export const CODEVALANCHE_DESKTOP_ROUTING_POLICIES: readonly CodevalancheDesktopRoutingPolicy[] = [
  "balanced",
  "best_quality",
  "local_first",
]
const CODEVALANCHE_DESKTOP_LOCAL_AI_CODING_DRIVER_IDS: readonly string[] = [
  "creator-local",
  "lmstudio",
  "openai-compatible-local",
]

export function isSupportedCodevalancheDesktopSettingsSchemaVersion(value: unknown): boolean {
  return value === SCHEMA_VERSION
}

export function isValidCodevalancheDesktopHiddenModelIdsInput(value: unknown): boolean {
  if (!Array.isArray(value)) return false
  return value.every((entry) => typeof entry === "string" && entry.trim().length > 0 && entry.trim().length <= 200)
}

export function isValidCodevalancheDesktopSecretRefInput(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const secretRef = value as Record<string, unknown>
  return typeof secretRef.secretName === "string"
    && secretRef.secretName.trim().length > 0
    && (secretRef.version === undefined || typeof secretRef.version === "string")
}

/** Canonicalize concrete, case-sensitive local coding model ids. */
export function normalizeCodevalancheDesktopLocalAiCodingModelIds(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const result: string[] = []
  const seen = new Set<string>()
  for (const value of input) {
    if (typeof value !== "string") continue
    const selection = classifyCodevalancheModelSelection(value)
    if (selection.kind !== "qualified") continue
    if (!CODEVALANCHE_DESKTOP_LOCAL_AI_CODING_DRIVER_IDS.includes(selection.driverId)) continue
    if (selection.modelId.toLowerCase() === "local-auto") continue
    if (seen.has(selection.qualifiedId)) continue
    seen.add(selection.qualifiedId)
    result.push(selection.qualifiedId)
  }
  return result
}

export function normalizeCodevalancheDesktopProviderOrder(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const result: string[] = []
  const seen = new Set<string>()
  for (const value of input) {
    if (typeof value !== "string") continue
    const providerId = resolveCodevalanchePersistedProviderDriverId(value.trim())
    if (!providerId || seen.has(providerId)) continue
    seen.add(providerId)
    result.push(providerId)
  }
  return result
}

/** Validate document shape and provider authority before accepting a settings backup. */
export function validateCodevalancheDesktopSettings(
  settings: CodevalancheDesktopSettings,
): CodevalancheDesktopSettingsValidationResult {
  const errors: string[] = []
  if (settings.defaultModelPreference !== undefined && !CodevalancheModelPreferenceSchema.nullable().safeParse(settings.defaultModelPreference).success) errors.push("Invalid defaultModelPreference")
  if (settings.modelFavorites !== undefined && !isValidCodevalancheModelFavorites(settings.modelFavorites)) {
    errors.push("modelFavorites must be version 1 with at most six unique native model references and slot ids")
  }
  if (typeof settings.schemaVersion !== "string" || settings.schemaVersion.trim().length === 0) {
    errors.push("schemaVersion must be a non-empty string")
  } else if (!isSupportedCodevalancheDesktopSettingsSchemaVersion(settings.schemaVersion)) {
    errors.push("Unsupported settings schemaVersion")
  }
  if (
    settings.routingPolicy !== undefined &&
    !CODEVALANCHE_DESKTOP_ROUTING_POLICIES.includes(settings.routingPolicy)
  ) {
    errors.push(`routingPolicy must be one of: ${CODEVALANCHE_DESKTOP_ROUTING_POLICIES.join(", ")}`)
  }
  if (settings.providerOrder !== undefined) {
    if (!Array.isArray(settings.providerOrder)) {
      errors.push("providerOrder must be an array when provided")
    } else if (normalizeCodevalancheDesktopProviderOrder(settings.providerOrder).length !== settings.providerOrder.length) {
      errors.push("providerOrder must contain unique known provider ids")
    }
  }
  if (settings.localAiCodingModelIds !== undefined) {
    if (!Array.isArray(settings.localAiCodingModelIds)) {
      errors.push("localAiCodingModelIds must be an array when provided")
    } else if (
      normalizeCodevalancheDesktopLocalAiCodingModelIds(settings.localAiCodingModelIds).length !==
      settings.localAiCodingModelIds.length
    ) {
      errors.push("localAiCodingModelIds must contain unique concrete local model ids")
    }
  }
  if (
    settings.notifications !== undefined &&
    (settings.notifications === null ||
      typeof settings.notifications !== "object" ||
      Array.isArray(settings.notifications))
  ) {
    errors.push("notifications must be an object when provided")
  }
  if (
    settings.profile !== undefined &&
    (settings.profile === null ||
      typeof settings.profile !== "object" ||
      Array.isArray(settings.profile))
  ) {
    errors.push("profile must be an object when provided")
  }
  // Same narrowness as `onboarding`: a composer block whose MEMBERS are wrong
  // normalizes to Queue / auto-continue off / five minutes, which is exactly
  // the safe default. Only a shape normalization cannot survive is refused.
  if (
    settings.composer !== undefined &&
    (settings.composer === null ||
      typeof settings.composer !== "object" ||
      Array.isArray(settings.composer))
  ) {
    errors.push("composer must be an object when provided")
  }
  // Same narrowness as `composer`, and for the same reason: a terminal, diff or
  // projects block whose MEMBERS are wrong normalizes to Bottom / Auto,
  // whitespace shown, and "no remembered folder" — each of which is the safe
  // default. Only a shape normalization cannot survive is refused, because
  // refusing the settings FILE costs the user every provider they configured.
  if (
    settings.terminal !== undefined &&
    (settings.terminal === null ||
      typeof settings.terminal !== "object" ||
      Array.isArray(settings.terminal))
  ) {
    errors.push("terminal must be an object when provided")
  }
  if (
    settings.diff !== undefined &&
    (settings.diff === null ||
      typeof settings.diff !== "object" ||
      Array.isArray(settings.diff))
  ) {
    errors.push("diff must be an object when provided")
  }
  if (
    settings.git !== undefined &&
    (settings.git === null ||
      typeof settings.git !== "object" ||
      Array.isArray(settings.git))
  ) {
    errors.push("git must be an object when provided")
  }
  if (
    settings.projects !== undefined &&
    (settings.projects === null ||
      typeof settings.projects !== "object" ||
      Array.isArray(settings.projects))
  ) {
    errors.push("projects must be an object when provided")
  }
  // Same narrowness again, and for the same reason: a localization block whose
  // MEMBERS are wrong normalizes to "follow this machine", which is the default
  // and costs the user one re-pick. Refusing the whole settings file over a
  // stale locale tag would cost them every provider they had configured.
  if (
    settings.localization !== undefined &&
    (settings.localization === null ||
      typeof settings.localization !== "object" ||
      Array.isArray(settings.localization))
  ) {
    errors.push("localization must be an object when provided")
  }
  // Same narrowness as `composer`: a power block whose MEMBER is wrong
  // normalizes to OFF, which is the safe default. Only a shape normalization
  // cannot survive is refused.
  if (
    settings.power !== undefined &&
    (settings.power === null ||
      typeof settings.power !== "object" ||
      Array.isArray(settings.power))
  ) {
    errors.push("power must be an object when provided")
  }
  if (
    settings.computerUse !== undefined &&
    (settings.computerUse === null ||
      typeof settings.computerUse !== "object" ||
      Array.isArray(settings.computerUse))
  ) {
    errors.push("computerUse must be an object when provided")
  }
  // Same narrowness as `power`: a browser block whose MEMBERS are wrong
  // normalizes member by member to the shipped behaviour. Only a shape that
  // normalization cannot survive is refused.
  if (
    settings.browser !== undefined &&
    (settings.browser === null ||
      typeof settings.browser !== "object" ||
      Array.isArray(settings.browser))
  ) {
    errors.push("browser must be an object when provided")
  }
  // Same narrowness, same reason. Only a shape normalization cannot survive is
  // refused: an unknown pet id, a corrupt play record or an oversized sprite
  // sheet all normalize away, because losing every configured provider over a
  // decoration would be an absurd trade.
  if (
    settings.companion !== undefined &&
    (settings.companion === null ||
      typeof settings.companion !== "object" ||
      Array.isArray(settings.companion))
  ) {
    errors.push("companion must be an object when provided")
  }
  // Same narrowness as `power`, and for the same reason. An archive block whose
  // MEMBERS are wrong normalizes to auto-archive OFF with the shipped
  // threshold, which is the safe default in both directions: nothing is swept,
  // and the user re-picks one number. Refusing the settings FILE over a stale
  // day count would cost them every provider they configured.
  if (
    settings.archive !== undefined &&
    (settings.archive === null ||
      typeof settings.archive !== "object" ||
      Array.isArray(settings.archive))
  ) {
    errors.push("archive must be an object when provided")
  }
  // Same narrowness: wrong MEMBERS normalize to the shipped voice defaults
  // (this computer, detect the language); only a block that is not an object
  // at all is refused.
  if (
    settings.voice !== undefined &&
    (settings.voice === null ||
      typeof settings.voice !== "object" ||
      Array.isArray(settings.voice))
  ) {
    errors.push("voice must be an object when provided")
  }
  if (
    settings.automations !== undefined &&
    (settings.automations === null ||
      typeof settings.automations !== "object" ||
      Array.isArray(settings.automations))
  ) {
    errors.push("automations must be an object when provided")
  }
  if (
    settings.updates !== undefined &&
    (settings.updates === null ||
      typeof settings.updates !== "object" ||
      Array.isArray(settings.updates))
  ) {
    errors.push("updates must be an object when provided")
  }
  // Deliberately narrower than the other blocks: an onboarding record whose
  // MEMBERS are wrong normalizes to a fresh walk, which costs a first-time user
  // one welcome slide. Only a shape normalization cannot survive - an array, a
  // string - is worth refusing the whole settings file over.
  if (settings.onboarding !== undefined && Array.isArray(settings.onboarding)) {
    errors.push("onboarding must be an object when provided")
  }
  if (!Array.isArray(settings.providers)) {
    errors.push("providers must be an array")
    return { valid: false, errors }
  }
  const seenIds = new Set<string>()
  for (const p of settings.providers) {
    const rawProvider = p as CodevalancheDesktopProviderSettings & Record<string, unknown>
    if (typeof p.providerId !== "string" || p.providerId.trim().length === 0) {
      errors.push("Each provider must have a non-empty providerId")
      continue
    }
    const pid = p.providerId.trim()
    if (seenIds.has(pid)) {
      errors.push(`Duplicate providerId: ${pid}`)
    }
    seenIds.add(pid)
    const isKnownLocal = LOCAL_PROVIDER_IDS.has(pid)
    const isKnownRemote = REMOTE_PROVIDER_IDS.has(pid)
    const providerDef = getCodevalancheDesktopAiProviderDefinition(pid)
    if (typeof rawProvider.enabled !== "boolean") {
      errors.push(`Provider "${pid}" enabled must be a boolean`)
    }
    if (
      rawProvider.activation !== undefined
      && !isCodevalancheDesktopProviderActivation(rawProvider.activation)
    ) {
      errors.push(`Provider "${pid}" activation must be one of: auto, enabled, disabled`)
    }
    if (!isKnownLocal && !isKnownRemote && p.enabled) {
      errors.push(`Unknown providerId must remain disabled: ${pid}`)
    }
    // API-key providers that are enabled must have a secret ref.
    if (providerDef?.secretRequired && p.enabled && p.secretRef === undefined) {
      errors.push(`Provider "${pid}" is enabled but has no secretRef`)
    }
    // A secretRef must have a non-empty secretName.
    if (rawProvider.secretRef !== undefined) {
      if (!isValidCodevalancheDesktopSecretRefInput(rawProvider.secretRef)) {
        errors.push(`Provider "${pid}" has a secretRef with an empty secretName`)
      }
    }
    if (rawProvider.baseUrlOverride !== undefined && typeof rawProvider.baseUrlOverride !== "string") {
      errors.push(`Provider "${pid}" endpoint override must be a string`)
    } else {
      const endpointError = validateCodevalancheDesktopProviderBaseUrlOverride(
        pid,
        rawProvider.baseUrlOverride as string | undefined,
      )
      if (endpointError) errors.push(endpointError)
    }
    if (
      rawProvider.pinnedModelId !== undefined
      && (typeof rawProvider.pinnedModelId !== "string" || rawProvider.pinnedModelId.trim().length === 0)
    ) {
      errors.push(`Provider "${pid}" pinnedModelId must be a non-empty string`)
    }
    if (rawProvider.pinnedModelPreference !== undefined && !CodevalancheModelPreferenceSchema.nullable().safeParse(rawProvider.pinnedModelPreference).success) errors.push(`Provider "${pid}" has invalid pinnedModelPreference`)
    if (
      rawProvider.hiddenModelIds !== undefined
      && !isValidCodevalancheDesktopHiddenModelIdsInput(rawProvider.hiddenModelIds)
    ) {
      errors.push(`Provider "${pid}" hiddenModelIds must be an array of non-empty strings`)
    }
  }
  return errors.length === 0 ? { valid: true } : { valid: false, errors }
}
