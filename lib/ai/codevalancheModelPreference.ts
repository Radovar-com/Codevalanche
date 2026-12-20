import { z } from "zod"
import { CodevalancheRunModelChoiceSchema } from "../codevalanche/workspace/codevalancheModelChoiceSchema.ts"
import { CodevalancheAgentDefaultChoiceError, serializeCodevalancheRunModelChoice } from "./codevalancheAgentDefaultChoice.ts"
import { isCodevalancheHarnessDefaultModelId } from "./codevalancheHarnessDefaultModel.ts"
import { isCodevalancheAgentDefaultRunChoice } from "./codevalancheProviderContracts.ts"

/** Descriptive saved intent. A parsed tuple grants no native authority. */
export const CodevalancheModelPreferenceSchema = z.object({
  modelChoice: CodevalancheRunModelChoiceSchema,
  reasoningEffort: z.string().trim().min(1).max(64).nullable(),
}).strict()
export type CodevalancheModelPreference = z.infer<typeof CodevalancheModelPreferenceSchema>

export class CodevalancheModelPreferenceWriteError extends Error {
  readonly code: "invalid_model_choice" | "native_default_attestation_required" | "native_default_route_unqualified" | "conflicting_model_preferences"
  constructor(code: CodevalancheModelPreferenceWriteError["code"]) {
    super(code)
    this.name = "CodevalancheModelPreferenceWriteError"
    this.code = code
  }
}

export function serializeCodevalancheModelPreference(value: unknown): CodevalancheModelPreference {
  const parsed = CodevalancheModelPreferenceSchema.safeParse(value)
  if (!parsed.success) throw new CodevalancheModelPreferenceWriteError("invalid_model_choice")
  try {
    return { ...parsed.data, modelChoice: serializeCodevalancheRunModelChoice(parsed.data.modelChoice) }
  } catch (error) {
    if (error instanceof CodevalancheAgentDefaultChoiceError) throw new CodevalancheModelPreferenceWriteError(error.code)
    throw error
  }
}

/**
 * ROLLBACK DUAL WRITE. 1.0.1 reads only the legacy `modelId` scalar and drops
 * `modelPreference` (non-strict schema), so a stored exact choice also writes
 * its qualified id there; a rollback then keeps the model. Only a choice with
 * no exact model (agent_default) writes null.
 */
export function readCodevalancheModelPreferenceLegacyModelId(preference: CodevalancheModelPreference | null | undefined): string | null {
  const choice = preference?.modelChoice
  if (!choice || isCodevalancheAgentDefaultRunChoice(choice) || typeof choice.modelId !== "string" || !choice.modelId.trim()) return null
  if (isCodevalancheHarnessDefaultModelId(choice.modelId)) return null
  return `${choice.driverId}:${choice.modelId}`
}

/** Compare original incoming bytes with current state under the owning lock. */
export function assertCodevalancheLegacyModelWrite(next: unknown, current: unknown): void {
  if (typeof next === "string" && isCodevalancheHarnessDefaultModelId(next) && next !== current) {
    throw new CodevalancheModelPreferenceWriteError("native_default_attestation_required")
  }
}

export function assertCodevalancheModelPreferenceWrite(next: unknown, _current?: unknown): void {
  if (next !== undefined && next !== null) serializeCodevalancheModelPreference(next)
}

function stablePreferenceJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, entry: unknown) => entry && typeof entry === "object" && !Array.isArray(entry)
    ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => left.localeCompare(right)))
    : entry)
}

/** Whole-document clients echo incumbent fields; only changed arms select anew. */
export function mergeCodevalancheStoredModelPreference(input: {
  currentModelId: string | null | undefined
  currentPreference?: CodevalancheModelPreference | null
  modelId?: string | null
  preference?: CodevalancheModelPreference | null
}): { modelId: string | null | undefined; preference: CodevalancheModelPreference | null | undefined } {
  const preference = input.preference == null ? input.preference : serializeCodevalancheModelPreference(input.preference)
  const currentPreference = input.currentPreference == null ? input.currentPreference : serializeCodevalancheModelPreference(input.currentPreference)
  // Echoing a scalar that predates the rollback mirror (null) is not a new legacy pick.
  const echoesUnmirroredScalar = input.modelId == null && input.currentModelId != null
    && input.currentModelId === readCodevalancheModelPreferenceLegacyModelId(currentPreference)
  const scalarChanged = input.modelId !== undefined && input.modelId !== input.currentModelId && !echoesUnmirroredScalar
  const canonicalChanged = preference !== undefined
    && stablePreferenceJson(preference) !== stablePreferenceJson(currentPreference)
  // A client that already mirrors the choice into the scalar is not a conflict.
  const mirrored = canonicalChanged && preference && input.modelId === readCodevalancheModelPreferenceLegacyModelId(preference)
  if (scalarChanged && canonicalChanged && input.modelId && input.preference && !mirrored) {
    throw new CodevalancheModelPreferenceWriteError("conflicting_model_preferences")
  }
  if (canonicalChanged && (mirrored || !(scalarChanged && input.modelId))) return { modelId: readCodevalancheModelPreferenceLegacyModelId(preference), preference }
  if (scalarChanged) return { modelId: input.modelId, preference: currentPreference === undefined ? undefined : null }
  const kept = preference !== undefined ? preference : currentPreference
  return { modelId: (echoesUnmirroredScalar ? null : input.modelId) ?? input.currentModelId ?? readCodevalancheModelPreferenceLegacyModelId(kept), preference: kept }
}
