import type { CodevalancheChatModelOption } from "../../app/studio/_components/CodevalancheStudioModelPicker.tsx"
import {
  toCodevalancheChatModelPolicyOption,
} from "../../app/studio/_components/codevalancheChatModelPolicy.ts"
import type { CodevalancheChatModelPolicyOption } from "../../app/studio/_components/codevalancheChatModelPolicy.ts"
// The ONE provider ordering ladder, shared with the Studio picker. This import
// is the de-duplication: the local copy that used to live at the bottom of
// this file had already drifted from the Studio one (it ranked `moonshot`, the
// Studio copy did not), so the two surfaces ordered the same provider
// differently. There is now no second list to drift from.
import { getCodevalancheStudioModelSourcePriority } from "../../app/studio/_components/codevalancheStudioModelPickerGroups.ts"
import { fetchCodevalancheDesktopModels } from "./codevalancheDesktopModelPickerClient.ts"
import type { CodevalancheDesktopFetchLike } from "./local-models/codevalancheDesktopLocalModelDiscoveryClient.ts"
export {
  mapCodevalancheDesktopModelsToUiOptions,
} from "./codevalancheDesktopModelPickerMapping.ts"
export type {
  CodevalancheDesktopModelApiResponse,
  CodevalancheDesktopProviderStatusApiResponse,
} from "./codevalancheDesktopModelPickerMapping.ts"

/**
 * Normalizes a desktop model option into a strictly typed policy option,
 * mapping unknown or desktop-specific tiers back to a safe known tier.
 */
export function adaptCodevalancheChatModelOptionToPolicy(
  model: CodevalancheChatModelOption | null | undefined
): CodevalancheChatModelPolicyOption | null {
  return toCodevalancheChatModelPolicyOption(model)
}

/**
 * A locally-hosted HARNESS run selection. Since the Phase 5 flip these ids
 * dispatch through the desktop-protocol route to the external-agent door,
 * where the grok-build hosted harness executes them against the provider's
 * own local endpoint — not to Codevalanche's own loop, which the name predates
 * (the rename lands with the loop-deletion step). The ids the user sees stay
 * exactly these prefixes: the harness is invisible infrastructure.
 */
export function isCodevalancheDesktopLocalCodeAgentModelId(modelId: string): boolean {
  return ["creator-local:", "lmstudio:", "openai-compatible-local:"].some((prefix) => modelId.startsWith(prefix))
}

export function isCodevalancheDesktopClaudeCliModelId(modelId: string): boolean {
  return modelId.trim().toLowerCase().startsWith("claude:")
}

export async function fetchCodevalancheDesktopRuntimeModelsForStudioPicker(
  fetchImpl: CodevalancheDesktopFetchLike,
): Promise<CodevalancheChatModelOption[]> {
  const desktopModels = await fetchCodevalancheDesktopModels(fetchImpl)
  const models = Array.isArray(desktopModels.response.models)
    ? desktopModels.response.models
    : []
  return models.filter((model) =>
    model.providerStatus === "ready"
    && model.isStaticPlaceholder !== true
  )
}

export function mergeCodevalancheStudioChatModelsWithDesktopRuntimeModels(
  baseModels: CodevalancheChatModelOption[],
  desktopRuntimeModels: CodevalancheChatModelOption[],
): CodevalancheChatModelOption[] {
  if (desktopRuntimeModels.length === 0) return baseModels
  const desktopRuntimeModelIds = new Set(desktopRuntimeModels.map((model) => model.id))
  const baseWithoutDesktopRuntimeModels = baseModels.filter((model) =>
    model.id === "auto"
    || (
      !isCodevalancheDesktopByokModelId(model.id)
      && !model.id.startsWith("codex:")
      && !model.id.startsWith("claude:")
      && !desktopRuntimeModelIds.has(model.id)
      && !isCodevalancheDesktopLocalCodeAgentModelId(model.id)
    )
  )
  const orderedDesktopRuntimeModels = [...desktopRuntimeModels].sort((a, b) =>
    getCodevalancheStudioModelSourcePriority(a) - getCodevalancheStudioModelSourcePriority(b)
  )
  const autoIndex = baseWithoutDesktopRuntimeModels.findIndex((model) => model.id === "auto")
  const insertionIndex = autoIndex >= 0 ? autoIndex + 1 : 0
  return [
    ...baseWithoutDesktopRuntimeModels.slice(0, insertionIndex),
    ...orderedDesktopRuntimeModels,
    ...baseWithoutDesktopRuntimeModels.slice(insertionIndex),
  ]
}

function isCodevalancheDesktopByokModelId(modelId: string): boolean {
  return ["openai:", "anthropic:", "gemini:", "zai:", "moonshot:", "meta:", "deepseek:", "grok:"].some((prefix) =>
    modelId.startsWith(prefix)
  )
}
