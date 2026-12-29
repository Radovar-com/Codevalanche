"use client"

import { codevalancheRouteFetchWithin } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useEffect, useId, useState } from "react"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { fetchCodevalancheDesktopModels } from "@/lib/desktop/codevalancheDesktopModelPickerClient"
import { SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import { getChatModelTriggerShortLabel, type CodevalancheChatModelOption } from "../CodevalancheStudioModelPicker"
import { listCodevalancheStudioSelectableModels } from "../codevalancheStudioModelPickerCatalog"
import { getCodevalancheStudioModelBrandDriverId, getCodevalancheStudioModelSourceLabel } from "../codevalancheStudioModelPickerGroups"
import { getChatModelAvailableIntelligence, getChatModelIntelligenceLabel, toCodevalancheChatModelPolicyOption } from "../codevalancheChatModelPolicy"
import { formatCodevalancheStudioModelIdAsName } from "../codevalancheStudioResolvedModelSelection.ts"
import { CodevalancheStudioModelSelect } from "../CodevalancheStudioModelSelect"
import { ProviderOptionLabel } from "../ProviderIcon"
import type { CodevalancheProjectsConfiguration, CodevalancheProjectsConfigurationPatch } from "../codevalancheStudioProjectsSettingsModel.ts"
import { PROJECT_SETTINGS_ROW } from "./ProjectSettingsGeneralTab"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends
// (reads 1 min, changes such as an upload or a save 5 min).
const requestRouteWithin = codevalancheRouteFetchWithin()

const SAME_AS_COORDINATOR = "__coordinator__"
const MODEL_DEFAULT_EFFORT = "__default__"

/**
 * The coordinator's agents (LISTA C3–C5): their model and effort, whether they
 * continue on their own after a plan limit resets, and whether their work waits
 * for the owner's "Merge" (the engine holds it, `merge/hold.rs`). The engine resolves
 * the model and refuses one it cannot run; the effort shows only for a model
 * that has one. With the coordinator off, the same rows read as text.
 */
export function ProjectSettingsAgentDefaults(input: {
  configuration: CodevalancheProjectsConfiguration
  editable: boolean
  pending: boolean
  changeConfiguration(patch: CodevalancheProjectsConfigurationPatch): Promise<boolean | undefined> | undefined
}) {
  const id = useId()
  const [models, setModels] = useState<readonly CodevalancheChatModelOption[]>([])
  const [failed, setFailed] = useState<"model" | "resume" | "merge" | "fetch" | "messages" | null>(null)
  useEffect(() => {
    if (!input.editable) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    // Round 4 (1.1.69.8): the list is empty or unreadable while the app is still loading its models
    // (after a start or a restart), and the row then offered no choice at all. It is asked again,
    // every 5 s for about a minute; meanwhile the chosen model shows as text.
    let tries = 0
    const load = () => void fetchCodevalancheDesktopModels(requestRouteWithin)
      .then(result => listCodevalancheStudioSelectableModels(result.response.models))
      .catch(() => [] as CodevalancheChatModelOption[])
      .then(listed => {
        if (cancelled) return
        if (listed.length) { setModels(listed); return }
        if (++tries < 12) timer = setTimeout(load, 5000)
      })
    load()
    return () => { cancelled = true; clearTimeout(timer) }
  }, [input.editable])
  const chosen = input.configuration.agentModel ?? null
  const chosenOption = chosen ? models.find(model => model.id === chosen.modelId) ?? null : null
  const policy = toCodevalancheChatModelPolicyOption(chosenOption)
  const offered = getChatModelAvailableIntelligence(policy)
  const efforts = (chosenOption?.reasoningEfforts ?? []).filter(effort => offered.includes(effort) || effort === chosen?.effort)
  const chosenName = chosen ? chosenOption ? getChatModelTriggerShortLabel(chosenOption.label) : formatCodevalancheStudioModelIdAsName(chosen.modelId) : t("studio.projectSettings.window.agentModelSame")
  const resume = input.configuration.resumeAfterLimit !== false
  const messages = input.configuration.projectMessages !== false

  async function change(kind: "model" | "resume" | "merge" | "fetch" | "messages", patch: CodevalancheProjectsConfigurationPatch) {
    if (input.pending) return
    setFailed(null)
    if (await input.changeConfiguration(patch) === false) setFailed(kind)
  }
  function pickModel(value: string) {
    if (value === SAME_AS_COORDINATOR) { void change("model", { agentModel: null }); return }
    // A new model starts on its own default effort; the old level may not exist there.
    void change("model", { agentModel: { model: value } })
  }
  function pickEffort(value: string) {
    if (!chosen) return
    void change("model", { agentModel: value === MODEL_DEFAULT_EFFORT ? { model: chosen.modelId } : { model: chosen.modelId, effort: value } })
  }

  return <>
    <div className={PROJECT_SETTINGS_ROW} data-testid="project-settings-agent-model">
      <div className="min-w-0 max-w-xl">
        <div id={`${id}-model`} className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.projectSettings.window.agentModel")}</div>
        <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.projectSettings.window.agentModelHint")}</div>
        {failed === "model" ? <p role="alert" className="mt-1 text-platform-caption text-[var(--cv-danger)]">{t("studio.projectSettings.window.agentSaveFailed")}</p> : null}
      </div>
      {input.editable && models.length > 0 ? <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
        <CodevalancheStudioModelSelect value={chosen?.modelId ?? SAME_AS_COORDINATOR} onValueChange={pickModel} align="end"
          aria-labelledby={`${id}-model`} testId="project-settings-agent-model-select" className="w-[calc(var(--cv-u)*224)] max-w-full"
          first={[
            { value: SAME_AS_COORDINATOR, label: t("studio.projectSettings.window.agentModelSame"), texts: [t("studio.projectSettings.window.agentModelSame")] },
            ...(chosen && !chosenOption ? [{ value: chosen.modelId, label: <bdi>{chosenName}</bdi>, texts: [chosenName, chosen.modelId] }] : []),
          ]}
          models={models.map(model => {
            const label = getChatModelTriggerShortLabel(model.label), source = getCodevalancheStudioModelSourceLabel(model) || null
            return { value: model.id, texts: [model.label, source, model.id],
              label: <ProviderOptionLabel provider={getCodevalancheStudioModelBrandDriverId(model)} label={label} detail={source} /> }
          })}>
          {chosenOption
            ? <ProviderOptionLabel provider={getCodevalancheStudioModelBrandDriverId(chosenOption)} label={chosenName} />
            : <bdi>{chosenName}</bdi>}
        </CodevalancheStudioModelSelect>
        {chosen && efforts.length > 0 ? <Select value={chosen.effort ?? MODEL_DEFAULT_EFFORT} onValueChange={pickEffort}>
          <SelectTrigger aria-label={t("studio.remaining.reasoning")} data-testid="project-settings-agent-effort-select" className="w-[calc(var(--cv-u)*144)]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={MODEL_DEFAULT_EFFORT}>{t("studio.core.effortDefault")}</SelectItem>
            {efforts.map(effort => <SelectItem key={effort} value={effort}>{getChatModelIntelligenceLabel(policy, effort)}</SelectItem>)}
          </SelectContent>
        </Select> : null}
      </div>
        : <span data-testid="project-settings-agent-model-text" className="text-platform-caption text-[var(--cv-fg-secondary)]"><bdi>{chosenName}</bdi>
          {chosen?.effort ? <> · {chosenOption ? getChatModelIntelligenceLabel(policy, chosen.effort) : chosen.effort}</> : null}</span>}
    </div>
    <div className={PROJECT_SETTINGS_ROW} data-testid="project-settings-resume-after-limit">
      <div className="min-w-0 max-w-xl">
        <label htmlFor={`${id}-resume`} className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.projectSettings.window.resumeAfterLimit")}</label>
        <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.projectSettings.window.resumeAfterLimitHint")}</div>
        {failed === "resume" ? <p role="alert" className="mt-1 text-platform-caption text-[var(--cv-danger)]">{t("studio.projectSettings.window.agentSaveFailed")}</p> : null}
      </div>
      {input.editable ? <Switch id={`${id}-resume`} data-testid="project-settings-resume-after-limit-switch" checked={resume}
        onCheckedChange={checked => void change("resume", { resumeAfterLimit: checked === true })} />
        : <span className="text-platform-caption text-[var(--cv-fg-secondary)]">{t(resume ? "studio.projects.configuration.on" : "studio.projects.configuration.off")}</span>}
    </div>
    <div className={PROJECT_SETTINGS_ROW} data-testid="project-settings-ask-before-merge">
      <div className="min-w-0 max-w-xl">
        <label htmlFor={`${id}-merge`} className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.projectSettings.window.askBeforeMerge")}</label>
        <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.projectSettings.window.askBeforeMergeHint")}</div>
        {failed === "merge" ? <p role="alert" className="mt-1 text-platform-caption text-[var(--cv-danger)]">{t("studio.projectSettings.window.agentSaveFailed")}</p> : null}
      </div>
      {input.editable ? <Switch id={`${id}-merge`} data-testid="project-settings-ask-before-merge-switch" checked={input.configuration.askBeforeMerge === true}
        onCheckedChange={checked => void change("merge", { askBeforeMerge: checked === true })} />
        : <span className="text-platform-caption text-[var(--cv-fg-secondary)]">{t(input.configuration.askBeforeMerge ? "studio.projects.configuration.on" : "studio.projects.configuration.off")}</span>}
    </div>
    <div className={PROJECT_SETTINGS_ROW} data-testid="project-settings-fetch-before-start">
      <div className="min-w-0 max-w-xl">
        <label htmlFor={`${id}-fetch`} className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.coordinator.remote.fetchBeforeStart")}</label>
        <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.coordinator.remote.fetchBeforeStartHint")}</div>
        {failed === "fetch" ? <p role="alert" className="mt-1 text-platform-caption text-[var(--cv-danger)]">{t("studio.projectSettings.window.agentSaveFailed")}</p> : null}
      </div>
      {input.editable ? <Switch id={`${id}-fetch`} data-testid="project-settings-fetch-before-start-switch" checked={input.configuration.fetchBeforeStart === true}
        onCheckedChange={checked => void change("fetch", { fetchBeforeStart: checked === true })} />
        : <span className="text-platform-caption text-[var(--cv-fg-secondary)]">{t(input.configuration.fetchBeforeStart ? "studio.projects.configuration.on" : "studio.projects.configuration.off")}</span>}
    </div>
    <div className={PROJECT_SETTINGS_ROW} data-testid="project-settings-project-messages">
      <div className="min-w-0 max-w-xl">
        <label htmlFor={`${id}-messages`} className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.coordinator.projectMessage.setting")}</label>
        <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.coordinator.projectMessage.settingHint")}</div>
        {failed === "messages" ? <p role="alert" className="mt-1 text-platform-caption text-[var(--cv-danger)]">{t("studio.projectSettings.window.agentSaveFailed")}</p> : null}
      </div>
      {input.editable ? <Switch id={`${id}-messages`} data-testid="project-settings-project-messages-switch" checked={messages}
        onCheckedChange={checked => void change("messages", { projectMessages: checked === true })} />
        : <span className="text-platform-caption text-[var(--cv-fg-secondary)]">{t(messages ? "studio.projects.configuration.on" : "studio.projects.configuration.off")}</span>}
    </div>
  </>
}
