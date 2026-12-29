import type { LocalExecutionReceipt } from "./localEngineExecutionReceipt.ts"

const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null

/** Both the renderer and the request consumer must have verified this contract. */
export function readModelThinkingSupport(receipt: LocalExecutionReceipt | null | undefined): boolean | null {
  const cap = object(receipt?.observed.thinkingSwitch)
  return cap?.source === "native_template_renderer_v1" && cap.settingHandler === "model_setting_v1" && typeof cap.supported === "boolean" ? cap.supported : null
}
