import type { CodevalancheChatModelOption } from "../../app/studio/_components/CodevalancheStudioModelPicker.tsx"
import { addCodevalancheConfiguredKeyModels } from "./codevalancheDesktopConfiguredKeyModels.ts"
import type { CodevalancheModelChoice } from "../ai/codevalancheProviderContracts.ts"
import type { CodevalancheConfiguredConnectionInventory } from "../ai/codevalancheConfiguredConnections.ts"
import type { CodevalancheProviderConnectionEntry } from "../ai/codevalancheProviderConnections.ts"
import {
  buildCodevalancheHarnessAvailability,
  type CodevalancheHarnessExecutabilityProjection,
} from "../ai/codevalancheHarnessExecutability.ts"
import {
  findCodevalancheLocalEngineContextWindow,
  type CodevalancheLocalEngineContextWindowProjection,
} from "./codevalancheDesktopLocalEngineContextWindowContract.ts"

import { ModelSource } from "../generated/contracts/model-picker-display.ts"
import { z } from "zod"

// Legacy hosts and configured options also use these presentation-only labels.
const displaySource = ModelSource.extend({
  kind: z.union([ModelSource.shape.kind, z.enum(["google-account", "vertex-ai", "connected"])]),
})

export type CodevalancheDesktopModelApiResponse = {
  source: "live" | "fallback" | "mixed"
  degraded: boolean
  fallbackReason: string | null
  /** Served from a stale memory entry or the on-disk snapshot; a recompute is in flight. */
  revalidating?: boolean
  /**
   * P5: an opaque ordinal for the world this answer describes — the host's
   * model authority plus its own retirement generation. Same token, same
   * machine; different token, a machine that changed. Carries no credential,
   * path or epoch by construction.
   */
  catalogGeneration?: string
  servedFrom?: "compute" | "memory" | "stale-memory" | "stale-snapshot"
  defaultModelId: string
  models: CodevalancheChatModelOption[]
  catalogModels?: CodevalancheChatModelOption[]
  /** Rows no list offers; a saved conversation still resolves them (11 Oct 2026). */
  storedOnlyModels?: CodevalancheChatModelOption[]
  selectedModelChoice?: CodevalancheModelChoice | null
  connections?: readonly CodevalancheProviderConnectionEntry[]
  configuredConnectionInventory?: CodevalancheConfiguredConnectionInventory
  configuredConnectionInventoryError?: "invalid_snapshot"
  /**
   * The host's verdict on which harnesses can actually run here. Published once
   * per response and projected onto each option below, so the renderer reads a
   * per-option answer it cannot get wrong and never has to look at a filesystem
   * it cannot see.
   */
  harnessExecutability?: CodevalancheHarnessExecutabilityProjection | null
  /**
   * Per-model "declared maximum" vs "what this machine actually loads"
   * (RC-5). Published once per response and projected onto each option
   * below, for the same reason the executability verdict is: the renderer
   * cannot read the installed-model registry and must not guess.
   */
  localEngineContextWindows?: CodevalancheLocalEngineContextWindowProjection | null
}

export type CodevalancheDesktopProviderStatusApiResponse = {
  providers: {
    providerId: string
    status: "ready" | "missing_secret" | "not_signed_in" | "mode_excluded" | "disabled" | "degraded"
    isLocal: boolean
    modelCount: number
  }[]
}

/**
 * Pure model-picker projection shared by the transport client and UI bridge.
 * Keeping this module transport-free prevents the mapper from depending back
 * on the client that consumes it.
 */
export function mapCodevalancheDesktopModelsToUiOptions(
  modelsResponse: CodevalancheDesktopModelApiResponse,
  statusResponse: CodevalancheDesktopProviderStatusApiResponse | null,
): CodevalancheDesktopModelApiResponse {
  const result = addCodevalancheConfiguredKeyModels(JSON.parse(JSON.stringify(modelsResponse)) as CodevalancheDesktopModelApiResponse)

  const mapModel = (model: CodevalancheChatModelOption) => {
    if (model.modelSource !== undefined) {
      const source = displaySource.safeParse(model.modelSource)
      if (source.success) model.modelSource = source.data
      else delete model.modelSource
    }
    let label = model.label
    const providerStatus = statusResponse?.providers.find((provider) => provider.providerId === model.provider)
    const badges: string[] = []

    if (model.isLocalOfflineCapable) {
      badges.push(model.isStaticPlaceholder ? "local-auto" : "local")
    }

    if (providerStatus?.status === "missing_secret") {
      badges.push("missing secret")
    } else if (providerStatus?.status === "not_signed_in") {
      badges.push("sign in")
    } else if (providerStatus?.status === "degraded") {
      badges.push("degraded")
    }

    if (badges.length > 0) {
      label = `${label} (${badges.join(", ")})`
    }

    return {
      ...model,
      label,
      // The per-option slice of the host's executability verdict, attached
      // beside the account `connections` projection and for the same reason.
      // A model with no driver binding has no harness to run it, and an
      // absent projection yields an empty list rather than a guess.
      harnessAvailability: model.harnessAvailability ?? buildCodevalancheHarnessAvailability(
        result.harnessExecutability ?? null,
        model.modelChoice?.driverId ?? "",
      ),
      // Absent for every option the host published no window for - a cloud
      // model, or a local id whose load plan could not be resolved. The
      // picker then shows no context line rather than a number nobody
      // promised.
      ...(findCodevalancheLocalEngineContextWindow(result.localEngineContextWindows ?? null, model.id)
        ? { contextWindow: findCodevalancheLocalEngineContextWindow(result.localEngineContextWindows ?? null, model.id)! }
        : {}),
    }
  }
  result.models = result.models.map(mapModel)
  if (result.catalogModels) result.catalogModels = result.catalogModels.map(mapModel)
  if (result.storedOnlyModels) result.storedOnlyModels = result.storedOnlyModels.map(mapModel)

  return result
}
