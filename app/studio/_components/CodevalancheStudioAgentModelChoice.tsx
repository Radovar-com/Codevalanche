"use client"

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { ProjectsStartPlanOptions } from "@/lib/projects/codevalancheProjectsView"
import { codevalancheStudioReasoningEffortLabel } from "./codevalancheStudioReasoningEffortLabel"

/** A select's own value for "nothing chosen": an empty one is not allowed. */
export const NO_CHOICE = "\u0000"

/** The model of a project's new agent and its effort, only from what can run now; nothing chosen is the Coordinator's model. */
export function CodevalancheStudioAgentModelChoice(input: { testId: string; models: ProjectsStartPlanOptions["models"]
  model: string | null; effort: string | null; /** The name of a chosen model that is not in the list any more. */ goneName?: string | null
  onChange(next: { model: string | null; effort: string | null }): void }) {
  const { t } = useCodevalancheStudioLocalization()
  const known = input.models.find(entry => entry.model === input.model || entry.name === input.model), efforts = known?.efforts ?? []
  return <>
    <Select value={known?.model ?? input.model ?? NO_CHOICE} onValueChange={value => input.onChange({ model: value === NO_CHOICE ? null : value, effort: null })}>
      <SelectTrigger size="sm" className="max-w-full" data-testid={`${input.testId}-model`} aria-label={t("studio.remaining.model")}><SelectValue /></SelectTrigger>
      <SelectContent><SelectItem value={NO_CHOICE}>{t("studio.coordinator.startPlan.coordinatorModel")}</SelectItem>
        {input.model && !known ? <SelectItem value={input.model}>{input.goneName ?? input.model}</SelectItem> : null}
        {input.models.map(entry => <SelectItem key={entry.model} value={entry.model}>{entry.name}</SelectItem>)}</SelectContent></Select>
    {efforts.length ? <Select value={input.effort ?? NO_CHOICE} onValueChange={value => input.onChange({ model: input.model, effort: value === NO_CHOICE ? null : value })}>
      <SelectTrigger size="sm" data-testid={`${input.testId}-effort`} aria-label={t("studio.remaining.reasoning")}><SelectValue /></SelectTrigger>
      <SelectContent><SelectItem value={NO_CHOICE}>{t("studio.coordinator.startPlan.usualEffort")}</SelectItem>
        {efforts.map(effort => <SelectItem key={effort} value={effort}>{codevalancheStudioReasoningEffortLabel(effort)}</SelectItem>)}</SelectContent></Select> : null}
  </>
}
