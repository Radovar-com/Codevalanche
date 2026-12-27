"use client"

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { ProjectsStartPlanOptions } from "@/lib/projects/codevalancheProjectsView"
import { CodevalancheStudioModelSelect } from "./CodevalancheStudioModelSelect"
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
    <CodevalancheStudioModelSelect value={known?.model ?? input.model ?? NO_CHOICE} className="max-w-full" testId={`${input.testId}-model`}
      aria-label={t("studio.remaining.model")} onValueChange={value => input.onChange({ model: value === NO_CHOICE ? null : value, effort: null })}
      first={[{ value: NO_CHOICE, label: t("studio.coordinator.startPlan.coordinatorModel"), texts: [t("studio.coordinator.startPlan.coordinatorModel")] },
        ...(input.model && !known ? [{ value: input.model, label: input.goneName ?? input.model, texts: [input.goneName, input.model] }] : [])]}
      models={input.models.map(entry => ({ value: entry.model, label: entry.name, texts: [entry.name, entry.model] }))}>
      {known?.name ?? (input.model ? input.goneName ?? input.model : t("studio.coordinator.startPlan.coordinatorModel"))}
    </CodevalancheStudioModelSelect>
    {efforts.length ? <Select value={input.effort ?? NO_CHOICE} onValueChange={value => input.onChange({ model: input.model, effort: value === NO_CHOICE ? null : value })}>
      <SelectTrigger size="sm" data-testid={`${input.testId}-effort`} aria-label={t("studio.remaining.reasoning")}><SelectValue /></SelectTrigger>
      <SelectContent><SelectItem value={NO_CHOICE}>{t("studio.coordinator.startPlan.usualEffort")}</SelectItem>
        {efforts.map(effort => <SelectItem key={effort} value={effort}>{codevalancheStudioReasoningEffortLabel(effort)}</SelectItem>)}</SelectContent></Select> : null}
  </>
}
