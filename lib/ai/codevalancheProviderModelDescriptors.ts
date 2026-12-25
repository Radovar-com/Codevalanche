import { classifyCodevalancheModelSelection } from "./codevalancheProviderContracts.ts"
import type { CodevalancheProviderModelDescriptorSource } from "./codevalancheProviderModelDescriptorSource.ts"
export {
  CODEVALANCHE_PROVIDER_MODEL_DESCRIPTOR_SOURCES,
  type CodevalancheProviderModelDescriptorSource,
} from "./codevalancheProviderModelDescriptorSource.ts"
import type { CodevalancheNativeFastModeCapability } from "./codevalancheComposerFastModeCapability.ts"
import type { CodevalancheProviderDriverId } from "./providerIdentity.ts"
import { CODEVALANCHE_DESKTOP_CLAUDE_CLI_MODEL_CAPABILITIES } from "../desktop/codevalancheDesktopClaudeCliModels.ts"
import {
  CODEVALANCHE_DESKTOP_CODEX_MODEL_CAPABILITIES,
  CODEVALANCHE_DESKTOP_CODEX_MODEL_SNAPSHOT_SOURCE_VERSION,
} from "../desktop/codevalancheDesktopCodexModelContract.ts"
import {
  CODEVALANCHE_DESKTOP_ZAI_MODELS,
  CODEVALANCHE_DESKTOP_ZAI_PLAN_MODELS,
  buildDesktopProviderGroups,
  type DesktopProviderGroup,
} from "../desktop/codevalancheDesktopModelPickerBridge.ts"

/**
 * Canonical, presentation-neutral description of one selectable model.
 *
 * This module NAMES models; it never selects an executor, grants authority, or
 * gates execution. Identity always comes from `classifyCodevalancheModelSelection`
 * so aliases (for example the `claude:` model prefix) canonicalize exactly the
 * way every other consumer of the classifier already reads them.
 *
 * Field inventory is deliberately minimal - every field has a wired consumer:
 * - driverId / slug / qualifiedId: Codex live discovery (dedupe, custom-model
 *   classification) and the adapter tests.
 * - displayName: the Settings provider-family cards and the picker adapters.
 * - source: discovery fallback semantics ("static-snapshot" never claims live)
 *   and the placeholder mapping below.
 * - snapshotVersion: the discovery fallback, which must declare which pinned
 *   release its descriptors came from.
 */

/** Explicit positives only. Absence of a capability is a denial, not a grant. */
type CodevalancheProviderModelDescriptorCapabilities = {
  readonly textChat: boolean
  readonly externalAgent: boolean
}

type CodevalancheProviderModelDescriptor = {
  readonly driverId: CodevalancheProviderDriverId
  /** Model id without the provider prefix, byte-for-byte. */
  readonly slug: string
  /** Canonical `driver:slug` spelling produced by the shared classifier. */
  readonly qualifiedId: string
  readonly displayName: string
  readonly source: CodevalancheProviderModelDescriptorSource
  /** Native model-list declaration; absent on snapshots and custom ids. */
  readonly nativeReasoning?: {
    readonly supportedEfforts: readonly string[]
    readonly defaultEffort: string | null
  }
  /**
   * Native fast-mode declaration for this exact model binding.
   *
   * Absent on every descriptor today, because no harness in this build
   * publishes such a parameter. That absence IS the contract: it is what keeps
   * the composer's Fast toggle hidden, and it is why no provider family is
   * named anywhere in the resolution path. A harness that starts declaring one
   * populates this field from live discovery and the toggle appears; nothing
   * else has to change.
   */
  readonly nativeFastMode?: CodevalancheNativeFastModeCapability
  /**
   * The pinned release a "static-snapshot" descriptor was taken from, when the
   * source catalog records one (today: the Codex model snapshot). Never present
   * on any other source - a fallback descriptor must never imply live data.
   */
  readonly snapshotVersion?: string
  /**
   * Present only when a real producer published capabilities for the model's
   * provider — today the `runnable` connection-status arm. Absent means nobody
   * attested anything; it is never a default and never an implied grant.
   */
  readonly capabilities?: CodevalancheProviderModelDescriptorCapabilities
  /**
   * True when the projection site that knows `settings.defaultModelId` said
   * so. Catalog listers do not know the default and always project false.
   */
  readonly isDefault: boolean
  /** True exactly for source "custom". Computed here, never caller-supplied. */
  readonly isCustom: boolean
}

/**
 * Build one descriptor from a model id, consuming the shared classifier for
 * identity. Returns null when the id does not canonically name a driver and a
 * model (auto sentinels, unqualified ids, unknown prefixes, empty models):
 * those shapes stay in their existing owners and never become descriptors.
 */
export function buildCodevalancheProviderModelDescriptor(input: {
  readonly modelId: string
  readonly displayName?: string
  readonly source: CodevalancheProviderModelDescriptorSource
  readonly snapshotVersion?: string
  /** Only the projection site that knows settings.defaultModelId passes true. */
  readonly isDefault?: boolean
  /** Only what a real producer (the runnable connection arm) published. */
  readonly capabilities?: {
    readonly textChat?: boolean
    readonly externalAgent?: boolean
  } | null
  readonly nativeReasoning?: {
    readonly supportedEfforts: readonly string[]
    readonly defaultEffort: string | null
  } | null
  readonly nativeFastMode?: CodevalancheNativeFastModeCapability | null
}): CodevalancheProviderModelDescriptor | null {
  if (input.snapshotVersion !== undefined && input.source !== "static-snapshot") {
    throw new Error("codevalanche_model_descriptor_snapshot_version_requires_static_snapshot")
  }
  const selection = classifyCodevalancheModelSelection(input.modelId)
  if (selection.kind !== "qualified") return null
  const trimmedDisplayName = input.displayName?.trim()
  return {
    driverId: selection.driverId,
    slug: selection.modelId,
    qualifiedId: selection.qualifiedId,
    displayName: trimmedDisplayName ? input.displayName as string : selection.modelId,
    source: input.source,
    ...(input.nativeReasoning
      ? {
          nativeReasoning: {
            supportedEfforts: [...input.nativeReasoning.supportedEfforts],
            defaultEffort: input.nativeReasoning.defaultEffort,
          },
        }
      : {}),
    // Copied field-by-field rather than spread, so a producer cannot smuggle
    // an undeclared key onto a capability the composer trusts. A declaration
    // missing either half of the parameter is dropped whole: half a parameter
    // is not a capability, and the resolver would refuse it anyway.
    ...(input.nativeFastMode
      && input.nativeFastMode.parameterName.trim().length > 0
      && input.nativeFastMode.parameterValue.trim().length > 0
      ? {
          nativeFastMode: {
            parameterName: input.nativeFastMode.parameterName,
            parameterValue: input.nativeFastMode.parameterValue,
            ...(input.nativeFastMode.supportedEffortsWhenEnabled
              ? { supportedEffortsWhenEnabled: [...input.nativeFastMode.supportedEffortsWhenEnabled] }
              : {}),
            ...(input.nativeFastMode.defaultEffortWhenEnabled !== undefined
              ? { defaultEffortWhenEnabled: input.nativeFastMode.defaultEffortWhenEnabled }
              : {}),
            ...(input.nativeFastMode.description !== undefined
              ? { description: input.nativeFastMode.description }
              : {}),
            ...(input.nativeFastMode.tiers
              ? {
                  tiers: input.nativeFastMode.tiers.map((tier) => ({
                    value: tier.value,
                    name: tier.name,
                    ...(tier.description ? { description: tier.description } : {}),
                  })),
                }
              : {}),
          },
        }
      : {}),
    ...(input.snapshotVersion !== undefined ? { snapshotVersion: input.snapshotVersion } : {}),
    // Explicit positives only, mirroring the connection arm: an absent block
    // publishes nothing and an absent field inside a block grants nothing.
    ...(input.capabilities != null
      ? {
          capabilities: {
            textChat: input.capabilities.textChat === true,
            externalAgent: input.capabilities.externalAgent === true,
          },
        }
      : {}),
    isDefault: input.isDefault === true,
    isCustom: input.source === "custom",
  }
}

function requireDescriptor(
  descriptor: CodevalancheProviderModelDescriptor | null,
  sourceName: string,
  modelId: string,
): CodevalancheProviderModelDescriptor {
  if (!descriptor) {
    throw new Error(`codevalanche_model_descriptor_static_source_invalid:${sourceName}:${modelId}`)
  }
  return descriptor
}

/**
 * The pinned Codex model snapshot as descriptors.
 *
 * Always "static-snapshot" with the recorded source release, whether or not
 * `isCodevalancheDesktopCodexModelSnapshotStale()` currently reports drift: a
 * pinned catalog never becomes "live-discovery" by staying lucky. Staleness is
 * surfaced by the discovery outcome, not by relabeling these descriptors.
 */
export function listCodevalancheCodexSnapshotModelDescriptors(): readonly CodevalancheProviderModelDescriptor[] {
  return CODEVALANCHE_DESKTOP_CODEX_MODEL_CAPABILITIES.map((capability) => requireDescriptor(
    buildCodevalancheProviderModelDescriptor({
      modelId: capability.qualifiedModelId,
      displayName: capability.label,
      source: "static-snapshot",
      snapshotVersion: CODEVALANCHE_DESKTOP_CODEX_MODEL_SNAPSHOT_SOURCE_VERSION,
    }),
    "codex-snapshot",
    capability.qualifiedModelId,
  ))
}

/** The static Claude CLI catalog as descriptors (canonical driver: anthropic-cli). */
export function listCodevalancheClaudeCliStaticModelDescriptors(): readonly CodevalancheProviderModelDescriptor[] {
  return CODEVALANCHE_DESKTOP_CLAUDE_CLI_MODEL_CAPABILITIES.map((capability) => requireDescriptor(
    buildCodevalancheProviderModelDescriptor({
      modelId: capability.qualifiedModelId,
      displayName: capability.label,
      source: "static-snapshot",
    }),
    "claude-cli-static",
    capability.qualifiedModelId,
  ))
}

/** The static Z.ai API-key catalog as descriptors. */
export function listCodevalancheZaiApiStaticModelDescriptors(): readonly CodevalancheProviderModelDescriptor[] {
  return CODEVALANCHE_DESKTOP_ZAI_MODELS.map((model) => requireDescriptor(
    buildCodevalancheProviderModelDescriptor({
      modelId: model.id,
      displayName: model.label,
      source: "static-snapshot",
    }),
    "zai-api-static",
    model.id,
  ))
}

/** The static Z.ai Coding Plan catalog as descriptors. */
export function listCodevalancheZaiPlanStaticModelDescriptors(): readonly CodevalancheProviderModelDescriptor[] {
  return CODEVALANCHE_DESKTOP_ZAI_PLAN_MODELS.map((model) => requireDescriptor(
    buildCodevalancheProviderModelDescriptor({
      modelId: model.id,
      displayName: model.label,
      source: "static-snapshot",
    }),
    "zai-plan-static",
    model.id,
  ))
}

/**
 * Describe one picker/catalog option without changing which surface it belongs
 * to. Setup-only placeholders (local-auto) are "unavailable" - they name a
 * provider setup entry, not a runnable model - and the Auto sentinel yields no
 * descriptor at all, keeping Auto distinct from the picker catalog.
 */
export function describeCodevalancheDesktopPickerModelOption(option: {
  readonly id: string
  readonly label: string
  readonly isStaticPlaceholder?: boolean
  /** Static catalog by default; live discovery must say so explicitly. */
  readonly source?: CodevalancheProviderModelDescriptorSource
  readonly snapshotVersion?: string
  /** Only the projection site that knows settings.defaultModelId passes true. */
  readonly isDefault?: boolean
  /** Only what a real producer (the runnable connection arm) published. */
  readonly capabilities?: {
    readonly textChat?: boolean
    readonly externalAgent?: boolean
  } | null
  readonly nativeReasoning?: CodevalancheProviderModelDescriptor["nativeReasoning"] | null
  readonly nativeFastMode?: CodevalancheProviderModelDescriptor["nativeFastMode"] | null
}): CodevalancheProviderModelDescriptor | null {
  const descriptor = buildCodevalancheProviderModelDescriptor({
    modelId: option.id,
    displayName: option.label,
    source: option.isStaticPlaceholder === true
      ? "unavailable"
      : option.source ?? "static-snapshot",
    snapshotVersion: option.snapshotVersion,
    isDefault: option.isDefault,
    capabilities: option.capabilities,
    nativeReasoning: option.nativeReasoning,
    nativeFastMode: option.nativeFastMode,
  })
  if (!descriptor) return null
  if (descriptor.driverId === "codex" && descriptor.source === "static-snapshot") {
    return { ...descriptor, snapshotVersion: CODEVALANCHE_DESKTOP_CODEX_MODEL_SNAPSHOT_SOURCE_VERSION }
  }
  return descriptor
}

/**
 * Descriptors for every model in the existing picker-bridge provider groups.
 * A pure projection: it neither adds nor removes models from any group, so
 * Auto-vs-picker composition and the BYOK exclusion rules stay untouched.
 */
export function listCodevalancheDesktopPickerGroupModelDescriptors(
  groups: readonly DesktopProviderGroup[] = buildDesktopProviderGroups(),
): readonly CodevalancheProviderModelDescriptor[] {
  return groups.flatMap((group) => group.models.flatMap((option) => {
    const descriptor = describeCodevalancheDesktopPickerModelOption(option)
    return descriptor ? [descriptor] : []
  }))
}
