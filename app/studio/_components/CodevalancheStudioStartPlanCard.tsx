"use client"

import { useState } from "react"
import { ListChecks } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { DecisionButton } from "@/components/ui/decision-surface"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { showToast } from "@/components/ui/toast"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import { CodevalancheProjectsClientError } from "@/lib/projects/codevalancheProjectsErrors"
import type { ProjectsStartPlan, ProjectsStartPlanOptions } from "@/lib/projects/codevalancheProjectsView"
import { CodevalancheStudioAgentModelChoice, NO_CHOICE } from "./CodevalancheStudioAgentModelChoice"
import { CodevalancheStudioDecisionCard } from "./CodevalancheStudioDecisionCard"
import { codevalancheStudioReasoningEffortLabel } from "./codevalancheStudioReasoningEffortLabel"
import { studioRunDecisionRef } from "./codevalancheStudioRequestAnchor"
import { requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel.ts"
import { startPlanBody, startPlanCanWaitFor, startPlanChoices, startPlanWaitsFor, type StartPlanChoice } from "./codevalancheStudioStartPlanModel.ts"

const FAILED: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  missions_plan_changed: "studio.coordinator.startPlan.changed", missions_plan_agent_gone: "studio.coordinator.startPlan.agentGone",
  missions_plan_cannot_start: "studio.coordinator.startPlan.cannotStart", dependency_cycle: "studio.coordinator.startPlan.circle",
}

/** Why one part cannot start, by the engine's word for it. */
const REFUSED: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  effort: "studio.coordinator.startPlan.effortGone", model: "studio.coordinator.startPlan.modelGone",
  too_long: "studio.coordinator.startPlan.tooLong", too_many_steps: "studio.coordinator.startPlan.tooManySteps",
}

/**
 * F02: the plan the owner asked to see. Who does each part, what must come out, what it waits for and how it is
 * checked; it starts as it is, after changes, or not at all. The changes stay here while the window is open.
 */
export function CodevalancheStudioStartPlanCard({ workspaceId, plan, onChanged }: { workspaceId: string; plan: ProjectsStartPlan; onChanged(): void }) {
  const { t } = useCodevalancheStudioLocalization()
  const [edited, setEdited] = useState(() => startPlanChoices(plan)), [options, setOptions] = useState<ProjectsStartPlanOptions | null>(null)
  const [dialog, setDialog] = useState<"closed" | "open">("closed"), [work, setWork] = useState<"idle" | "start" | "drop" | "dropped">("idle"), [error, setError] = useState<CodevalancheStudioLocaleKey | null>(null)
  const [refusedPart, setRefusedPart] = useState<string | null>(null)
  // Once Start was pressed, in any window, the plan is what was pressed.
  const choices = plan.state === "starting" && plan.chosen?.length ? startPlanChoices(plan) : edited
  const send = async (doing: "start" | "drop", body: object) => {
    if (work !== "idle") return
    setWork(doing); setError(null); setRefusedPart(null)
    let after: "idle" | "dropped" = "idle"
    try {
      const answer = await requestCodevalancheStudioProjectsAction(workspaceId, body)
      const refused = (answer.started as { refused?: { title?: string | null }[] } | undefined)?.refused ?? []
      if (refused.length) showToast({ kind: "error", message: t("studio.coordinator.startPlan.partly", { titles: refused.map(part => part.title).filter(Boolean).join(", ") }) })
      if (doing === "drop") after = "dropped"
      setDialog("closed"); onChanged()
    } catch (failure) {
      if (failure instanceof CodevalancheProjectsClientError && failure.code === "missions_plan_cannot_start") setRefusedPart(whyPart(failure.current))
      setError((failure instanceof CodevalancheProjectsClientError && FAILED[failure.code]) || (doing === "drop" ? "studio.coordinator.band.failed" : "studio.coordinator.startPlan.failed"))
      onChanged()
    } finally { setWork(after) }
  }
  const change = () => {
    setError(null); setDialog("open")
    // Read when asked for, not with every look at the project.
    if (!options) requestCodevalancheStudioProjectsAction(workspaceId, { action: "plan_options" }, { background: true })
      .then(answer => setOptions(answer.options as ProjectsStartPlanOptions), () => setError("studio.coordinator.startPlan.optionsFailed"))
  }
  const set = (index: number, next: Partial<StartPlanChoice>) => setEdited(now => now.map((choice, at) => at === index ? { ...choice, ...next } : choice))
  const titleOf = (index: number) => plan.parts[index]?.title ?? ""
  const modelOf = (model: string | null) => options?.models.find(entry => entry.model === model || entry.name === model)
  const modelName = (model: string, index: number) => modelOf(model)?.name ?? (model === plan.parts[index]?.model ? plan.parts[index]?.modelName : null) ?? model
  const whyPart = (current: unknown) => {
    const { part, why } = (current ?? {}) as { part?: unknown; why?: unknown }
    const choice = typeof part === "number" ? choices[part] : undefined, key = typeof why === "string" ? REFUSED[why] : undefined
    if (!choice || !key || !titleOf(part as number)) return null
    return t(key, { title: titleOf(part as number), model: choice.model ? modelName(choice.model, part as number) : "", effort: choice.effort ? codevalancheStudioReasoningEffortLabel(choice.effort) : "" })
  }
  const errorText = error ? error === "studio.coordinator.startPlan.cannotStart" && refusedPart ? `${refusedPart} ${t(error)}` : t(error) : null
  const who = (choice: StartPlanChoice, index: number) => choice.agent ? options?.agents.find(agent => agent.agentId === choice.agent)?.title ?? plan.chosen?.find(chosen => chosen.agent === choice.agent)?.agentTitle ?? ""
    : [choice.model ? modelName(choice.model, index) : t("studio.coordinator.startPlan.coordinatorModel"),
      ...choice.model && choice.effort ? [codevalancheStudioReasoningEffortLabel(choice.effort)] : []].join(" · ")
  const waits = (index: number) => [...startPlanWaitsFor(choices, index).map(titleOf),
    ...choices[index]!.agent ? [] : choices[index]!.after.flatMap(after => "agent" in after && after.title ? [after.title] : [])]
  const starting = plan.state === "starting", kept = choices.filter(choice => choice.included).length
  const start = () => void send("start", startPlanBody(plan, choices))
  // The next read of the project takes a dropped plan away; until then it is not offered again.
  if (work === "dropped") return null

  return <CodevalancheStudioDecisionCard data-testid="start-plan" data-run-decision-ref={studioRunDecisionRef("approval", plan.planId)} title={t("studio.coordinator.startPlan.title", { count: plan.parts.length })} icon={<ListChecks />}
    source={t("studio.coordinator.title")} waiting={starting ? t("studio.coordinator.startPlan.starting") : t("studio.core.waitingForYourApproval")}>
    <div className="cv-decision-surface" data-tone="warning">
      <div className="cv-decision-evidence text-platform-caption text-[var(--cv-fg-secondary)]"><ol className="grid gap-3">{plan.parts.map((part, index) => {
        const choice = choices[index]!, after = waits(index)
        return choice.included ? <li key={index} data-testid="start-plan-part" className="grid min-w-0 gap-0.5">
          <span className="text-platform-label font-medium text-[var(--cv-fg)] [overflow-wrap:anywhere]"><bdi>{part.title}</bdi></span>
          <span><bdi>{who(choice, index)}</bdi></span>
          {part.result ? <span className="[overflow-wrap:anywhere]">{t("studio.coordinator.startPlan.result", { text: part.result })}</span> : null}
          {part.check ? <span className="[overflow-wrap:anywhere]">{t("studio.coordinator.startPlan.check", { text: part.check })}</span> : null}
          <span>{after.length ? t("studio.coordinator.startPlan.after", { titles: after.join(", ") }) : t("studio.coordinator.startPlan.now")}</span>
        </li> : null
      })}</ol></div>
      {error && dialog === "closed" ? <p role="alert" className="text-platform-caption text-[var(--cv-danger-fg)] [overflow-wrap:anywhere]">{errorText}</p> : null}
      <div className="cv-decision-actions">
        <DecisionButton data-answer="yes" aria-busy={work === "start" || undefined} onClick={start}>{t(starting ? "studio.coordinator.startPlan.finishStart" : "studio.coordinator.startPlan.start")}</DecisionButton>
        {starting ? null : <DecisionButton variant="outline" data-answer="change" onClick={change}>{t("studio.coordinator.startPlan.change")}</DecisionButton>}
        {/* A start that got stuck can be dropped too: what is out goes on, the rest never starts. */}
        {starting && work === "start" ? null : <DecisionButton variant="outline" data-answer="no" aria-busy={work === "drop" || undefined}
          onClick={() => void send("drop", { action: "cancel_plan", planId: plan.planId })}>{t("studio.coordinator.startPlan.drop")}</DecisionButton>}
      </div>
    </div>
    <ConfirmDialog open={dialog === "open"} onOpenChange={next => setDialog(next ? "open" : "closed")} testId="start-plan-dialog" destructive={false} title={t("studio.coordinator.startPlan.changeTitle")}
      description={t("studio.coordinator.startPlan.changeDetail")} confirmLabel={t("studio.coordinator.startPlan.startCount", { count: kept })} isPending={work === "start"}
      error={errorText} onConfirm={() => { if (kept) start(); else setError("studio.coordinator.startPlan.keepOne") }}>
      <ol className="grid max-h-(--ui-start-plan-max-height) gap-4 overflow-y-auto pe-1">{plan.parts.map((part, index) => {
        const choice = choices[index]!
        // Work given to an agent that exists reaches it at once, so only a part that waits for nothing can be.
        const agents = choice.after.length ? [] : options?.agents ?? []
        const others = choice.agent ? [] : startPlanCanWaitFor(choices, index)
        return <li key={index} data-testid="start-plan-choice" className="grid min-w-0 gap-2">
          <label className="flex min-w-0 items-center gap-2 text-platform-label font-medium"><Checkbox checked={choice.included} onChange={() => set(index, { included: !choice.included })} />
            <bdi className="min-w-0 truncate" title={part.title ?? undefined}>{part.title}</bdi></label>
          {choice.included && options ? <div className="grid min-w-0 gap-2 ps-6">
            <div className="flex min-w-0 flex-wrap gap-2">
              {agents.length ? <Select value={choice.agent ?? NO_CHOICE} onValueChange={value => set(index, { agent: value === NO_CHOICE ? null : value })}>
                <SelectTrigger size="sm" className="max-w-full" data-testid="start-plan-who" aria-label={t("studio.coordinator.startPlan.who")}><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value={NO_CHOICE}>{t("studio.coordinator.startPlan.newAgent")}</SelectItem>
                  {agents.map(agent => <SelectItem key={agent.agentId} value={agent.agentId}><bdi>{agent.title}</bdi></SelectItem>)}</SelectContent></Select> : null}
              {choice.agent ? null : <CodevalancheStudioAgentModelChoice testId="start-plan" models={options.models} model={choice.model} effort={choice.effort}
                goneName={plan.parts[index]?.modelName} onChange={next => set(index, next)} />}
            </div>
            {others.length ? <fieldset className="grid min-w-0 gap-1 text-platform-caption text-[var(--cv-fg-secondary)]"><legend className="mb-1">{t("studio.coordinator.startPlan.waitsFor")}</legend>
              {others.map(other => <label key={other} className="flex min-w-0 items-center gap-2"><Checkbox data-testid="start-plan-after"
                checked={choice.after.some(after => "part" in after && after.part === other)}
                onChange={() => set(index, { after: choice.after.some(after => "part" in after && after.part === other)
                  ? choice.after.filter(after => !("part" in after && after.part === other)) : [...choice.after, { part: other }] })} />
                <bdi className="min-w-0 truncate">{titleOf(other)}</bdi></label>)}</fieldset> : null}
          </div> : null}
        </li>
      })}</ol>
      {!options && error === "studio.coordinator.startPlan.optionsFailed" ? <Button type="button" variant="ghost" size="sm" onClick={change}>{t("studio.core.tryAgain")}</Button> : null}
    </ConfirmDialog>
  </CodevalancheStudioDecisionCard>
}
