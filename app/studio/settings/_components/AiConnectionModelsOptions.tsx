"use client"

import { useEffect, useId, useMemo, useRef, useState } from "react"
import { X } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import type { CodevalancheConfiguredConnection } from "@/lib/ai/codevalancheConfiguredConnections"
import { CODEVALANCHE_CUSTOM_MODEL_ID_MAX_LENGTH, type CodevalancheConnectionModelSettings, type CodevalancheConnectionModelSettingsChange } from "@/lib/desktop/settings/index.ts"
import { getChatModelIntelligenceLabel } from "../../_components/codevalancheChatModelPolicy"
import { SETTINGS_GROUP_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"
import { AI_CONNECTION_CONTROL_CLASS, AI_CONNECTION_COPY_CLASS } from "./aiConnectionsPresentation"
import { buildAiConnectionModelsOptions, type AiConnectionModelDescriptor } from "./aiConnectionModelsOptionsModel"
import { InlineError } from "@/components/ui/screen-states"

export type AiConnectionModelsOptionsProps = {
  entry: CodevalancheConfiguredConnection
  models: readonly AiConnectionModelDescriptor[]
  preference?: CodevalancheConnectionModelSettings
  legacyHiddenModelIds?: readonly string[]
  writable: boolean
  /**
   * Bug 13 addendum (Maintainer, 5 Dec 2026): the connection is not established
   * (signed out, no key). The switches stay visible with their saved state and
   * cannot be changed: before, they could be turned off but never back on.
   */
  locked?: boolean
  isSaving?: boolean
  onChange: (change: CodevalancheConnectionModelSettingsChange) => Promise<void>
}

function useModelSettingsWrite(input: AiConnectionModelsOptionsProps) {
  const [writePhase, setWritePhase] = useState<"idle" | "saving" | "failed">("idle"), [settled, setSettled] = useState(0)
  const [pendingVisibility, setPendingVisibility] = useState<{ connectionId: string; modelId: string; visible: boolean } | null>(null)
  const generation = useRef(0), saving = useRef(false), restore = useRef<string | null>(null)
  const heading = useRef<HTMLHeadingElement>(null), controls = useRef(new Map<string, HTMLElement>())
  const busy = writePhase === "saving" || input.isSaving === true
  useEffect(() => {
    generation.current++; saving.current = false; restore.current = null; setWritePhase(current => current === "saving" ? "idle" : current); setPendingVisibility(null)
    return () => { generation.current++ }
  }, [input.entry.connectionId])
  useEffect(() => {
    if (busy || !restore.current) return
    const key = restore.current, attempt = generation.current
    restore.current = null
    const frame = requestAnimationFrame(() => {
      if (generation.current === attempt && (document.activeElement === heading.current || document.activeElement === document.body)) controls.current.get(key)?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [busy, settled])
  async function save(change: CodevalancheConnectionModelSettingsChange, key: string): Promise<boolean> {
    if (saving.current || input.isSaving || !input.writable || change.connectionId !== input.entry.connectionId) return false
    const attempt = generation.current
    saving.current = true
    if (change.kind === "visibility") setPendingVisibility({ connectionId: change.connectionId, modelId: change.modelId, visible: change.visible })
    else { restore.current = key; heading.current?.focus({ preventScroll: true }) }
    setWritePhase("saving")
    try { await input.onChange(change); return generation.current === attempt }
    catch { if (generation.current === attempt) setWritePhase("failed"); return false }
    finally { if (generation.current === attempt) { saving.current = false; setWritePhase(current => current === "saving" ? "idle" : current); setPendingVisibility(null); setSettled(value => value + 1) } }
  }
  const ref = (key: string) => (node: HTMLElement | null) => { if (node) controls.current.set(key, node); else controls.current.delete(key) }
  return { busy, failed: writePhase === "failed", heading, save, ref, pendingVisibility: pendingVisibility?.connectionId === input.entry.connectionId ? pendingVisibility : null }
}

/**
 * The existing shared feed and Settings writer own all data and mutations.
 * Your AIs (owner, 8 Nov 2026, approved mockup): one thin row per current chat
 * model, newest first, its name and its switch. No drag handles, no per-model
 * "use for future runs", no long descriptions.
 */
export function AiConnectionModelsOptions(input: AiConnectionModelsOptionsProps) {
  const view = useMemo(() => buildAiConnectionModelsOptions(input), [input.entry, input.models, input.preference, input.legacyHiddenModelIds])
  const write = useModelSettingsWrite(input), controlId = useId()
  const canAct = input.writable || write.busy
  const automatic = view.nativeDefault ?? view.nativeAlias
  const selected = view.selectedModel
  const effortValue = view.selection?.reasoningEffort ?? null
  const showMode = Boolean(view.modeOptions.length && view.modeSelection)
  const showEffort = Boolean(selected?.choice && selected.reasoningEfforts.length && canAct)
  return <section className="min-w-0 space-y-3" data-testid="ai-connection-models-options" aria-busy={write.busy}>
    <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2">
      <h4 ref={write.heading} tabIndex={-1} className={SETTINGS_GROUP_TITLE_CLASS}>{t("settings.aiConnections.catalogState")}</h4>
      {view.models.length > 1 ? <span className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.modelsNewestFirst")}</span> : null}
    </div>
    {write.failed ? <InlineError>{t("settings.aiConnections.modelPreferencesSaveFailed")}</InlineError> : null}
    {write.busy ? <span role="status" className="sr-only">{t("settings.aiConnections.working")}</span> : null}
    <>
      {/* A saved choice other than Automatic can still be cleared; Automatic itself needs no button. */}
      {automatic && canAct && view.selection && !view.automaticSelected ? <Button ref={write.ref("default")} variant="outline" className={AI_CONNECTION_CONTROL_CLASS}
        onClick={() => void write.save({ connectionId: input.entry.connectionId, kind: "selection", selection: { modelChoice: automatic, reasoningEffort: null } }, "default")}>{t("settings.aiConnections.automatic")}</Button> : null}
      {view.selection && !view.selectionAvailable ? <p role="status" className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.modelSelectionUnavailable")}</p> : null}
      {!view.models.length ? <p className={AI_CONNECTION_COPY_CLASS}>{t(input.entry.stateVector.catalog.state === "not_loaded" ? "settings.aiConnections.state.not_loaded" : "settings.aiConnections.catalogEmpty")}</p> : null}
      {view.models.length ? <ul className="divide-y divide-[var(--cv-border-subtle)] rounded-cv-panel border border-[var(--cv-border-subtle)]" data-testid="ai-connection-model-rows">
        {view.models.map(model => <li key={model.id} data-connection-model-id={model.id} className="flex min-h-[var(--cv-control-md)] min-w-0 items-center gap-2 px-3 py-1">
          <span className="min-w-0 flex-1 truncate text-platform-body-lg cv-ai-type-caption" title={model.label}>{model.label}</span>
          {model.source === "custom" ? <span className={AI_CONNECTION_COPY_CLASS + " shrink-0"} data-testid="ai-connection-model-custom">{t("settings.aiConnections.customModelBadge")}</span> : null}
          {model.customModelId && input.writable && !write.busy ? <Button ref={write.ref("remove:" + model.customModelId)} variant="ghost" size="icon" className="min-h-[max(var(--cv-control-lg),44px)] sm:min-h-[var(--cv-control-lg)] min-w-11 shrink-0"
            aria-label={t("settings.aiConnections.customModelRemove", { model: model.label })} title={t("settings.aiConnections.customModelRemove", { model: model.label })}
            onClick={() => void write.save({ connectionId: input.entry.connectionId, kind: "custom_remove", rawModelId: model.customModelId! }, "visibility:" + model.id)}><X aria-hidden className="size-[var(--cv-icon)]" /></Button> : null}
          {canAct || input.locked ? <Switch id={controlId + model.id} ref={write.ref("visibility:" + model.id)} data-model-visibility={model.id} disabled={Boolean(input.locked) && !write.busy}
            checked={write.pendingVisibility?.modelId === model.id ? write.pendingVisibility.visible : model.visible}
            aria-label={t("settings.aiConnections.providerVisibilityModel", { model: model.label })}
            onCheckedChange={visible => void write.save({ connectionId: input.entry.connectionId, kind: "visibility", modelId: model.id, visible }, "visibility:" + model.id)} /> : null}
        </li>)}
      </ul> : null}
      {/* Options appear only where there is one to set: an agent's modes, or the effort of a model chosen earlier. */}
      {showMode || showEffort ? <h4 className={SETTINGS_GROUP_TITLE_CLASS}>{t("settings.aiConnections.modelOptionsTitle")}</h4> : null}
      {showMode ? <div className="space-y-2">
        <label htmlFor={controlId + "mode"} className={AI_CONNECTION_COPY_CLASS + " flex min-h-[max(var(--cv-control-lg),44px)] sm:min-h-[var(--cv-control-lg)] items-center"}>{t("settings.aiConnections.mode")}</label>
        {canAct ? <Select value={view.modeUnavailable ? "" : view.modeId === undefined ? "automatic" : JSON.stringify(["mode", view.modeId])}
          onValueChange={value => {
            const modeId = value === "automatic" ? undefined : view.modeOptions.find(mode => JSON.stringify(["mode", mode.id]) === value)?.id
            if (!view.modeSelection || value !== "automatic" && modeId === undefined) return
            const options: Record<string, unknown> = { ...view.modeSelection.modelChoice.options }, modelChoice = { ...view.modeSelection.modelChoice }
            if (modeId === undefined) delete options.modeId
            else options.modeId = modeId
            if (Object.keys(options).length) modelChoice.options = options
            else delete modelChoice.options
            void write.save({ connectionId: input.entry.connectionId, kind: "selection", selection: { ...view.modeSelection, modelChoice } }, "mode")
          }}>
          <SelectTrigger id={controlId + "mode"} ref={write.ref("mode")} className={AI_CONNECTION_CONTROL_CLASS + " w-full min-w-0"}><SelectValue placeholder={t("settings.aiConnections.choose")} /></SelectTrigger>
          <SelectContent><SelectItem value="automatic">{t("settings.aiConnections.automatic")}</SelectItem>
            {view.modeOptions.map(mode => <SelectItem key={mode.id} value={JSON.stringify(["mode", mode.id])}>{mode.label}</SelectItem>)}</SelectContent>
        </Select> : <p className={AI_CONNECTION_COPY_CLASS}>{view.modeUnavailable ? t("settings.aiConnections.choose")
          : view.modeOptions.find(mode => mode.id === view.modeId)?.label ?? t("settings.aiConnections.automatic")}</p>}
      </div> : null}
      {showEffort && selected?.choice ? <div className="space-y-2">
        <label htmlFor={controlId + "effort"} className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.modelEffort")}</label>
        <Select value={effortValue === null ? "native" : JSON.stringify(["value", effortValue])} onValueChange={value => {
          const effort = value === "native" ? null : selected.reasoningEfforts.find(item => JSON.stringify(["value", item]) === value)
          if (effort === undefined) return
          void write.save({ connectionId: input.entry.connectionId, kind: "selection", selection: { modelChoice: view.modeSelection?.modelChoice ?? selected.choice!, reasoningEffort: effort } }, "effort")
        }}>
          <SelectTrigger id={controlId + "effort"} ref={write.ref("effort")} className={AI_CONNECTION_CONTROL_CLASS}><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="native">{t("settings.aiConnections.automatic")}</SelectItem>{selected.reasoningEfforts.map(effort =>
            <SelectItem key={effort} value={JSON.stringify(["value", effort])}>{getChatModelIntelligenceLabel({ id: selected.id, modelChoice: selected.choice, reasoningEffortLabels: selected.reasoningEffortLabels }, effort)}</SelectItem>)}</SelectContent>
        </Select>
      </div> : null}
    </>
  </section>
}

/**
 * Your AIs round 2 (owner, 9 Nov 2026, #10): a model the key can use but the
 * list does not show yet is added from one field by its name; its shown name
 * is written from that id (formatCodevalancheStudioModelIdAsName), and it joins
 * the same model list, marked Custom, where it is also removed. Saving one
 * never grants model access.
 */
export function AiConnectionCustomModels(input: AiConnectionModelsOptionsProps) {
  const write = useModelSettingsWrite(input), field = useId(), [rawModelId, setRawModelId] = useState("")
  if (!input.writable) return null
  return <form className="flex min-w-0 flex-wrap items-center gap-2" aria-busy={write.busy} data-testid="ai-connection-custom-models" onSubmit={event => {
    event.preventDefault()
    // A pasted id often carries a space or tab at an edge; the saved id never may.
    const modelId = rawModelId.trim()
    if (!modelId || write.busy) return
    void write.save({ connectionId: input.entry.connectionId, kind: "custom_add", model: { rawModelId: modelId } }, "add").then(saved => { if (saved) setRawModelId("") })
  }}>
    <h4 ref={write.heading} tabIndex={-1} className="sr-only">{t("settings.aiConnections.customModelField")}</h4>
    <label htmlFor={field} className="sr-only">{t("settings.aiConnections.customModelField")}</label>
    <Input id={field} required maxLength={CODEVALANCHE_CUSTOM_MODEL_ID_MAX_LENGTH} value={rawModelId} onChange={event => setRawModelId(event.target.value)}
      placeholder={t("settings.aiConnections.customModelField")} className={AI_CONNECTION_CONTROL_CLASS + " min-w-0 flex-1 basis-56"} />
    <Button ref={write.ref("add")} type="submit" variant="outline" className={AI_CONNECTION_CONTROL_CLASS}>{t("settings.aiConnections.customModelAddShort")}</Button>
    {write.busy ? <span role="status" className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.working")}</span> : null}
    {write.failed ? <div className="basis-full"><InlineError>{t("settings.aiConnections.modelPreferencesSaveFailed")}</InlineError></div> : null}
  </form>
}
