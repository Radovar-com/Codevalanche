import { limitTypedScalars } from "../../../lib/limitUnicodeScalars.ts"
import { AUTOMATION_NAME_SCALARS, AUTOMATION_DESCRIPTION_SCALARS, AUTOMATION_STOP_CONDITION_SCALARS } from "../../../lib/generated/contracts/wire-constants/wire-constants.ts"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { listCodevalancheScheduleWeekdays, nextRunAfter } from "@/lib/desktop/codevalancheDesktopAutomationSchedule.ts"
import { getCodevalancheTimePresentation } from "@/lib/localization/codevalancheLocalePresentationRef.ts"
import { useEffect, useId, useState, type Dispatch, type ReactNode, type SetStateAction } from "react"
import { AutomationPreview, type AutomationPlace } from "./CodevalancheStudioAutomationCard"
import { CodevalancheStudioModelSelect } from "./CodevalancheStudioModelSelect"
import { CodevalancheStudioNativePermissionPicker } from "./CodevalancheStudioNativePermissionPicker"
import { CodevalancheStudioAutomationError } from "./codevalancheStudioAutomationError"
import { fetchCodevalancheStudioNativePermissionCatalog } from "./codevalancheStudioNativePermissionModel"
import { useCodevalancheStudioHarnessPermissionMode } from "./useCodevalancheStudioHarnessPermissionMode"
import { CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID, createCodevalancheNativePermissionFromCatalog, requiresCodevalancheNativePermissionSelection, revalidateCodevalancheNativePermission, supportsCodevalancheNativePermissionHarnessDefault, type CodevalancheNativePermissionCatalog } from "@/lib/ai/codevalancheNativePermission.ts"
import { hasCodevalancheDesktopAutomationPermission } from "@/lib/desktop/automations/index.ts"

import { Spinner } from "@/app/_components/Spinner"
import {
  getChatModelTriggerShortLabel,
  type CodevalancheChatModelOption,
} from "@/app/studio/_components/CodevalancheStudioModelPicker"
import {
  listCodevalancheStudioModelHarnessChoices,
  listCodevalancheStudioSelectableModels,
} from "@/app/studio/_components/codevalancheStudioModelPickerCatalog"
import {
  getCodevalancheStudioModelBrandDriverId,
  getCodevalancheStudioModelSourceLabel,
} from "@/app/studio/_components/codevalancheStudioModelPickerGroups"
import {
  getChatModelAvailableIntelligence,
  getChatModelIntelligenceLabel,
  toCodevalancheChatModelPolicyOption,
} from "@/app/studio/_components/codevalancheChatModelPolicy"
import { ProviderOptionLabel } from "@/app/studio/_components/ProviderIcon"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import type {
  CodevalancheDesktopAutomationMisfirePolicy,
  CodevalancheDesktopAutomationRetryStrategy,
} from "@/lib/desktop/codevalancheDesktopAutomationTypes.ts"
import { codevalancheStudioAutomationCopy } from "./codevalancheStudioAutomationsData"
import {
  AUTOMATION_FORM_HARNESS_DEFAULT_EFFORT,
  AUTOMATION_FORM_MISSING_FIELD_LABEL_KEYS,
  // Lot E — E4 (D4-c).
  automationPermissionWaitsForApproval,
  describeAutomationFormModelOptions,
  listAutomationFormMissingFields,
  resolveAutomationFormModelSelection,
  resolveAutomationFormReasoningEffort,
} from "./codevalancheStudioAutomationFormReadiness"

export {
  buildAutomationCooldownFromForm,
  buildAutomationFormFromItem,
  buildAutomationRetryPolicyFromForm,
  buildAutomationTimingPatchFromForm,
  buildAutomationTriggerFromForm,
  EMPTY_AUTOMATION_FORM,
  type AutomationFormState,
} from "./codevalancheStudioAutomationFormState"
import { buildAutomationTriggerFromForm, type AutomationFormState } from "./codevalancheStudioAutomationFormState"
import { resolveCodevalancheSystemTimeZone } from "@/lib/localization/codevalancheTimeFormat"

export function CodevalancheStudioAutomationForm(input: {
  workspaceRoot: string
  form: AutomationFormState
  setForm: Dispatch<SetStateAction<AutomationFormState | null>>
  models: CodevalancheChatModelOption[]
  /** Until the list is "ready", an empty one does not mean that no AI is connected. */
  modelsRead?: "loading" | "failed" | "ready"
  onRetryModels?: () => void
  isSaving: boolean
  /** Why the last Save was refused, shown beside the button that was pressed. */
  error: string | null
  errorDetail?: string | null
  onSave: () => void
  /** Opens the setup guide's "Connect your AI" step; shown when no model can be offered. */
  onConnectAi?: () => void
  /** On its own page: the title is the page's, the place is chosen here, and the card it will be stands beside it. */
  page?: { runsIn: ReactNode; place: AutomationPlace }
}) {
  const { translator, t: studioT } = useCodevalancheStudioLocalization()
  const usesCoordinator = /^atm_mission_[0-9a-f]{32}$/.test(input.form.editingId ?? "")
  const weekdays = listCodevalancheScheduleWeekdays({ ...getCodevalancheTimePresentation(), locale: translator.locale })
  const statusId = `codevalanche-automation-form-status-${useId()}`
  const instructionsId = `codevalanche-automation-instructions-${useId()}`
  const update = (patch: Partial<AutomationFormState>) => input.setForm({ ...input.form, ...patch,
    ...(["modelId", "connectionId", "harnessId"].some(key => key in patch && patch[key as keyof AutomationFormState] !== input.form[key as keyof AutomationFormState]) ? { nativePermission: null } : {}),
  })
  const [permissionState, setPermissionState] = useState<{key:string; catalog:CodevalancheNativePermissionCatalog | null; status:"loading" | "ready" | "error"}>({key:"",catalog:null,status:"loading"})
  const [permissionRetry, setPermissionRetry] = useState(0)
  const permissionKey = JSON.stringify([input.workspaceRoot, input.form.modelId, input.form.connectionId, input.form.harnessId, permissionRetry])
  useEffect(() => {
    const controller = new AbortController()
    // Every harness with modes of its own is asked (Gemini CLI too, owner 11 Oct 2026).
    if (usesCoordinator || !input.form.modelId || !supportsCodevalancheNativePermissionHarnessDefault(input.form.harnessId)) {
      setPermissionState({key:permissionKey,catalog:null,status:"ready"})
      return () => controller.abort()
    }
    setPermissionState({key:permissionKey,catalog:null,status:"loading"})
    void fetchCodevalancheStudioNativePermissionCatalog({workspaceRoot:input.workspaceRoot, modelId:input.form.modelId,
      connectionId:input.form.connectionId, harnessId:input.form.harnessId, signal:controller.signal}).then(result => {
      if (!controller.signal.aborted) setPermissionState({key:permissionKey, catalog:result.status === "ready" ? result.catalog : null, status:result.status})
    })
    return () => controller.abort()
  }, [usesCoordinator, permissionKey, permissionRetry, input.workspaceRoot, input.form.modelId, input.form.connectionId, input.form.harnessId])
  const permissionCatalog = permissionState.key === permissionKey ? permissionState.catalog : null
  // Owner, 11 Oct 2026: a new automation starts on the harness's own mode, as a
  // conversation does — nothing of Codevalanche's is sent, and the picker names
  // the mode the harness reports. An automation being edited keeps what it had.
  const startsOnHarnessMode = input.form.editingId === null && input.form.nativePermission === null
  const { setForm } = input
  useEffect(() => {
    if (!startsOnHarnessMode || !permissionCatalog) return
    const harnessOwn = createCodevalancheNativePermissionFromCatalog({
      catalog: permissionCatalog,
      harnessId: permissionCatalog.harnessId,
      profileId: CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID,
    })
    if (!harnessOwn) return
    setForm((form) => form && form.editingId === null && form.nativePermission === null && form.harnessId === permissionCatalog.harnessId
      ? { ...form, nativePermission: harnessOwn }
      : form)
  }, [startsOnHarnessMode, permissionCatalog, setForm])
  // The mode the harness itself starts in, for the picker and the approval note.
  const harnessModeState = useCodevalancheStudioHarnessPermissionMode({
    harnessId: input.form.harnessId || null,
    scope: { workspaceRoot: input.workspaceRoot, modelId: input.form.modelId || null, connectionId: input.form.connectionId || null },
    reportedMode: null,
    enabled: !usesCoordinator && (input.form.nativePermission === null || input.form.nativePermission.value === CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID),
  })
  const permissionValid = hasCodevalancheDesktopAutomationPermission(input.form.harnessId,
    revalidateCodevalancheNativePermission({catalog:permissionCatalog,harnessId:input.form.harnessId,value:input.form.nativePermission}))
  const selectableModels = listCodevalancheStudioSelectableModels(input.models)
  // An automation saved on a stored-only row (Codex's retired "Default", owner
  // 11 Oct 2026) keeps it: listed for that automation only, never offered.
  const storedOnlyModel = selectableModels.some((model) => model.id === input.form.modelId)
    ? null
    : input.models.find((model) => model.storedOnly === true && model.id === input.form.modelId) ?? null
  const selectedModel = selectableModels.find((model) => model.id === input.form.modelId) ?? storedOnlyModel
  const selectedModelPolicy = toCodevalancheChatModelPolicyOption(selectedModel)
  // A saved level this model no longer declares reads, saves and runs as Default.
  const reasoningEffort = resolveAutomationFormReasoningEffort(selectedModel, input.form.reasoningEffort)
  // The composer's offer (Codex: the Codex app's levels); a saved level the model
  // still declares but no longer offers (an old Codex Max) stays listed as itself.
  const offeredReasoningEfforts = getChatModelAvailableIntelligence(selectedModelPolicy)
  const reasoningEfforts = (selectedModel?.reasoningEfforts ?? [])
    .filter((effort) => offeredReasoningEfforts.includes(effort) || effort === reasoningEffort)
  const harnesses = listCodevalancheStudioModelHarnessChoices(selectedModel)
  const storedModelIsUnavailable = Boolean(input.form.modelId && !selectedModel)
  // The composer's own words for models and efforts (Q19, Q34): the short
  // label its picker rows use, and its effort vocabulary ("Light", "Medium").
  const modelOptions = describeAutomationFormModelOptions({
    models: storedOnlyModel ? [...selectableModels, storedOnlyModel] : selectableModels,
    shortLabel: getChatModelTriggerShortLabel,
    sourceLabel: getCodevalancheStudioModelSourceLabel,
  })
  // The CLOSED field names the model only (owner, 12 Oct 2026); the source is
  // said in the open list. Unless given its own content, the field mirrors the
  // chosen option, source included.
  const chosenModelOption = modelOptions.find((option) => option.model.id === input.form.modelId) ?? null
  const permissionRequired = requiresCodevalancheNativePermissionSelection(input.form.harnessId)
  // Gemini CLI's modes are offered once its CLI answered with them; a pick is
  // never required, so Save does not wait on them.
  const permissionShown = permissionRequired || (supportsCodevalancheNativePermissionHarnessDefault(input.form.harnessId)
    && permissionState.key === permissionKey && permissionCatalog?.providerSupported === true
    && permissionCatalog.profiles.some((profile) => profile.allowed))
  const missing = listAutomationFormMissingFields({
    form: input.form,
    modelAvailable: Boolean(selectedModel),
    harnessIds: harnesses.map((harness) => harness.harnessId),
    permissionRequired,
    permissionValid,
  })
  const statusText = input.error
    ?? (missing.length > 0
      ? studioT("studio.remaining.automation.stillNeeded", {
        fields: missing.map((field) => studioT(AUTOMATION_FORM_MISSING_FIELD_LABEL_KEYS[field])).join(", "),
      })
      : null)

  const { page } = input
  const fields = (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1">
          <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.name")}</span>
          <Input value={input.form.name} onChange={(event) => update({ name: limitTypedScalars(event.target, AUTOMATION_NAME_SCALARS) })} placeholder={studioT("studio.remaining.dailyCodeReview")} />
        </label>
        <label className="space-y-1">
          <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.descriptionOptional")}</span>
          <Input value={input.form.description} onChange={(event) => update({ description: limitTypedScalars(event.target, AUTOMATION_DESCRIPTION_SCALARS) })} placeholder={studioT("studio.remaining.shownInTheList")} />
        </label>
      </div>
      <label htmlFor={instructionsId} className="block space-y-1">
        <span id={`${instructionsId}-label`} className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.instructions")}</span>
        <Textarea id={instructionsId} aria-labelledby={`${instructionsId}-label`} value={input.form.instructions} onChange={(event) => update({ instructions: event.target.value })} placeholder={studioT("studio.remaining.describeWhatTheAgentShouldDoEachTimeItRuns")} rows={4} />
      </label>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="space-y-1">
          <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.schedule")}</span>
          <Select value={input.form.preset} onValueChange={(value) => update({ preset: value as AutomationFormState["preset"] })}>
            <SelectTrigger aria-label={studioT("studio.remaining.schedule")}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="manual">{studioT("studio.remaining.manualRunOnDemand")}</SelectItem>
              <SelectItem value="hourly">{studioT("studio.remaining.hourly")}</SelectItem>
              <SelectItem value="daily">{studioT("studio.remaining.daily")}</SelectItem>
              <SelectItem value="weekdays">{studioT("studio.remaining.weekdays")}</SelectItem>
              <SelectItem value="weekly">{studioT("studio.remaining.weekly")}</SelectItem>
            </SelectContent>
          </Select>
        </label>
        {input.form.preset === "hourly" ? (
          <label className="space-y-1">
            <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.atMinute")}</span>
            <Input type="number" min={0} max={59} value={input.form.hourlyMinute} onChange={(event) => update({ hourlyMinute: event.target.value })} />
          </label>
        ) : null}
        {["daily", "weekdays", "weekly"].includes(input.form.preset) ? (
          <label className="space-y-1">
            <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.atTime")}</span>
            <Input type="time" value={input.form.time} onChange={(event) => update({ time: event.target.value })} />
          </label>
        ) : null}
        {input.form.preset === "weekly" ? (
          <label className="space-y-1">
            <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.on")}</span>
            <Select value={input.form.weekday} onValueChange={(value) => update({ weekday: value })}>
              <SelectTrigger aria-label={studioT("studio.remaining.weekday")}><SelectValue /></SelectTrigger>
              <SelectContent>{weekdays.map((day) => <SelectItem key={day.value} value={day.value}>{day.label}</SelectItem>)}</SelectContent>
            </Select>
          </label>
        ) : null}
        {page ? <p className="text-platform-caption text-ds-neutral-500 sm:col-span-3">{codevalancheStudioAutomationCopy.localBanner}</p> : null}
        {page ? <div className="space-y-1 sm:col-span-3">
          <span className="block text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.automation.runsIn")}</span>
          {page.runsIn}
        </div> : null}
        {!usesCoordinator ? (
          <div className="space-y-1 sm:col-span-3">
            <label className="flex items-center gap-2 text-platform-caption">
              <Checkbox checked={Boolean(input.form.watchFile)}
                onChange={event => update({ watchFile: event.target.checked ? "README.md" : "" })} />
              {studioT("studio.automation.changes.label")}
            </label>
            {input.form.watchFile ? (
              <>
                <p className="text-platform-caption text-ds-neutral-500">{studioT("studio.automation.changes.hint")}</p>
                <Select value={input.form.watchFile} onValueChange={watchFile => update({ watchFile })}>
                  <SelectTrigger aria-label={studioT("studio.remaining.filePath")}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {["README.md", "CHANGELOG.md", "package.json", "Cargo.toml"].map(file =>
                      <SelectItem key={file} value={file}>{file}</SelectItem>)}
                  </SelectContent>
                </Select>
              </>
            ) : null}
          </div>
        ) : null}
        {!usesCoordinator && input.form.preset !== "manual" ? (
          <label className="block space-y-1 sm:col-span-3">
            <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.automation.stopCondition")}</span>
            <Textarea value={input.form.stopCondition} rows={2} onChange={(event) => update({ stopCondition: limitTypedScalars(event.target, AUTOMATION_STOP_CONDITION_SCALARS) })} />
          </label>
        ) : null}
        {usesCoordinator ? (
          <p data-testid="codevalanche-automation-coordinator-binding" className="text-platform-caption text-ds-neutral-500 sm:col-span-3">{studioT("studio.remaining.automation.usesCoordinator")}</p>
        ) : <><label className={page && modelOptions.length === 0 ? "space-y-1 sm:col-span-3" : "space-y-1"}>
          <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.model")}</span>
          {/* With no AI connected the list below opened as an empty strip and
              the form could never be saved, with nothing saying why. */}
          {input.models.length === 0 && (input.modelsRead === "loading" || input.modelsRead === "failed") ? (
            <span data-testid="codevalanche-automation-form-models-read" role="status" className="flex min-h-[var(--cv-control-md)] items-center justify-between gap-3 rounded-cv-control border border-[var(--cv-border-subtle)] px-3 py-2 text-platform-caption text-[var(--cv-fg-secondary)]">
              <span className="min-w-0">{studioT(input.modelsRead === "loading" ? "studio.composer.modelPicker.loadingTitle" : "studio.composer.modelPicker.loadFailedBody")}</span>
              {input.modelsRead === "failed" && input.onRetryModels ? (
                <Button variant="link" size="sm" type="button" className="h-auto shrink-0 p-0 text-platform-caption font-medium" onClick={input.onRetryModels}>
                  {studioT("studio.core.retry")}
                </Button>
              ) : null}
            </span>
          ) : modelOptions.length === 0 && !storedModelIsUnavailable ? (
            <span data-testid="codevalanche-automation-form-no-model" className="flex min-h-[var(--cv-control-md)] items-center justify-between gap-3 rounded-cv-control border border-[var(--cv-border-subtle)] px-3 py-2 text-platform-caption text-[var(--cv-fg-secondary)]">
              <span className="min-w-0">{studioT("studio.automations.noModel")}</span>
              {input.onConnectAi ? (
                <Button variant="link" size="sm" type="button" className="h-auto shrink-0 p-0 text-platform-caption font-medium" onClick={input.onConnectAi}>
                  {studioT("studio.onboarding.connectAi")}
                </Button>
              ) : null}
            </span>
          ) : <CodevalancheStudioModelSelect
            value={input.form.modelId}
            aria-label={studioT("studio.remaining.model")}
            onValueChange={(value) => {
              const option = input.models.find((model) => model.id === value) ?? null
              // The harness and effort follow from the model, as in the
              // composer (Q33); the permission mode is still chosen here.
              update(resolveAutomationFormModelSelection({
                modelId: value,
                option,
                harnessIds: listCodevalancheStudioModelHarnessChoices(option).map((harness) => harness.harnessId),
                reasoningEffort: input.form.reasoningEffort,
              }))
            }}
            first={storedModelIsUnavailable ? [{
              value: input.form.modelId,
              label: `${input.form.modelId} ${studioT("studio.remaining.unavailable")}`,
              texts: [input.form.modelId],
            }] : undefined}
            models={modelOptions.map((option) => ({
              value: option.model.id,
              texts: [option.label, option.detail, option.model.id],
              label: (
                <ProviderOptionLabel
                  provider={getCodevalancheStudioModelBrandDriverId(option.model)}
                  label={option.label}
                  detail={option.detail}
                />
              ),
            }))}
          >
            {chosenModelOption
              ? <ProviderOptionLabel provider={getCodevalancheStudioModelBrandDriverId(chosenModelOption.model)} label={chosenModelOption.label} />
              : storedModelIsUnavailable
                ? `${input.form.modelId} ${studioT("studio.remaining.unavailable")}`
                : <span className="text-[var(--ui-text-placeholder)]">{studioT("studio.remaining.selectAModel")}</span>}
          </CodevalancheStudioModelSelect>}
        </label>
        {harnesses.length > 0 ? (
          <label className="space-y-1">
            {/* Q70 (lot D · D2): "Native harness" was jargon; it is the AI app. */}
            <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.automation.aiApp")}</span>
            <Select value={input.form.harnessId} onValueChange={(value) => update({ harnessId: value })}>
              <SelectTrigger aria-label={studioT("studio.remaining.automation.aiApp")}><SelectValue placeholder={studioT("studio.remaining.automation.chooseAiApp")} /></SelectTrigger>
              <SelectContent>
                {harnesses.map((harness) => (
                  <SelectItem key={harness.harnessId} value={harness.harnessId}>{harness.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        ) : null}
        {reasoningEfforts.length > 0 ? (
          <label className="space-y-1">
            <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.reasoning")}</span>
            <Select
              value={reasoningEffort ?? AUTOMATION_FORM_HARNESS_DEFAULT_EFFORT}
              onValueChange={(value) => update({ reasoningEffort: value === AUTOMATION_FORM_HARNESS_DEFAULT_EFFORT ? "" : value })}
            >
              <SelectTrigger aria-label={studioT("studio.remaining.reasoning")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {/* The harness's own default, nothing sent: the composer's "Default". */}
                <SelectItem value={AUTOMATION_FORM_HARNESS_DEFAULT_EFFORT}>{studioT("studio.core.effortDefault")}</SelectItem>
                {reasoningEfforts.map((effort) => (
                  <SelectItem key={effort} value={effort}>{getChatModelIntelligenceLabel(selectedModelPolicy, effort)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        ) : null}
        {permissionShown ? (
          // A field like the others, not a chip beside Cancel: on 0.2.7811 the
          // chip already read like a choice (it showed the harness default)
          // while nothing was chosen, and Create stayed disabled with no word
          // about why (Q36). The trigger now says a mode is still to be chosen.
          <div className="space-y-1">
            <span className="block text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.automation.permissions")}</span>
            {!input.isSaving ? <Card variant="inset" padding="none" className="flex min-h-[var(--cv-control-md)] items-center px-1">
              <CodevalancheStudioNativePermissionPicker harnessId={input.form.harnessId || null} catalog={permissionCatalog}
                policyReady={permissionState.key === permissionKey && permissionState.status === "ready" && permissionCatalog !== null}
                vocabulary={null} preferredProfileId={input.form.nativePermission?.value ?? null}
                value={input.form.nativePermission} discoveryStatus={!input.form.harnessId ? "idle" : permissionState.key === permissionKey ? permissionState.status : "loading"}
                unselectedLabel={studioT("studio.remaining.automation.choosePermissionMode")}
                harnessModeState={harnessModeState}
                onChange={nativePermission => update({nativePermission})} onRetry={() => setPermissionRetry(value => value + 1)} />
            </Card> : null}
            {/* Lot E — E4 (D4-c): a run on a mode that always asks waits for someone. */}
            {automationPermissionWaitsForApproval(input.form.harnessId, input.form.nativePermission?.value, harnessModeState.mode) ? (
              <p data-testid="codevalanche-automation-approval-note" className="text-platform-caption text-ds-neutral-500">
                {studioT("studio.remaining.automation.waitsForApproval")}
              </p>
            ) : null}
          </div>
        ) : null}
        </>}
      </div>
      {!input.form.watchFile ? <div className="grid gap-3 sm:grid-cols-3">
        <label className="space-y-1">
          <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.onFailure")}</span>
          <Select
            value={input.form.retryStrategy}
            onValueChange={(value) => update({ retryStrategy: value as CodevalancheDesktopAutomationRetryStrategy })}
          >
            <SelectTrigger aria-label={studioT("studio.remaining.retryPolicy")}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="none">{codevalancheStudioAutomationCopy.retryStrategy.none}</SelectItem>
              <SelectItem value="fixed">{codevalancheStudioAutomationCopy.retryStrategy.fixed}</SelectItem>
              <SelectItem value="exponential">{codevalancheStudioAutomationCopy.retryStrategy.exponential}</SelectItem>
            </SelectContent>
          </Select>
        </label>
        {input.form.retryStrategy !== "none" ? (
          <>
            <label className="space-y-1">
              <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.attemptsFirstRunIncluded")}</span>
              <Input type="number" min={2} max={10} value={input.form.retryMaxAttempts} onChange={(event) => update({ retryMaxAttempts: event.target.value })} />
            </label>
            <label className="space-y-1">
              <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.firstDelayMin")}</span>
              <Input type="number" min={1} max={60} value={input.form.retryBaseDelayMinutes} onChange={(event) => update({ retryBaseDelayMinutes: event.target.value })} />
            </label>
            {input.form.retryStrategy === "exponential" ? (
              <label className="space-y-1">
                <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.longestDelayMin")}</span>
                <Input type="number" min={1} max={360} value={input.form.retryMaxDelayMinutes} onChange={(event) => update({ retryMaxDelayMinutes: event.target.value })} />
              </label>
            ) : null}
            <label className="flex items-center gap-2 self-end pb-2">
              <Checkbox
                checked={input.form.retryCanceled}
                aria-label={studioT("studio.remaining.alsoRetryRunsICancel")}
                onChange={(event) => update({ retryCanceled: event.target.checked })}
              />
              <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.alsoRetryRunsICancel")}</span>
            </label>
          </>
        ) : null}
      </div> : null}
      <div className="grid gap-3 sm:grid-cols-3">
        {input.form.preset !== "manual" ? (
          <label className="space-y-1">
            <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.ifCodevalancheWasClosed")}</span>
            <Select
              value={input.form.misfirePolicy}
              onValueChange={(value) => update({ misfirePolicy: value as CodevalancheDesktopAutomationMisfirePolicy })}
            >
              <SelectTrigger aria-label={studioT("studio.remaining.missedRuns")}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="skip">{studioT("studio.remaining.skipTheMissedRun")}</SelectItem>
                <SelectItem value="run_once">{studioT("studio.remaining.catchUpOnce")}</SelectItem>
              </SelectContent>
            </Select>
          </label>
        ) : null}
        <label className="flex items-center gap-2 self-end pb-2">
          <Checkbox
            checked={input.form.cooldownEnabled}
            aria-label={studioT("studio.remaining.pauseAfterRepeatedFailures")}
            onChange={(event) => update({ cooldownEnabled: event.target.checked })}
          />
          <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.pauseAfterRepeatedFailures")}</span>
        </label>
        {input.form.cooldownEnabled ? (
          <>
            <label className="space-y-1">
              <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.afterFailuresInARow")}</span>
              <Input type="number" min={1} max={10} value={input.form.cooldownAfterFailures} onChange={(event) => update({ cooldownAfterFailures: event.target.value })} />
            </label>
            <label className="space-y-1">
              <span className="text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.pauseForMin")}</span>
              <Input type="number" min={1} max={1440} value={input.form.cooldownMinutes} onChange={(event) => update({ cooldownMinutes: event.target.value })} />
            </label>
          </>
        ) : null}
      </div>
      <p className="text-platform-caption text-ds-neutral-500">
        {usesCoordinator ? null : studioT("studio.remaining.automation.runsUseTheChoicesHere")}
        {input.form.retryStrategy !== "none"
          ? studioT("studio.remaining.aRunWaitingForYourReviewIsNeverRetriedAutomatically")
          : ""}
      </p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {/* What still stops Save, or why the last Save was refused - beside
            the button, not at the top of a dialog scrolled out of view. */}
        <div
          id={statusId}
          data-testid="codevalanche-automation-form-status"
          role={input.error ? "alert" : "status"}
          className={`min-h-5 min-w-0 flex-1 text-platform-caption ${input.error ? "text-ds-red" : "text-ds-neutral-500"}`}
        >
          {input.error ? <CodevalancheStudioAutomationError message={input.error} detail={input.errorDetail} /> : statusText}
        </div>
        {input.isSaving ? <span role="status">{studioT("studio.sidebar.saving")}</span> : <>
        <Button type="button" variant="secondary" onClick={() => input.setForm(null)}>{studioT("studio.core.cancel")}</Button>
        {usesCoordinator || permissionValid ? <Button
          type="button"
          aria-describedby={statusText ? statusId : undefined}
          aria-busy={input.isSaving || undefined}
          aria-label={input.isSaving ? studioT("studio.sidebar.saving") : undefined}
          className="relative"
          onClick={input.onSave}
        >
          <span>{input.form.editingId ? studioT("studio.remaining.saveChanges") : studioT("studio.remaining.createAutomation")}</span>
          {input.isSaving ? <span aria-hidden className="pointer-events-none absolute start-0.5 top-1/2 -translate-y-1/2"><Spinner size="sm" className="size-[var(--cv-icon)]" aria-hidden /></span> : null}
        </Button> : null}</>}
      </div>
    </>
  )
  if (page) {
    const trigger = buildAutomationTriggerFromForm(input.form)
    return <div className="cv-auto-form">
      <div className="min-w-0 space-y-3">{fields}</div>
      <AutomationPreview trigger={trigger} place={page.place} name={input.form.name.trim() || studioT("studio.remaining.newAutomation")}
        nextRunAt={nextRunAfter(trigger, Date.now(), resolveCodevalancheSystemTimeZone())} />
    </div>
  }
  return (
    <Card variant="inset" className="space-y-3">
      <p className="text-platform-label font-semibold text-ds-neutral-900">
        {input.form.editingId ? studioT("studio.remaining.editAutomation") : studioT("studio.remaining.newAutomation")}
      </p>
      {fields}
    </Card>
  )
}
