import type { CodevalancheTranslator } from "./codevalancheLocaleMessages.ts"
import type { CodevalancheStudioLocaleKey } from "./codevalancheStudioLocaleKeys.ts"
import { translateCodevalancheStudio } from "./codevalancheStudioLocalization.ts"
import type { CodevalancheNativeSpeedTier } from "../ai/codevalancheNativeSpeedTypes.ts"
import type { CodevalancheNativePermissionOption } from "../ai/codevalancheNativePermission.ts"

function controlT(
  key:
    | "studio.control.accountLabel"
    | "studio.control.apiTokenSource"
    | "studio.control.fastWithEffort"
    | "studio.control.speedMultiplier"
    | "studio.control.speedWithEffort"
    | "studio.control.nativePermissionLabel"
    | "studio.control.reasoningFastOff"
    | "studio.control.reasoningFastOn"
    | "studio.control.reasoningOnly"
    | "studio.control.showMore"
    | "studio.control.subscriptionSource",
  values: Readonly<Record<string, string | number>>,
  translator?: CodevalancheTranslator,
): string {
  return translator ? translator.t(key, values) : translateCodevalancheStudio(key, values)
}

export function formatCodevalancheStudioSubscriptionSource(
  provider: string,
  translator?: CodevalancheTranslator,
): string {
  return controlT("studio.control.subscriptionSource", { provider }, translator)
}

export function formatCodevalancheStudioApiTokenSource(
  provider: string,
  translator?: CodevalancheTranslator,
): string {
  return controlT("studio.control.apiTokenSource", { provider }, translator)
}

export function formatCodevalancheStudioAccountLabel(
  provider: string,
  translator?: CodevalancheTranslator,
): string {
  return controlT("studio.control.accountLabel", { provider }, translator)
}

export function formatCodevalancheStudioNativePermissionLabel(
  harness: string,
  permission: string,
  translator?: CodevalancheTranslator,
): string {
  return controlT("studio.control.nativePermissionLabel", { harness, permission }, translator)
}

export function formatCodevalancheStudioReasoningControlLabel(
  effort: string,
  fastModeEnabled: boolean | null,
  translator?: CodevalancheTranslator,
): string {
  return controlT(
    fastModeEnabled === null
      ? "studio.control.reasoningOnly"
      : fastModeEnabled
        ? "studio.control.reasoningFastOn"
        : "studio.control.reasoningFastOff",
    { effort },
    translator,
  )
}

const FAST_SPEEDS: ReadonlySet<string> = new Set(["fast", "priority"])

/** A speed's name: ours where the harness's own is a known one, else the harness's word. Null is Standard. */
export function formatCodevalancheStudioSpeedName(speed: CodevalancheNativeSpeedTier | null): string {
  if (!speed) return translateCodevalancheStudio("studio.control.speedStandard")
  // A declaration without a name is the single Fast value of an older list.
  const name = speed.name?.toLowerCase() ?? "fast"
  if (name === "fast") return translateCodevalancheStudio("studio.control.fast")
  if (name === "ultrafast") return translateCodevalancheStudio("studio.control.speedUltrafast")
  return speed.name ?? speed.value
}

/** Codex says it in the description ("2x speed, increased usage"); for Ultrafast only its documentation does. */
export function codevalancheStudioSpeedUsesMore(speed: CodevalancheNativeSpeedTier | null): boolean {
  return !!speed && (speed.value === "ultrafast" || /\bincreased usage\b/iu.test(speed.description ?? ""))
}

/** How fast, in the harness's own figure ("2x"); a description we do not know is shown as it is. */
export function formatCodevalancheStudioSpeedDetail(speed: CodevalancheNativeSpeedTier | null): string {
  const description = speed?.description?.trim() ?? ""
  const multiplier = /^(\d+(?:\.\d+)?)x speed\b/iu.exec(description)?.[1]
  if (multiplier) return controlT("studio.control.speedMultiplier", { multiplier })
  if (speed?.value === "ultrafast") return translateCodevalancheStudio("studio.control.speedFastest")
  return description
}

export function formatCodevalancheStudioSpeedEffortLabel(speed: CodevalancheNativeSpeedTier | null, effort: string): string {
  return !speed || FAST_SPEEDS.has(speed.value)
    ? controlT("studio.control.fastWithEffort", { effort })
    : controlT("studio.control.speedWithEffort", { speed: formatCodevalancheStudioSpeedName(speed), effort })
}

export function formatCodevalancheStudioShowMore(
  count: number,
  translator?: CodevalancheTranslator,
): string {
  return controlT("studio.control.showMore", { count }, translator)
}

const NATIVE_PERMISSION_COPY = {
  "claude-code:manual": ["studio.permission.claude.manual.label", "studio.permission.claude.manual.description"],
  "claude-code:acceptEdits": ["studio.permission.claude.acceptEdits.label", "studio.permission.claude.acceptEdits.description"],
  "claude-code:plan": ["studio.permission.claude.plan.label", "studio.permission.claude.plan.description"],
  "claude-code:auto": ["studio.permission.claude.auto.label", "studio.permission.claude.auto.description"],
  "claude-code:bypassPermissions": ["studio.permission.claude.bypass.label", "studio.permission.claude.fullAccess.description"],
  "claude-code:dontAsk": ["studio.permission.claude.dontAsk.label", "studio.permission.claude.dontAsk.description"],
  // Q80: the read-only "Ask for approval" asks before every change, not only
  // outside the project (codevalancheStudioPermissionModes.ts, CODEX_ASK).
  "codex::read-only": ["studio.permission.codex.askApproval.label", "studio.permission.generic.askApproval.description"],
  "codex::workspace": ["studio.permission.codex.workspaceWrite.label", "studio.permission.codex.workspaceWrite.description"],
  "codex::danger-full-access": ["studio.permission.fullAccess.label", "studio.permission.codex.fullAccess.description"],
  "codex:on-request:read-only": ["studio.permission.codex.askApproval.label", "studio.permission.generic.askApproval.description"],
  // #102: approvals `never` + workspace-write never asks; it is not "Approve for me".
  "codex:never:workspace-write": ["studio.permission.codex.workspaceNeverAsk.label", "studio.permission.codex.workspaceNeverAsk.description"],
  "codex:never:read-only": ["studio.permission.codex.readOnly.label", "studio.permission.codex.readOnly.description"],
  "codex:never:danger-full-access": ["studio.permission.fullAccess.label", "studio.permission.codex.fullAccess.description"],
  // Owner, 11 Oct 2026: Gemini CLI's `--approval-mode` choices, under its own names.
  "gemini-cli:default": ["studio.permission.gemini.default.label", "studio.permission.gemini.default.description"],
  "gemini-cli:auto_edit": ["studio.permission.gemini.autoEdit.label", "studio.permission.gemini.autoEdit.description"],
  "gemini-cli:yolo": ["studio.permission.gemini.yolo.label", "studio.permission.gemini.yolo.description"],
  "gemini-cli:plan": ["studio.permission.gemini.plan.label", "studio.permission.gemini.plan.description"],
} as const satisfies Readonly<Record<string, readonly [CodevalancheStudioLocaleKey, CodevalancheStudioLocaleKey]>>

export function localizeCodevalancheStudioNativePermissionOption(
  option: CodevalancheNativePermissionOption,
  translator?: CodevalancheTranslator,
): CodevalancheNativePermissionOption {
  const copy = (NATIVE_PERMISSION_COPY as Readonly<Record<
    string,
    readonly [CodevalancheStudioLocaleKey, CodevalancheStudioLocaleKey]
  >>)[`${option.permission.contractId}:${option.value}`]
  if (!copy) return option
  const translate = (key: CodevalancheStudioLocaleKey) => (
    translator ? translator.t(key) : translateCodevalancheStudio(key)
  )
  return {
    ...option,
    label: translate(copy[0]),
    description: translate(copy[1]),
  }
}
