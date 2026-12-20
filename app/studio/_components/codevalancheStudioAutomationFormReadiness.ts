import type { CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocaleKeys.ts"
import type { CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog.ts"
import type { AutomationFormState } from "./codevalancheStudioAutomationFormState.ts"
import { coerceChatModelIntelligence } from "./codevalancheChatModelPolicy.ts"

/**
 * What the Automations form fills in by itself, and what it still needs.
 *
 * Types plus one runtime import, the composer's own effort rule, so the
 * mounted form test can load the real module beside the real component
 * instead of a copy of these rules.
 *
 * WHY THIS EXISTS (Q36, 2026-09-25). On 0.2.7811 a person filled every visible
 * field — name, instructions, schedule, model, harness, reasoning, retry — and
 * "Create automation" did nothing. The one missing piece was the permission
 * mode, whose chip sat beside Cancel and already read like a choice (it showed
 * the harness default). The button was disabled and nothing said why. The form
 * now names what is still missing next to the button that needs it.
 */

export type AutomationFormMissingField =
  | "name"
  | "instructions"
  | "model"
  | "harness"
  | "permission"

/** Each missing field is named by the label the form already shows for it. */
export const AUTOMATION_FORM_MISSING_FIELD_LABEL_KEYS = {
  name: "studio.remaining.name",
  instructions: "studio.remaining.instructions",
  model: "studio.remaining.model",
  // Q70 (lot D · D2): "Native harness" was jargon; the field is the AI app.
  harness: "studio.remaining.automation.aiApp",
  permission: "studio.remaining.automation.permissions",
} as const satisfies Record<AutomationFormMissingField, CodevalancheStudioLocaleKey>

/**
 * Lot E — E4 (D4-c): the permission modes in which an unattended automation
 * run stops at its first change and waits for someone to approve it — Codex's
 * "Ask for approval" (`:read-only`, and the older `on-request:read-only` id),
 * which asks for real since Q80, and Claude Code's "Manual". "Approve for me"
 * (asks only when Codex's reviewer flags an action) and "Accept edits" (asks
 * before commands) can pause a run too, but not always; the note is limited to
 * the modes that always ask.
 */
export function automationPermissionWaitsForApproval(
  harnessId: string | null | undefined,
  profileId: string | null | undefined,
  /**
   * Owner, 11 Oct 2026: with nothing picked (the internal
   * "codevalanche:harness-default"), the mode the harness reports it starts in.
   */
  harnessMode?: { readonly harnessId: string; readonly modeId: string; readonly approvalPolicy?: string; readonly approvalsReviewer?: string } | null,
): boolean {
  if (profileId === "codevalanche:harness-default") {
    if (!harnessMode || harnessMode.harnessId !== harnessId) return false
    if (harnessId === "codex") {
      return harnessMode.modeId === ":read-only" && harnessMode.approvalPolicy === "on-request" && harnessMode.approvalsReviewer === "user"
    }
    // Claude Code reports its "Manual" mode as `default`.
    return harnessId === "claude-code" && (harnessMode.modeId === "default" || harnessMode.modeId === "manual")
  }
  if (harnessId === "codex") return profileId === ":read-only" || profileId === "on-request:read-only"
  if (harnessId === "claude-code") return profileId === "manual"
  return false
}

type AutomationFormModelOption = Pick<
  CodevalancheChatModelOption,
  "id" | "modelChoice" | "reasoningEfforts" | "defaultReasoningEffort"
>

/**
 * The binding a model choice brings with it, the way the composer reads it.
 *
 * THE HARNESS. The composer runs a model through the harness its option is
 * bound to (`modelChoice.harnessId`); the form now starts from that same
 * binding when it is one this computer can run. With no stated binding, a
 * single runnable harness is the only possible answer and is filled in. Two or
 * more with no stated binding stay a choice the person makes.
 *
 * THE EFFORT. As in the composer: the level the person chose carries over
 * only if the new model declares it; otherwise Default ("").
 */
export function resolveAutomationFormModelSelection(input: {
  readonly modelId: string
  readonly option: AutomationFormModelOption | null
  /** The harnesses this option can actually run with on this computer. */
  readonly harnessIds: readonly string[]
  /** The level the form holds before the switch; "" is Default. */
  readonly reasoningEffort?: string
}): Pick<AutomationFormState, "modelId" | "connectionId" | "harnessId" | "reasoningEffort"> {
  const option = input.option
  const boundHarnessId = option?.modelChoice?.harnessId ?? ""
  const harnessId = boundHarnessId && input.harnessIds.includes(boundHarnessId)
    ? boundHarnessId
    : !boundHarnessId && input.harnessIds.length === 1
      ? input.harnessIds[0] ?? ""
      : ""
  return {
    modelId: input.modelId,
    connectionId: option?.modelChoice?.connectionId ?? "",
    harnessId,
    reasoningEffort: resolveAutomationFormReasoningEffort(option, input.reasoningEffort) ?? "",
  }
}

/** The effort control's value for Default; a Select item cannot carry "". */
export const AUTOMATION_FORM_HARNESS_DEFAULT_EFFORT = "harness-default"

/**
 * The level an automation shows, saves and sends (owner, 9-10 Oct 2026).
 *
 * The composer's rule, not a second one (`coerceChatModelIntelligence`): the
 * person's level while this model declares it, otherwise null -- Default, the
 * harness's own default, with no level sent. A model's declared default (Codex
 * "medium") is never applied as if chosen, and a model that declares no effort
 * never gets one.
 */
export function resolveAutomationFormReasoningEffort(
  option: AutomationFormModelOption | null | undefined,
  requested: string | null | undefined,
): string | null {
  return coerceChatModelIntelligence(option, requested)
}

/**
 * Every field that stops this form from saving, in the order they appear.
 *
 * `permission` is only listed once a harness is chosen: before that, the
 * harness is what is missing, and naming both would ask for a choice that
 * cannot be made yet.
 */
export function listAutomationFormMissingFields(input: {
  readonly form: Pick<AutomationFormState, "name" | "instructions" | "modelId" | "harnessId"> & {readonly editingId?: string | null}
  /** The stored model is one the model list currently offers. */
  readonly modelAvailable: boolean
  readonly harnessIds: readonly string[]
  /** The chosen harness asks for an explicit permission mode. */
  readonly permissionRequired: boolean
  /** The chosen mode is one the harness allows right now. */
  readonly permissionValid: boolean
}): AutomationFormMissingField[] {
  const missing: AutomationFormMissingField[] = []
  if (!input.form.name.trim()) missing.push("name")
  if (!input.form.instructions.trim()) missing.push("instructions")
  if (/^atm_mission_[0-9a-f]{32}$/.test(input.form.editingId ?? "")) return missing
  if (!input.form.modelId || !input.modelAvailable) {
    missing.push("model")
    return missing
  }
  if (!input.form.harnessId || !input.harnessIds.includes(input.form.harnessId)) {
    missing.push("harness")
  }
  if (!missing.includes("harness") && input.permissionRequired && !input.permissionValid) {
    missing.push("permission")
  }
  return missing
}

/**
 * The words a model option is shown with, from the composer's own label
 * function, plus its source — ALWAYS, as the composer's rows now print it
 * (owner, 11 Oct 2026: "Claude subscription", "API key · DeepSeek", "Local").
 */
export function describeAutomationFormModelOptions<T extends { readonly id: string; readonly label: string }>(input: {
  readonly models: readonly T[]
  readonly shortLabel: (label: string) => string
  readonly sourceLabel: (model: T) => string
}): { readonly model: T; readonly label: string; readonly detail: string | null }[] {
  return input.models.map((model) => ({
    model,
    label: input.shortLabel(model.label),
    detail: input.sourceLabel(model) || null,
  }))
}
