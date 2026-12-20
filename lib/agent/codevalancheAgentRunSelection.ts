import type { CodevalancheAgentDefaultChoice } from "../ai/codevalancheProviderContracts.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../ai/codevalancheProviderContracts.ts"
import { CodevalancheAgentDefaultChoiceError, decodeCodevalancheAgentDefaultChoice } from "../ai/codevalancheAgentDefaultChoiceCodec.ts"
export { isCodevalancheAgentDefaultRunChoice } from "../ai/codevalancheProviderContracts.ts"

import type { CodevalancheAgentExactRunModelChoice, CodevalancheAgentRunSelection } from "./codevalancheAgentStudioProjectionTypes.ts"
export type { CodevalancheAgentExactRunModelChoice, CodevalancheAgentRunSelection }

export type CodevalancheAgentExternalRunSelection =
  | { selectedModelId?: string; modelChoice?: CodevalancheAgentExactRunModelChoice }
  | { selectedModelId?: never; modelChoice: CodevalancheAgentDefaultChoice }

/** Validates transport intent only. A public configuration tuple is never authority. */
export function readCodevalancheAgentDefaultRunSelection(input: unknown): CodevalancheAgentDefaultChoice | null {
  const value = input && typeof input === "object" ? input as Record<string, unknown> : {}
  if (!isCodevalancheAgentDefaultRunChoice(value.modelChoice)) return null
  if ("selectedModelId" in value || "modelId" in value) throw new CodevalancheAgentDefaultChoiceError("invalid_model_choice")
  const parsed = decodeCodevalancheAgentDefaultChoice(value.modelChoice)
  if (!parsed) throw new CodevalancheAgentDefaultChoiceError("invalid_model_choice")
  return parsed
}

export function normalizeCodevalancheAgentExternalRunSelection(input: unknown): CodevalancheAgentRunSelection {
  const nativeDefault = readCodevalancheAgentDefaultRunSelection(input)
  if (nativeDefault) return { modelChoice: nativeDefault }
  const value = input as { selectedModelId?: unknown }
  // Exact provider input predates modelChoice and keeps its replay bytes;
  // the complete exact binding already travels in the trusted policy copy.
  return {
    selectedModelId: value.selectedModelId ? String(value.selectedModelId) : "",
  }
}
