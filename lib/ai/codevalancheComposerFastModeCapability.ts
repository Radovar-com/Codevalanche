/**
 * Whether the composer may offer "Fast mode", and what enabling it does.
 *
 * WHY THERE IS NO GLOBAL SPEED SETTING. Speed is not a property of Codevalanche;
 * it is a property of one exact binding — this provider, under this account,
 * for this model, executed by this harness. A global preference would have to
 * either lie on every binding that has no such parameter, or quietly do
 * nothing, and both are worse than the control being absent. So the toggle
 * lives inside the Reasoning popover, above the effort scale, and appears only
 * where the four-part binding below actually declares the capability.
 *
 * WHY NOTHING IS HARDCODED PER PROVIDER. This module names no model family.
 * A capability is a DECLARATION carried on the model descriptor by whoever
 * discovered it from the harness. If GPT, Claude or anything else gains a
 * native fast parameter tomorrow, this file does not change; if a provider
 * expresses speed only through its effort levels, no declaration exists, no
 * toggle renders, and the effort scale remains the whole control — which is
 * the correct outcome, not a gap.
 *
 * WHY THE PROMPT IS NOT INVOLVED. `parameterName`/`parameterValue` are
 * transmitted as the harness declared them, byte for byte. Fast mode never
 * appends an instruction, never rewrites the user's message, and never adds a
 * system preamble asking a model to hurry.
 */

import type { CodevalancheNativeSpeedTier } from "./codevalancheNativeSpeedTypes.ts"

/**
 * A native fast-mode declaration, as published by the harness for one exact
 * model binding.
 *
 * `supportedEffortsWhenEnabled` exists because turning Fast on can NARROW what
 * a model will accept. Codevalanche does not compute that intersection itself and
 * does not assume the set is unchanged: the harness publishes the replacement
 * contract, and the effort control is rebuilt from it.
 */
export type CodevalancheNativeFastModeCapability = {
  /** The native request parameter's name, exactly as the harness spells it. */
  readonly parameterName: string
  /** The native value Fast sends. Transmitted unchanged; never interpreted. */
  readonly parameterValue: string
  /**
   * Efforts the model accepts WHILE Fast is enabled. Absent means the harness
   * declared no change, so the base efforts stand.
   */
  readonly supportedEffortsWhenEnabled?: readonly string[]
  /** The effort the harness defaults to under Fast, when it names one. */
  readonly defaultEffortWhenEnabled?: string | null
  /** Optional harness-authored one-liner for the toggle's helper text. */
  readonly description?: string | null
  /**
   * Every speed the harness declares for this model beside its standard one,
   * in its own order. Absent on a harness (or an older saved list) that
   * declares only the one value above.
   */
  readonly tiers?: readonly CodevalancheNativeSpeedTier[]
}

/** The speeds a declaration offers, the primary one included. */
export function listCodevalancheNativeSpeedTiers(
  capability: CodevalancheNativeFastModeCapability | null | undefined,
): readonly CodevalancheNativeSpeedTier[] {
  if (!capability) return []
  const tiers = (capability.tiers ?? []).filter((tier) => isPresent(tier.value))
  return tiers.length > 0
    ? tiers
    : [{ value: capability.parameterValue, name: null, description: capability.description }]
}

/** One exact harness-owned request field. Fast mode never rewrites prompt text. */
export type CodevalancheComposerNativeParameter = {
  readonly name: string
  readonly value: string
}

export type CodevalancheComposerFastModeBinding = {
  /** Driver id of the selected model, e.g. "codex". Empty means no selection. */
  readonly providerId: string | null | undefined
  /**
   * The account/connection the run would execute under. Fast is persisted and
   * revalidated per model AND account, because one account may carry the
   * capability while another on the same provider does not.
   */
  readonly accountRef: string | null | undefined
  readonly modelId: string | null | undefined
  /** The harness that would execute this binding. */
  readonly harnessId: string | null | undefined
  /**
   * The declaration itself, republished onto the model option from live
   * discovery. Absent is a denial, never a default.
   */
  readonly nativeFastMode: CodevalancheNativeFastModeCapability | null | undefined
  /** True only when this harness adapter has a typed native parameter writer. */
  readonly nativeParameterWriter?: boolean
  /**
   * False when the harness binding is not currently verified — an unresolved
   * harness, a stale inventory, a snapshot standing in for live discovery.
   * A capability that cannot be re-checked right now is not offered.
   */
  readonly harnessVerified: boolean
}

export type CodevalancheComposerFastModeAvailability =
  | {
      readonly available: true
      /** Stable identity the stored preference is keyed by. */
      readonly bindingKey: string
      readonly capability: CodevalancheNativeFastModeCapability
    }
  | { readonly available: false; readonly bindingKey: null }

const UNAVAILABLE: CodevalancheComposerFastModeAvailability = { available: false, bindingKey: null }

/**
 * NUL, built from its code point so no raw control byte sits in this source.
 * Joining on it means a provider or model id that itself contains the
 * separator cannot alias a different binding's key.
 */
const FAST_MODE_BINDING_KEY_SEPARATOR = String.fromCharCode(0)

function isPresent(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0
}

/** Key a Fast preference by the whole binding. */
function buildCodevalancheComposerFastModeBindingKey(input: {
  readonly providerId: string
  readonly accountRef: string
  readonly modelId: string
  readonly harnessId: string
}): string {
  return [
    input.providerId,
    input.accountRef,
    input.modelId,
    input.harnessId,
  ].join(FAST_MODE_BINDING_KEY_SEPARATOR)
}

/**
 * Decide whether the Fast toggle may render for this binding.
 *
 * Every part must be present: a missing account is not "any account", and a
 * missing harness is not "whatever ran last time". Both would let the toggle
 * survive a switch that invalidated it.
 */
export function resolveCodevalancheComposerFastModeAvailability(
  binding: CodevalancheComposerFastModeBinding,
): CodevalancheComposerFastModeAvailability {
  if (!binding.harnessVerified) return UNAVAILABLE
  if (binding.nativeParameterWriter !== true) return UNAVAILABLE
  if (!isPresent(binding.providerId)) return UNAVAILABLE
  if (!isPresent(binding.accountRef)) return UNAVAILABLE
  if (!isPresent(binding.modelId)) return UNAVAILABLE
  if (!isPresent(binding.harnessId)) return UNAVAILABLE
  const capability = binding.nativeFastMode
  if (!capability) return UNAVAILABLE
  if (!isPresent(capability.parameterName) || !isPresent(capability.parameterValue)) return UNAVAILABLE
  return {
    available: true,
    bindingKey: buildCodevalancheComposerFastModeBindingKey({
      providerId: binding.providerId,
      accountRef: binding.accountRef,
      modelId: binding.modelId,
      harnessId: binding.harnessId,
    }),
    capability,
  }
}

export type CodevalancheComposerEffortContract = {
  readonly levels: readonly string[]
  readonly defaultLevel: string | null
}

/**
 * Recompute the effort contract for the current Fast state.
 *
 * The base contract is what the model publishes with Fast off. With Fast on,
 * the harness's replacement set REPLACES it — it is not intersected with, or
 * added to, the base set, because the harness is the authority on what it will
 * accept and Codevalanche merging the two would invent a level nobody declared.
 * A selected effort that the new contract does not list is dropped rather than
 * silently mapped to a neighbour.
 */
export function recomputeCodevalancheComposerEffortContract(input: {
  readonly baseLevels: readonly string[]
  readonly baseDefaultLevel: string | null | undefined
  readonly capability: CodevalancheNativeFastModeCapability | null | undefined
  readonly fastEnabled: boolean
}): CodevalancheComposerEffortContract {
  const baseDefault = input.baseDefaultLevel ?? null
  if (!input.fastEnabled || !input.capability) {
    return { levels: [...input.baseLevels], defaultLevel: baseDefault }
  }
  const replacement = input.capability.supportedEffortsWhenEnabled
  if (!replacement) {
    // The harness declared a fast parameter and no effort change. Saying so is
    // different from saying nothing: the scale stays exactly as published.
    return { levels: [...input.baseLevels], defaultLevel: baseDefault }
  }
  const levels = [...new Set(replacement.filter((level) => level.trim().length > 0))]
  const declaredDefault = input.capability.defaultEffortWhenEnabled ?? null
  const defaultLevel = declaredDefault && levels.includes(declaredDefault)
    ? declaredDefault
    : baseDefault && levels.includes(baseDefault)
      ? baseDefault
      : null
  return { levels, defaultLevel }
}

/**
 * Reconcile the currently selected effort with a recomputed contract.
 * Returns the level to select, or null when the contract offers nothing.
 */
export function coerceCodevalancheComposerEffortToContract(
  contract: CodevalancheComposerEffortContract,
  selected: string | null | undefined,
): string | null {
  if (selected && contract.levels.includes(selected)) return selected
  if (contract.defaultLevel && contract.levels.includes(contract.defaultLevel)) return contract.defaultLevel
  return contract.levels[0] ?? null
}

/**
 * The exact native parameter to transmit for the current Fast state.
 *
 * Returns null when Fast is off, unavailable, or the chosen speed is no longer
 * declared — an absent parameter, not a
 * falsy one. Sending `fast: false` to a harness that never declared the
 * parameter is still Codevalanche inventing a request field.
 */
export function buildCodevalancheComposerFastModeParameter(input: {
  readonly availability: CodevalancheComposerFastModeAvailability
  /** The chosen speed's native value; null is the harness's standard speed. */
  readonly value: string | null
}): CodevalancheComposerNativeParameter | null {
  const { availability, value } = input
  if (value === null || !availability.available) return null
  if (!listCodevalancheNativeSpeedTiers(availability.capability).some((tier) => tier.value === value)) return null
  return { name: availability.capability.parameterName, value }
}
