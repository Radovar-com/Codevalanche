import type { CodevalancheDesktopAutomationTrigger } from "../../../lib/desktop/codevalancheDesktopAutomationTypes.ts"
import type { CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocaleKeys.ts"

export type CodevalancheStudioAutomationIdea = {
  readonly id: string
  readonly nameKey: CodevalancheStudioLocaleKey
  readonly askKey: CodevalancheStudioLocaleKey
  readonly trigger: Extract<CodevalancheDesktopAutomationTrigger, { type: "schedule" }>
}

/** Ideas stand under a list that is still short. */
export const CODEVALANCHE_STUDIO_AUTOMATION_IDEAS_BELOW = 6

/** Ready to use: a press fills the form, and nothing is saved until the person saves it. */
export const CODEVALANCHE_STUDIO_AUTOMATION_IDEAS: readonly CodevalancheStudioAutomationIdea[] = [
  { id: "review", nameKey: "studio.automations.idea.review.name", askKey: "studio.automations.idea.review.ask", trigger: { type: "schedule", preset: "weekdays", time: "09:00" } },
  { id: "waiting", nameKey: "studio.automations.idea.waiting.name", askKey: "studio.automations.idea.waiting.ask", trigger: { type: "schedule", preset: "daily", time: "08:00" } },
  { id: "week", nameKey: "studio.automations.idea.week.name", askKey: "studio.automations.idea.week.ask", trigger: { type: "schedule", preset: "weekly", time: "17:00", weekday: 5 } },
  { id: "updates", nameKey: "studio.automations.idea.updates.name", askKey: "studio.automations.idea.updates.ask", trigger: { type: "schedule", preset: "weekly", time: "10:00", weekday: 1 } },
  { id: "docs", nameKey: "studio.automations.idea.docs.name", askKey: "studio.automations.idea.docs.ask", trigger: { type: "schedule", preset: "weekly", time: "15:00", weekday: 3 } },
]
