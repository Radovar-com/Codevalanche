import { codevalancheLocalAiModelSettingsKey, type CodevalancheLocalAiModelBinding } from "./codevalancheDesktopLocalAiModelRuntimeSettings.ts"
import type { LocalExecutionReceipt } from "./localEngineExecutionReceipt.ts"

export const LOCAL_MODEL_THINKING_FIELD = "modelThinkingModes"
const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null

export function readModelThinking(document: Record<string, unknown> | null, binding: CodevalancheLocalAiModelBinding): boolean | null {
  const raw = document?.[LOCAL_MODEL_THINKING_FIELD]
  if (raw === undefined) return null
  const modes = object(raw)
  if (!modes) throw new Error("Saved thinking controls are unsupported; stored values were preserved.")
  const value = modes[codevalancheLocalAiModelSettingsKey(binding)]
  if (value === undefined || value === null) return null
  if (typeof value !== "boolean") throw new Error("Saved thinking mode is invalid; stored values were preserved.")
  return value
}

/** Both the renderer and the request consumer must have verified this contract. */
export function readModelThinkingSupport(receipt: LocalExecutionReceipt | null | undefined): boolean | null {
  const cap = object(receipt?.observed.thinkingSwitch)
  return cap?.source === "native_template_renderer_v1" && cap.settingHandler === "model_setting_v1" && typeof cap.supported === "boolean" ? cap.supported : null
}

export function withModelThinking(document: Record<string, unknown>, modes: Record<string, unknown>): Record<string, unknown> {
  const { [LOCAL_MODEL_THINKING_FIELD]: _previous, ...rest } = document
  return Object.keys(modes).length ? { ...rest, [LOCAL_MODEL_THINKING_FIELD]: modes } : rest
}
