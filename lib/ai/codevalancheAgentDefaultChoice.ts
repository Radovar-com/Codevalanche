import {
  type CodevalancheAgentDefaultChoice,
  type CodevalancheModelChoice,
  type CodevalancheRunModelChoice,
  isCodevalancheAutoModelSentinel,
} from "./codevalancheProviderContracts.ts"
import { isCodevalancheHarnessDefaultModelId, CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID } from "./codevalancheHarnessDefaultModel.ts"
import { CodevalancheAgentDefaultChoiceError } from "./codevalancheAgentDefaultChoiceCodec.ts"
export { CodevalancheAgentDefaultChoiceError } from "./codevalancheAgentDefaultChoiceCodec.ts"
import {
  CodevalancheAgentDefaultChoiceSchema,
  CodevalancheModelChoiceSchema,
} from "../codevalanche/workspace/codevalancheModelChoiceSchema.ts"

/** A configuration observation supplied by its existing native owner. No default is invented here. */
type CodevalancheNativeDefaultAttestation = Omit<CodevalancheAgentDefaultChoice, "kind" | "modelId" | "selectedModelId" | "options">

/**
 * These are native process doors with verified model-omission support. API
 * gateways, local overrides and ZCode have no qualified native default here;
 * they continue to require their own explicit model. This is executor syntax,
 * never a model-routing preference or a catalog-first fallback.
 */
function hasNativeDefaultDoor(choice: CodevalancheAgentDefaultChoice): boolean {
  return (choice.driverId === "anthropic-cli" && choice.harnessId === "claude-code")
    || (choice.driverId === "codex" && choice.harnessId === "codex")
    || (choice.driverId === "gemini" && choice.harnessId === "gemini-cli")
    || (choice.driverId === "acp" && choice.harnessId === "acp")
    || (choice.driverId === "opencode" && choice.harnessId === "opencode")
    || (choice.driverId === "pi" && choice.harnessId === "pi")
    || (choice.driverId === "muse" && choice.harnessId === "muse")
}

export function buildCodevalancheAgentDefaultChoice(
  attestation: CodevalancheNativeDefaultAttestation,
  options?: Readonly<Record<string, unknown>>,
): CodevalancheAgentDefaultChoice {
  const parsed = CodevalancheAgentDefaultChoiceSchema.safeParse({ kind: "agent_default", ...attestation, ...(options !== undefined ? { options } : {}) })
  if (!parsed.success) throw new CodevalancheAgentDefaultChoiceError("invalid_model_choice")
  if (!hasNativeDefaultDoor(parsed.data)) throw new CodevalancheAgentDefaultChoiceError("native_default_route_unqualified")
  return parsed.data
}

type CodevalancheRunModelChoiceRead =
  | { readonly kind: "resolved"; readonly choice: CodevalancheRunModelChoice }
  | { readonly kind: "legacy_unresolved"; readonly legacyChoice: CodevalancheModelChoice; readonly reason: "native_default_attestation_required" }
  | { readonly kind: "invalid"; readonly reason: "invalid_model_choice" | "native_default_route_unqualified" }

/**
 * Read compatibility is intentionally broader than canonical writing. A saved
 * sentinel without its own configuration observation remains readable and
 * non-admitting; another account's latest observation cannot repair it.
 */
export function readCodevalancheRunModelChoice(
  value: unknown,
  attestation?: CodevalancheNativeDefaultAttestation,
): CodevalancheRunModelChoiceRead {
  const native = CodevalancheAgentDefaultChoiceSchema.safeParse(value)
  if (native.success) {
    return hasNativeDefaultDoor(native.data)
      ? { kind: "resolved", choice: native.data }
      : { kind: "invalid", reason: "native_default_route_unqualified" }
  }
  const exact = CodevalancheModelChoiceSchema.safeParse(value)
  if (!exact.success) return { kind: "invalid", reason: "invalid_model_choice" }
  const choice = exact.data
  if (!isCodevalancheHarnessDefaultModelId(choice.modelId)) {
    // Gemini's own --model auto is a genuine native alias. Codevalanche's
    // unqualified routing words never become exact model choices.
    if (isCodevalancheAutoModelSentinel(choice.modelId)
      && !(choice.modelId === "auto" && choice.driverId === "gemini" && choice.harnessId === "gemini-cli")) {
      return { kind: "invalid", reason: "invalid_model_choice" }
    }
    return { kind: "resolved", choice }
  }
  // A modelChoice.modelId is driver-local. A qualified spelling nested in it
  // is malformed and must not be normalized into a different exact identity.
  if (choice.modelId !== CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID) return { kind: "invalid", reason: "invalid_model_choice" }
  if (attestation && choice.harnessId
    && choice.connectionId === attestation.connectionId
    && choice.driverId === attestation.driverId
    && choice.harnessId === attestation.harnessId
    && (choice.harnessConnectionId === undefined || choice.harnessConnectionId === attestation.connectionId)) {
    try {
      return { kind: "resolved", choice: buildCodevalancheAgentDefaultChoice(attestation, choice.options) }
    } catch (error) {
      if (!(error instanceof CodevalancheAgentDefaultChoiceError)) throw error
    }
  }
  return { kind: "legacy_unresolved", legacyChoice: choice, reason: "native_default_attestation_required" }
}

/** New selection writes use this seam, never the legacy sentinel serializer. */
export function serializeCodevalancheRunModelChoice(
  value: unknown,
  attestation?: CodevalancheNativeDefaultAttestation,
): CodevalancheRunModelChoice {
  const read = readCodevalancheRunModelChoice(value, attestation)
  if (read.kind === "resolved") return read.choice
  throw new CodevalancheAgentDefaultChoiceError(read.reason)
}

