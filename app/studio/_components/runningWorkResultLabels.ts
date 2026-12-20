import type { translateCodevalancheStudio } from "../../../lib/localization/codevalancheStudioLocalization.ts"

// Reuse the Activity catalog, including its locale-specific plural forms.
// A denied request is a decision, not an extra failed worker.
export function workResultLabel(t: typeof translateCodevalancheStudio, counts: {
  done: number; failed: number; stopped: number; denied?: number; running?: number
}) {
  const parts: string[] = []
  if (counts.failed) parts.push(t("studio.activity.turn.failedCount", { count: counts.failed }))
  if (counts.denied) parts.push(t("studio.steps.status.denied") + " × " + counts.denied)
  if (counts.stopped) parts.push(t("studio.activity.subagents.stopped", { count: counts.stopped }))
  if (counts.running) parts.push(t("studio.activity.subagents.running", { count: counts.running }))
  if (counts.done) parts.push(t("studio.activity.subagents.done", { count: counts.done }))
  return parts.join(" · ")
}
