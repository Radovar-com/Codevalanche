import { classifyCodevalancheModelSelection, type CodevalancheAgentDefaultChoice } from "../../lib/ai/codevalancheProviderContracts.ts"
import { buildCodevalancheAgentDefaultChoice } from "../../lib/ai/codevalancheAgentDefaultChoice.ts"
import { isCodevalancheHarnessDefaultModelId } from "../../lib/ai/codevalancheHarnessDefaultModel.ts"
import { CodevalancheAgentDefaultChoiceSchema } from "../../lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts"
import { normalizeCodevalancheNativePermission, requiresCodevalancheNativePermissionSelection } from "../../lib/ai/codevalancheNativePermission.ts"
import { assertClaudeCliModelId, ClaudeCliModelIdValidationError } from "../../lib/desktop/claudeCliInvocationIdentity.ts"
import {
  findCodevalancheHarness,
  isCodevalancheHarnessCloudDriverCompatible,
  type CodevalancheHarnessId,
} from "../../lib/ai/codevalancheHarnessRegistry.ts"
import { isRecord } from "../../lib/isRecord.ts"

/**
 * The router dispatch id a local-capable harness declares, DERIVED from the
 * registry rather than restated.
 *
 * `0de444e14` deleted three such constants and left the test that imports them
 * dangling, so the one lane-run guard against router/authority drift has been a
 * link error ever since. Deriving them means the constant and the registry row
 * cannot disagree: change the row and the constant follows, delete the row and
 * this throws at module load rather than silently naming an id nothing serves.
 *
 * `CODEVALANCHE_DESKTOP_CODEX_LOCAL_DISPATCH_PROVIDER_ID` exists again as of
 * 2026-09-02 (QUAL RC-2 / AUDIT F-03). It is NOT a relaxation of the cloud
 * Codex account binding: the `codex` and `openai` dispatch ids still resolve to
 * the subscription/BYOK executor, which still derives the native account from
 * CODEX_HOME and still refuses a mismatched connection with
 * `codex_cli_exact_account_required`. `codex-local` is a SEPARATE executor with
 * its own credential route, whose credential is a per-run loopback engine grant
 * and which therefore requires no account identity at all.
 */
function requireLocalDispatchProviderId(harnessId: CodevalancheHarnessId): string {
  const providerId = findCodevalancheHarness(harnessId)?.bindings.localDispatchProviderId
  if (!providerId) {
    throw new Error(
      `${harnessId} declares no localDispatchProviderId in CODEVALANCHE_HARNESS_REGISTRY`,
    )
  }
  return providerId
}

requireLocalDispatchProviderId("claude-code")

requireLocalDispatchProviderId("deepseek-harness")

export const CODEVALANCHE_DESKTOP_CODEX_LOCAL_DISPATCH_PROVIDER_ID =
  requireLocalDispatchProviderId("codex")

export type CodevalancheDesktopExternalAgentExecutionAuthority =
  | { readonly allowed: true; readonly providerId: string }
  | {
      readonly allowed: false
      readonly code:
        | "ambiguous_model"
        | "unsupported_provider"
        | "invalid_model_choice"
        | "claude_model_id_invalid"
        | "model_choice_mismatch"
        | "unknown_harness"
        | "harness_integration_blocked"
        | "harness_driver_mismatch"
        | "native_permission_required"
        | "native_permission_invalid"
        | "provider_disabled"
        | "provider_settings_unavailable"
        | "native_default_transport_unqualified"
        | "native_default_attestation_required"
      readonly message: string
      readonly providerId: string | null
    }

/** Server-owned closure over the actual native source. Never accepted from request JSON. */
export type CodevalancheDesktopNativeDefaultValidator = (
  choice: CodevalancheAgentDefaultChoice,
  requestInput: Readonly<Record<string, unknown>>,
) => boolean | Promise<boolean>

/**
 * Ratifies the exact binding and requires an explicit native profile where the
 * product has that contract. The native harness still validates profile
 * availability and semantics at run start; admission never invents a default.
 */
export async function resolveCodevalancheDesktopExternalAgentExecutionAuthority(input: {
  readonly requestInput: unknown
  readonly validateNativeDefault?: CodevalancheDesktopNativeDefaultValidator
  readonly [key: string]: unknown
}): Promise<CodevalancheDesktopExternalAgentExecutionAuthority> {
  if (!isRecord(input.requestInput)) return refusal("ambiguous_model", "The run has no exact model selection.", null)
  if (isRecord(input.requestInput.modelChoice) && input.requestInput.modelChoice.kind === "agent_default") {
    const parsed = CodevalancheAgentDefaultChoiceSchema.safeParse(input.requestInput.modelChoice)
    if (!parsed.success) return refusal("invalid_model_choice", "The native default selection has no complete configuration binding.", null)
    const choice = parsed.data
    if (Object.hasOwn(input.requestInput, "selectedModelId") || Object.hasOwn(input.requestInput, "modelId")) {
      return refusal("invalid_model_choice", "A native default cannot also name an exact model.", choice.driverId)
    }
    try { buildCodevalancheAgentDefaultChoice(choice, choice.options) } catch {
      return refusal("model_choice_mismatch", "This native default does not match its connection and harness.", choice.driverId)
    }
    if (!input.validateNativeDefault) return refusal("native_default_transport_unqualified",
      "This execution boundary does not yet carry a model-less native default. Select an explicit model.", choice.driverId)
    const harness = findCodevalancheHarness(choice.harnessId)
    if (!harness || harness.integration !== "integrated" || !isCodevalancheHarnessCloudDriverCompatible(harness.id, choice.driverId)) {
      return refusal("harness_driver_mismatch", "This harness has no qualified native default route.", choice.driverId)
    }
    const permission = input.requestInput.nativePermission
    if (requiresCodevalancheNativePermissionSelection(harness.id)) {
      if (permission === undefined || permission === null) return refusal("native_permission_required", "Select a native permission profile for this harness, then submit the run again.", choice.driverId)
      if (!normalizeCodevalancheNativePermission(permission, harness.id)) return refusal("native_permission_invalid", "The saved native permission profile does not match this harness. Select a current profile and submit again.", choice.driverId)
    }
    const unverified = () => refusal("native_default_attestation_required", "The exact native default configuration is no longer current.", choice.driverId)
    try {
      return await input.validateNativeDefault(choice, input.requestInput) === true
        ? { allowed: true, providerId: choice.driverId }
        : unverified()
    } catch {
      // A private failure must be indistinguishable from a negative validation.
      return unverified()
    }
  }
  const selectedModelId = typeof input.requestInput.selectedModelId === "string"
    ? input.requestInput.selectedModelId.trim()
    : ""
  const selection = classifyCodevalancheModelSelection(selectedModelId)
  if ((isCodevalancheHarnessDefaultModelId(selectedModelId)
    || (isRecord(input.requestInput.modelChoice) && isCodevalancheHarnessDefaultModelId(
      typeof input.requestInput.modelChoice.modelId === "string" ? input.requestInput.modelChoice.modelId : null,
    ))) && !(isRecord(input.requestInput.modelChoice) && selection.kind === "qualified"
      && (selection.driverId === "anthropic-cli" && input.requestInput.modelChoice.harnessId === "claude-code"
        || selection.driverId === "codex" && input.requestInput.modelChoice.harnessId === "codex"
        || selection.driverId === "gemini" && input.requestInput.modelChoice.harnessId === "gemini-cli"))) {
    return refusal("native_default_attestation_required", "The saved native default needs a current connection and configuration observation before it can run.", selection.kind === "qualified" ? selection.driverId : null)
  }
  const selectedDriverId = selection.kind === "qualified" ? selection.driverId : null
  const selectedDriverModelId = selection.kind === "qualified" ? selection.modelId : null
  if (!selectedDriverId || !selectedDriverModelId) {
    return refusal(
      selectedModelId ? "unsupported_provider" : "ambiguous_model",
      "Desktop execution requires an exact qualified model selection.",
      null,
    )
  }

  const raw = input.requestInput.modelChoice
  if (selectedDriverId === "anthropic-cli" || (isRecord(raw) && raw.harnessId === "claude-code")) {
    try {
      assertClaudeCliModelId(input.requestInput.selectedModelId as string)
    } catch (error) {
      if (!(error instanceof ClaudeCliModelIdValidationError)) throw error
      return refusal(error.code, error.message, selectedDriverId)
    }
  }
  if (
    !isRecord(raw)
    || typeof raw.connectionId !== "string" || raw.connectionId.trim().length === 0
    || typeof raw.driverId !== "string" || raw.driverId.trim().length === 0
    || typeof raw.modelId !== "string" || raw.modelId.trim().length === 0
    || typeof raw.harnessId !== "string" || raw.harnessId.trim().length === 0
  ) {
    return refusal(
      "invalid_model_choice",
      "The run has no complete account, model, and harness binding. Codevalanche refused to infer one.",
      selectedDriverId,
    )
  }
  if (raw.driverId !== selectedDriverId || raw.modelId !== selectedDriverModelId) {
    return refusal(
      "model_choice_mismatch",
      "The immutable model binding differs from the submitted model selection.",
      selectedDriverId,
    )
  }

  const harness = findCodevalancheHarness(raw.harnessId)
  if (!harness) {
    return refusal("unknown_harness", `Unknown harness ${raw.harnessId}; Codevalanche did not substitute one.`, selectedDriverId)
  }
  if (harness.integration !== "integrated") {
    return refusal(
      "harness_integration_blocked",
      `${harness.label} is not integrated in this build.`,
      selectedDriverId,
    )
  }

  const nativePermission = input.requestInput.nativePermission
  const admit = (providerId: string): CodevalancheDesktopExternalAgentExecutionAuthority => {
    if (requiresCodevalancheNativePermissionSelection(harness.id)) {
      if (nativePermission === undefined || nativePermission === null) {
        return refusal("native_permission_required", "Select a native permission profile for this harness, then submit the run again.", providerId)
      }
      if (!normalizeCodevalancheNativePermission(nativePermission, harness.id)) {
        return refusal("native_permission_invalid", "The saved native permission profile does not match this harness. Select a current profile and submit again.", providerId)
      }
    }
    return { allowed: true, providerId }
  }

  const localDriver = selectedDriverId === "creator-local"
    || selectedDriverId === "lmstudio"
    || selectedDriverId === "openai-compatible-local"
  if (localDriver) {
    const dispatchProviderId = harness.bindings.localDispatchProviderId
    // BOTH halves, not just the route. `localDispatchProviderId` says "this
    // harness has a local route at all"; `localDispatchDriverIds` says which
    // local drivers that route actually serves. Reading only the first admitted
    // `lmstudio`/`openai-compatible-local` into a route that serves ONLY
    // Codevalanche's own engine, so the run was authorised here and then refused
    // by the provider one step later — the exact shape the picker's
    // `listSelectableCodevalancheHarnessesForDriver` already refuses to offer.
    return dispatchProviderId && harness.bindings.localDispatchDriverIds.includes(selectedDriverId)
      ? admit(dispatchProviderId)
      : refusal(
          "harness_driver_mismatch",
          `${harness.label} does not declare a native adapter for ${selectedDriverId}.`,
          selectedDriverId,
        )
  }
  if (!isCodevalancheHarnessCloudDriverCompatible(harness.id, selectedDriverId)) {
    return refusal(
      "harness_driver_mismatch",
      `${harness.label} does not declare compatibility with ${selectedDriverId}.`,
      selectedDriverId,
    )
  }
  return admit(selectedDriverId)
}

/** The live dispatch gate reads Settings after the exact binding and profile pass. */
export async function resolveCodevalancheDesktopLiveExternalAgentExecutionAuthority(input: {
  readonly requestInput: unknown
  readonly validateNativeDefault?: CodevalancheDesktopNativeDefaultValidator
  readonly readProviderActivation: (providerId: string) => Promise<"auto" | "enabled" | "disabled" | null>
}): Promise<CodevalancheDesktopExternalAgentExecutionAuthority> {
  const binding = await resolveCodevalancheDesktopExternalAgentExecutionAuthority({ requestInput: input.requestInput, validateNativeDefault: input.validateNativeDefault })
  if (!binding.allowed) return binding

  const selectedModelId = isRecord(input.requestInput) && typeof input.requestInput.selectedModelId === "string"
    ? input.requestInput.selectedModelId.trim()
    : ""
  const selection = classifyCodevalancheModelSelection(selectedModelId)
  const native = isRecord(input.requestInput) ? CodevalancheAgentDefaultChoiceSchema.safeParse(input.requestInput.modelChoice) : null
  const driverId = native?.success ? native.data.driverId : selection.kind === "qualified" ? selection.driverId : null
  if (!driverId) {
    return refusal("provider_settings_unavailable", "Provider settings could not be verified for this run.", binding.providerId)
  }
  let activation: "auto" | "enabled" | "disabled" | null
  try {
    activation = await input.readProviderActivation(driverId)
  } catch {
    activation = null
  }
  if (activation !== "auto" && activation !== "enabled" && activation !== "disabled") {
    return refusal("provider_settings_unavailable", "Provider settings are unavailable. Restore Settings and try again.", binding.providerId)
  }
  if (activation === "disabled") {
    return refusal("provider_disabled", "This provider is disabled in Settings. Enable it before running this model.", binding.providerId)
  }
  return binding
}

function refusal(
  code: Extract<CodevalancheDesktopExternalAgentExecutionAuthority, { allowed: false }>["code"],
  message: string,
  providerId: string | null,
): CodevalancheDesktopExternalAgentExecutionAuthority {
  return { allowed: false, code, message, providerId }
}

