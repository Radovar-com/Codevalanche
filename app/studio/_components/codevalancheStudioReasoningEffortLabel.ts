import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

/** A native reasoning-effort value (low, xhigh, max...) as the reader's words; an unknown value stays as given. */
const REASONING_EFFORT_KEYS: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  low: "studio.control.effort.low",
  medium: "studio.control.effort.medium",
  high: "studio.control.effort.high",
  xhigh: "studio.control.effort.extraHigh",
  "extra-high": "studio.control.effort.extraHigh",
  max: "studio.control.effort.max",
  ultra: "studio.control.effort.ultra",
  minimal: "studio.control.effort.minimal",
  light: "studio.control.effort.light",
  extra: "studio.control.effort.extra",
  ultracode: "studio.control.effort.ultracode",
  none: "studio.control.effort.none",
  persistent: "studio.control.effort.persistent",
}

export function codevalancheStudioReasoningEffortLabel(value: string): string {
  const key = REASONING_EFFORT_KEYS[value.toLowerCase().replaceAll("_", "-")]
  return key ? studioT(key) : value
}
