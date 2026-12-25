"use client"

import { CopyButton } from "@/components/ui/copy-button"
import { createCodevalancheDesktopLocalAiErrorMessage } from "../../../../lib/ui/settings/codevalancheDesktopLocalAiErrorPresentation.ts"
import { translateCodevalancheSettingsMessage, type CodevalancheSettingsMessage } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import { useEffect, useState } from "react"
import {
  CODEVALANCHE_LOCAL_AI_DEFAULT_IDLE_UNLOAD_SECONDS,
  CODEVALANCHE_LOCAL_AI_DEFAULT_LOAD_GUARDRAILS,
  CODEVALANCHE_LOCAL_AI_MAX_IDLE_UNLOAD_SECONDS,
} from "../../../../lib/desktop/local-models/index.ts"
import { CircleStop, RotateCcw } from "@/components/ui/icons"
import {
  CODEVALANCHE_LOCAL_AI_EMPTY_MODEL_DRAFT,
  CODEVALANCHE_LOCAL_AI_RESET_MODEL_DRAFT,
  CodevalancheDesktopLocalAiModelSettings,
  buildCodevalancheLocalAiModelWrite,
  isCodevalancheLocalAiModelDraftDirty,
  type CodevalancheLocalAiModelDraft,
} from "./CodevalancheDesktopLocalAiModelSettings"
import {
  CodevalancheLocalAiChoiceSelect,
  CodevalancheLocalAiSettingsGroup,
  CodevalancheLocalAiSettingsRow,
} from "./CodevalancheDesktopLocalAiSettingsRows"
import { readModelThinkingSupport } from "../../../../lib/desktop/local-models/index.ts"
import {
  codevalancheLocalAiModelSettingsKey,
  type CodevalancheLocalAiModelRuntimeSettingsEntry,
  type CodevalancheLocalAiModelRuntimeWrite,
} from "../../../../lib/desktop/local-models/index.ts"
import { formatCodevalancheLocalModelDisplayName } from "@/lib/desktop/local-models/index.ts"
import { formatCodevalancheLocalAiGigabytes, formatCodevalancheLocalAiTokenCount } from "@/lib/desktop/local-models/index.ts"

import { Spinner } from "@/app/_components/Spinner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { localizeCodevalancheFailure } from "../../../../lib/localization/codevalancheLocalizedFailure.ts"
import { formatCodevalancheStudioClockTime } from "@/app/studio/_components/codevalancheStudioChatTimelineFormat" // Lot G — G1 (UI-13 remainder)
import type {
  CodevalancheDesktopLocalAiClientActionResult,
  CodevalancheDesktopLocalAiInferenceRuntimeClient,
  CodevalancheDesktopLocalAiRuntimeClient,
} from "./CodevalancheDesktopSettingsLocalAiSection"
import {
  adoptCodevalancheDesktopLocalAiRuntimeSaveResult,
  adoptCodevalancheDesktopLocalAiRuntimeSnapshot,
  buildCodevalancheDesktopLocalAiRuntimeSavePatch,
  createCodevalancheDesktopLocalAiRuntimeDraft,
  editCodevalancheDesktopLocalAiRuntimeField,
  selectCodevalancheDesktopLocalAiGuardrails,
  type CodevalancheDesktopLocalAiRuntimeDraft,
} from "./codevalancheDesktopLocalAiRuntimeDraftModel"
import { CODEVALANCHE_LOCAL_RUNTIME_STATUS_LABEL_KEYS } from "./codevalancheDesktopLocalAiRowRuntimeControls"

export type CodevalancheDesktopLocalAiRuntimeSettingsClient = {
  readonly unavailableReason?: string
  readonly unavailableField?: "loadGuardrails" | "idleUnloadSeconds" | "customMaxModelBytes"
  readonly modelRuntime?: CodevalancheLocalAiModelRuntimeWrite
  readonly idleUnloadSeconds: number
  readonly defaultContextTokens: number
  /** Absent on older servers: the number is then the only answer. */
  readonly defaultContextAutomatic?: boolean
  readonly loadGuardrails: "off" | "relaxed" | "balanced" | "strict" | "custom"
  readonly customMaxModelBytes: number | null
  readonly speedProfile?: "turbo" | "balanced" | "deep"
}

const RUNTIME_FIELD_LABEL_KEYS = {
  loadGuardrails: "settings.localModels.runtime.guardrailsLabel",
  idleUnloadSeconds: "settings.localModels.runtime.idleUnloadRow",
  customMaxModelBytes: "settings.localModels.runtime.customLimitLabel",
} as const

export type CodevalancheDesktopLocalAiRuntimePaneStatus = {
  readonly engine?: {
    readonly available?: boolean
    readonly baseUrl?: string
    readonly disclosure?: {
      readonly installPath?: string
      readonly dataPath?: string
    }
  }
}

export type CodevalancheDesktopLocalAiRuntimePaneHardware = {
  readonly totalRamBytes?: number | null
  readonly totalVramBytes?: number | null
  readonly availableRamBytes?: number | null
  readonly availableVramBytes?: number | null
  readonly relaxedBudgetBytes?: number | null
  readonly totalRamGb?: number
  readonly logicalCpuCount?: number
  readonly gpuName?: string | null
  readonly gpuVramLabel?: string | null
  readonly gpuDriverVersion?: string | null
  readonly gpuVramUnderReportedByWindows?: boolean
}

const GUARDRAIL_OPTIONS = ["off", "relaxed", "balanced", "strict", "custom"] as const
const GUARDRAIL_HINT_KEYS = {
  off: "settings.localModels.runtime.guardrails.offHint",
  relaxed: "settings.localModels.runtime.guardrails.relaxedHint",
  balanced: "settings.localModels.runtime.guardrails.balancedHint",
  strict: "settings.localModels.runtime.guardrails.strictHint",
  custom: "settings.localModels.runtime.guardrails.customHint",
} as const
const SPEED_PROFILE_OPTIONS = ["turbo", "balanced", "deep"] as const
const SPEED_PROFILE_HINT_KEYS = {
  turbo: "settings.localModels.runtime.speedProfile.turboHint",
  balanced: "settings.localModels.runtime.speedProfile.balancedHint",
  deep: "settings.localModels.runtime.speedProfile.deepHint",
} as const
/** Seconds. A saved value that is none of these joins the list. */
const IDLE_UNLOAD_PRESETS = [0, 300, 900, 1800, 3600, 7200, 14400, 28800, 86400] as const

/**
 * A refused runtime action: a cause the local-model error table names keeps its
 * translated descriptor; anything else gets this action's own sentence.
 */
function presentLocalAiRuntimeFailure(result: { readonly error?: unknown }, fallback: string): string | CodevalancheSettingsMessage {
  const named = createCodevalancheDesktopLocalAiErrorMessage(result)
  if ((named.key as string) !== "errors.localModels.failed") return named
  return localizeCodevalancheFailure(result.error, `${fallback} ${studioT("studio.failure.retryHint")}`, studioT)
}

function formatIdleUnload(seconds: number): string {
  if (seconds === 0) return settingsT("settings.localModels.runtime.never")
  if (seconds % 3600 === 0) return settingsT("settings.localModels.runtime.hoursShort", { count: seconds / 3600 })
  return settingsT("settings.localModels.runtime.minutesShort", { count: Math.round((seconds / 60) * 10) / 10 })
}

const formatGigabytes = formatCodevalancheLocalAiGigabytes

const READOUT_CLASS = "text-platform-caption text-[var(--cv-fg-secondary)]"

/**
 * The Runtime pane (LM Studio parity, 20260829; redrawn 20 Oct 2026 in the
 * layout every Settings page uses). What is loaded, then the settings in ONE
 * structure — "All models" (idle unload, loading guardrails) and "This model"
 * (its load and answer settings) — with one Save and one Reset to defaults for
 * both, then the read-outs: this PC and the local API. A fact this PC did not
 * report is left out rather than printed as "Unknown".
 */
export function CodevalancheDesktopLocalAiRuntimePane({
  runtime,
  status,
  hardware,
  inferenceRuntime = null,
  runtimeSettings,
  modelRuntimeSettings = [],
  onRunAction,
  onSaveRuntimeSettings,
}: {
  readonly runtime: CodevalancheDesktopLocalAiRuntimeClient | null
  readonly status: CodevalancheDesktopLocalAiRuntimePaneStatus | null
  readonly hardware: CodevalancheDesktopLocalAiRuntimePaneHardware | null
  /** RC-1 — absent on older servers, which hides the row. */
  readonly inferenceRuntime?: CodevalancheDesktopLocalAiInferenceRuntimeClient | null
  readonly runtimeSettings: CodevalancheDesktopLocalAiRuntimeSettingsClient | null
  readonly modelRuntimeSettings?: readonly CodevalancheLocalAiModelRuntimeSettingsEntry[]
  readonly onRunAction: (
    action: "stop_model" | "restart_engine" | "start_model",
    modelId: string | null,
    replan?: boolean,
  ) => Promise<CodevalancheDesktopLocalAiClientActionResult>
  readonly onSaveRuntimeSettings: (
    patch: Partial<CodevalancheDesktopLocalAiRuntimeSettingsClient>,
  ) => Promise<CodevalancheDesktopLocalAiClientActionResult>
}) {
  const [runtimeDraft, setRuntimeDraft] = useState<CodevalancheDesktopLocalAiRuntimeDraft | null>(
    runtimeSettings ? createCodevalancheDesktopLocalAiRuntimeDraft(runtimeSettings) : null,
  )
  const [saving, setSaving] = useState(false)
  const [saveNotice, setSaveNotice] = useState<string | CodevalancheSettingsMessage | null>(null)
  /** The custom size limit while it is being typed, in GB; committed on blur, Enter or Save. */
  const [customLimitText, setCustomLimitText] = useState<string | null>(null)
  const [pendingUnload, setPendingUnload] = useState(false)
  const [pendingReload, setPendingReload] = useState(false)
  const [selectedModelKey, setSelectedModelKey] = useState<string | null>(null)
  const [modelDraft, setModelDraft] = useState<CodevalancheLocalAiModelDraft>(CODEVALANCHE_LOCAL_AI_EMPTY_MODEL_DRAFT)

  // A newer authoritative snapshot reaches the fields the user has NOT touched.
  // Before this, a draft was seeded once and never learned anything again, so
  // saving one knob wrote a months-old copy of every other one back with it.
  useEffect(() => {
    if (runtimeSettings) {
      setRuntimeDraft((current) => adoptCodevalancheDesktopLocalAiRuntimeSnapshot(current, runtimeSettings))
    }
  }, [runtimeSettings])

  const draft = runtimeDraft?.values ?? null
  const modelEntry = modelRuntimeSettings.find(item => codevalancheLocalAiModelSettingsKey(item.binding) === selectedModelKey)
    ?? (selectedModelKey === null ? modelRuntimeSettings.find(item => item.tag === runtime?.tag) ?? modelRuntimeSettings[0] : undefined)

  function customLimitIssue(text: string): string | null {
    if (!text.trim()) return null // An emptied field keeps the committed value.
    const value = Number(text)
    return value >= 1e-9 && Number.isSafeInteger(Math.round(value * 1e9)) ? null : settingsT("settings.localModels.runtime.customLimitInvalid")
  }

  function commitCustomLimit(current: CodevalancheDesktopLocalAiRuntimeDraft, text: string | null) {
    if (text === null || !text.trim() || customLimitIssue(text)) return current
    return editCodevalancheDesktopLocalAiRuntimeField(current, "customMaxModelBytes", Math.round(Number(text) * 1e9))
  }

  function blurCustomLimit() {
    if (customLimitText === null) return
    const issue = customLimitIssue(customLimitText)
    if (issue) { setSaveNotice(issue); return }
    setSaveNotice(null)
    setRuntimeDraft(current => current ? commitCustomLimit(current, customLimitText) : current)
    setCustomLimitText(null)
  }

  const dirty = Boolean(runtimeDraft?.dirtyFields.length) || customLimitText !== null || isCodevalancheLocalAiModelDraftDirty(modelDraft)

  function resetToDefaults() {
    setSaveNotice(null)
    setCustomLimitText(null)
    setRuntimeDraft((current) => {
      if (!current) return current
      let next = selectCodevalancheDesktopLocalAiGuardrails(
        editCodevalancheDesktopLocalAiRuntimeField(current, "idleUnloadSeconds", CODEVALANCHE_LOCAL_AI_DEFAULT_IDLE_UNLOAD_SECONDS),
        CODEVALANCHE_LOCAL_AI_DEFAULT_LOAD_GUARDRAILS, hardware?.relaxedBudgetBytes ?? null)
      if (next.values.speedProfile !== undefined && next.values.speedProfile !== "balanced") {
        next = editCodevalancheDesktopLocalAiRuntimeField(next, "speedProfile", "balanced")
      }
      return next
    })
    if (modelEntry && !modelEntry.reason) changeModelDraft(CODEVALANCHE_LOCAL_AI_RESET_MODEL_DRAFT)
  }

  // An edit belongs to the model on screen: another model loading before Save does not inherit it.
  function changeModelDraft(next: CodevalancheLocalAiModelDraft) {
    if (selectedModelKey === null && modelEntry) setSelectedModelKey(codevalancheLocalAiModelSettingsKey(modelEntry.binding))
    setModelDraft(next)
  }

  async function saveDraft() {
    if (!runtimeDraft) return
    if (customLimitText !== null) {
      const issue = customLimitIssue(customLimitText)
      if (issue) { setSaveNotice(issue); return }
    }
    const committedDraft = commitCustomLimit(runtimeDraft, customLimitText)
    setCustomLimitText(null)
    setRuntimeDraft(committedDraft)
    if (committedDraft.values.loadGuardrails === "custom" && !committedDraft.values.customMaxModelBytes) {
      setSaveNotice(settingsT("settings.localModels.runtime.customLimitRequired"))
      return
    }
    const model = modelEntry && !modelEntry.reason
      ? buildCodevalancheLocalAiModelWrite(modelEntry, modelDraft)
      : { write: null, error: null }
    if (model.error) { setSaveNotice(model.error); return }
    // Only the edited intent travels. Everything else stays whatever the
    // authority currently holds, including a value changed elsewhere while
    // this pane was open.
    const patch: Partial<CodevalancheDesktopLocalAiRuntimeSettingsClient> = {
      ...buildCodevalancheDesktopLocalAiRuntimeSavePatch(committedDraft),
      ...(model.write ? { modelRuntime: model.write } : {}),
    }
    if (Object.keys(patch).length === 0) { setModelDraft(CODEVALANCHE_LOCAL_AI_EMPTY_MODEL_DRAFT); return }
    setSaving(true)
    setSaveNotice(null)
    const result = await onSaveRuntimeSettings(patch)
    setSaving(false)
    if (result.ok) {
      // What was sent is not dirty any more, so the normalized snapshot the
      // writer returns is adopted by the effect above; an edit made since stays.
      setRuntimeDraft((current) => (current
        ? adoptCodevalancheDesktopLocalAiRuntimeSaveResult(current, null, committedDraft)
        : current))
      setModelDraft((current) => (current === modelDraft ? CODEVALANCHE_LOCAL_AI_EMPTY_MODEL_DRAFT : current))
    }
    setSaveNotice(
      result.ok
        ? result.message ?? settingsT("settings.localModels.runtime.settingsSavedApplyOnLoad")
        : presentLocalAiRuntimeFailure(result, settingsT("settings.localModels.runtime.settingsSaveFailed")),
    )
  }

  const baseUrl = status?.engine?.baseUrl ?? null
  const idleValues = draft
    ? [...new Set<number>([...IDLE_UNLOAD_PRESETS, draft.idleUnloadSeconds])]
      .filter(seconds => seconds <= CODEVALANCHE_LOCAL_AI_MAX_IDLE_UNLOAD_SECONDS).sort((a, b) => a - b)
    : []
  // An unreadable settings file shows no mode until the person picks one.
  const guardrailShown = draft && (draft.unavailableField !== "loadGuardrails" || runtimeDraft?.dirtyFields.includes("loadGuardrails"))
    ? draft.loadGuardrails : ""
  const speedProfileShown: typeof SPEED_PROFILE_OPTIONS[number] =
    draft?.speedProfile === "turbo" || draft?.speedProfile === "deep" ? draft.speedProfile : "balanced"
  const telemetry = runtime?.modelLoaded ? runtime.telemetry ?? null : null
  const contextSize = runtime?.contextWindowTokens ? formatCodevalancheLocalAiTokenCount(runtime.contextWindowTokens) : null
  const telemetryContextLabel = contextSize
    ? runtime?.kvCacheType
      ? settingsT("settings.localModels.runtime.contextCache", { size: contextSize, type: runtime.kvCacheType.toUpperCase() })
      : contextSize
    : null
  const showTelemetryHud = Boolean(runtime?.modelLoaded && (telemetry || telemetryContextLabel))

  return (
    <div className="flex w-full flex-col gap-6" data-testid="local-ai-runtime-pane">
      <CodevalancheLocalAiSettingsGroup title={settingsT("settings.localModels.runtime.loadedInstancesHeading")}>
        {runtime?.modelLoaded ? (
          <>
            <CodevalancheLocalAiSettingsRow testId="local-ai-runtime-instance"
              label={<span className="font-mono">{formatCodevalancheLocalModelDisplayName(runtime.tag ?? "")}</span>}
              hint={runtime.readyAt
                ? settingsT("settings.localModels.runtime.readySince", { time: formatCodevalancheStudioClockTime(runtime.readyAt) /* Lot G — G1 (UI-13 remainder) */ })
                : settingsT(CODEVALANCHE_LOCAL_RUNTIME_STATUS_LABEL_KEYS[runtime.status])}>
              <Button size="sm" variant="secondary" aria-busy={pendingUnload || undefined} data-testid="local-ai-runtime-unload"
                onClick={() => {
                  if (pendingUnload) return
                  setPendingUnload(true)
                  void onRunAction("stop_model", null).finally(() => setPendingUnload(false))
                }}>
                {pendingUnload ? <Spinner className="size-[var(--cv-icon)]" /> : <CircleStop className="size-[var(--cv-icon)]" aria-hidden />}
                {settingsT("settings.localModels.runtime.unload")}
              </Button>
            </CodevalancheLocalAiSettingsRow>
            {showTelemetryHud ? (
              <div className="flex flex-wrap items-center gap-1.5 px-4 pb-3 pt-0.5" data-testid="local-ai-runtime-telemetry-hud">
                {telemetry?.lastGenTokPerSec ? (
                  <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium tabular-nums ${
                    telemetry.lastGenTokPerSec >= 20
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                      : telemetry.lastGenTokPerSec >= 10
                        ? "border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] text-[var(--cv-fg-secondary)]"
                        : "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                  }`} data-testid="local-ai-runtime-telemetry-speed">
                    {settingsT("settings.localModels.runtime.generationSpeed", { value: telemetry.lastGenTokPerSec.toFixed(1) })}
                  </span>
                ) : null}
                {telemetry?.kvCacheHitPercent != null ? (
                  <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium tabular-nums ${
                    telemetry.kvCacheHitPercent >= 80
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                      : "border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] text-[var(--cv-fg-secondary)]"
                  }`} data-testid="local-ai-runtime-telemetry-kv">
                    {settingsT("settings.localModels.runtime.telemetryHudKvHit", { percent: telemetry.kvCacheHitPercent })}
                  </span>
                ) : null}
                {telemetryContextLabel ? (
                  <span className="inline-flex items-center rounded-full border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-2 py-0.5 text-[11px] font-medium tabular-nums text-[var(--cv-fg-secondary)]">
                    {telemetryContextLabel}
                  </span>
                ) : null}
                {telemetry?.vramDedicatedBytes != null && telemetry.vramDedicatedBytes > 0 ? (
                  <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium tabular-nums ${
                    (telemetry.vramSharedBytes ?? 0) > 400 * 1024 * 1024
                      ? "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                      : "border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] text-[var(--cv-fg-secondary)]"
                  }`} data-testid="local-ai-runtime-telemetry-vram">
                    {telemetry.vramSharedBytes != null && telemetry.vramSharedBytes > 400 * 1024 * 1024
                      ? settingsT("settings.localModels.runtime.videoAndSharedMemory", {
                        video: formatGigabytes(telemetry.vramDedicatedBytes), shared: formatGigabytes(telemetry.vramSharedBytes),
                      })
                      : settingsT("settings.localModels.runtime.videoMemory", { value: formatGigabytes(telemetry.vramDedicatedBytes) })}
                  </span>
                ) : null}
                {telemetry?.autoTuned ? (
                  <span className="inline-flex items-center rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400" data-testid="local-ai-runtime-telemetry-autotuned">
                    {settingsT("settings.localModels.runtime.telemetryHudAutoTuned")}
                  </span>
                ) : null}
              </div>
            ) : null}
          </>
        ) : (
          <CodevalancheLocalAiSettingsRow label={<span className="font-normal text-[var(--cv-fg-muted)]">{settingsT("settings.localModels.runtime.noInstances")}</span>} />
        )}
      </CodevalancheLocalAiSettingsGroup>

      <CodevalancheLocalAiSettingsGroup title={settingsT("settings.localModels.runtime.allModelsHeading")} testId="local-ai-runtime-defaults">
        {!draft ? (
          <CodevalancheLocalAiSettingsRow label={<span className="font-normal text-[var(--cv-fg-muted)]">{settingsT("common.loading")}</span>} />
        ) : <>
          {draft.unavailableReason ? (
            <CodevalancheLocalAiSettingsRow label={<span role="status" data-testid="local-ai-runtime-settings-unavailable">{draft.unavailableField && /^The saved .+ value is not supported/u.test(draft.unavailableReason) // one saved value this version does not support: the settings WERE read
                ? settingsT("settings.localModels.runtime.unsupportedSavedValue", { setting: settingsT(RUNTIME_FIELD_LABEL_KEYS[draft.unavailableField]) })
                : localizeCodevalancheFailure(draft.unavailableReason, `${settingsT("settings.localModels.desktopSettingsCouldnTBeReadSoNothing")} ${settingsT("settings.localModels.modelSettings.storedPreserved")}`, studioT)}</span>} />
          ) : null}
          <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.runtime.speedProfileLabel")}
            hint={settingsT(SPEED_PROFILE_HINT_KEYS[speedProfileShown])}>
            <CodevalancheLocalAiChoiceSelect value={speedProfileShown} testId="local-ai-runtime-speed-profile"
              options={SPEED_PROFILE_OPTIONS.map(mode => ({
                value: mode,
                label: settingsT(`settings.localModels.runtime.speedProfile.${mode}` as Parameters<typeof settingsT>[0]),
              }))}
              ariaLabel={settingsT("settings.localModels.runtime.speedProfileLabel")}
              onValueChange={value => setRuntimeDraft(current => current
                ? editCodevalancheDesktopLocalAiRuntimeField(current, "speedProfile", value as typeof SPEED_PROFILE_OPTIONS[number])
                : current)} />
          </CodevalancheLocalAiSettingsRow>
          <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.runtime.idleUnloadRow")} hint={settingsT("settings.localModels.runtime.idleUnloadRowHint")}>
            <CodevalancheLocalAiChoiceSelect value={String(draft.idleUnloadSeconds)} testId="local-ai-runtime-idle-ttl"
              options={idleValues.map(seconds => ({ value: String(seconds), label: formatIdleUnload(seconds) }))}
              ariaLabel={settingsT("settings.localModels.runtime.idleUnloadRow")}
              onValueChange={value => setRuntimeDraft(current => current
                ? editCodevalancheDesktopLocalAiRuntimeField(current, "idleUnloadSeconds", Number(value)) : current)} />
          </CodevalancheLocalAiSettingsRow>
          <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.runtime.guardrailsLabel")}
            hint={guardrailShown
              ? settingsT(GUARDRAIL_HINT_KEYS[guardrailShown])
              : settingsT("settings.localModels.runtime.guardrailsRowHint")}>
            <CodevalancheLocalAiChoiceSelect value={guardrailShown} testId="local-ai-runtime-guardrails"
              placeholder={settingsT("settings.localModels.runtime.guardrailsLabel")}
              options={GUARDRAIL_OPTIONS.map(mode => ({ value: mode, label: settingsT(`settings.localModels.runtime.guardrails.${mode}` as Parameters<typeof settingsT>[0]) }))}
              ariaLabel={settingsT("settings.localModels.runtime.guardrailsLabel")}
              onValueChange={value => {
                const mode = value as typeof GUARDRAIL_OPTIONS[number]
                setRuntimeDraft((current) => (current
                  ? selectCodevalancheDesktopLocalAiGuardrails(current, mode, hardware?.relaxedBudgetBytes ?? null)
                  : current))
              }} />
          </CodevalancheLocalAiSettingsRow>
          {draft.loadGuardrails === "custom" ? (
            <CodevalancheLocalAiSettingsRow label={<span className="pl-3 font-medium">{settingsT("settings.localModels.runtime.customLimitLabel")}</span>}>
              <Input variant="strong" type="number" min={1e-9} max={Number.MAX_SAFE_INTEGER / 1e9} step="any"
                aria-label={settingsT("settings.localModels.runtime.customLimitLabel")}
                placeholder={settingsT("settings.localModels.runtime.customLimitPlaceholder")}
                data-testid="local-ai-runtime-custom-limit"
                value={customLimitText ?? (draft.customMaxModelBytes ? String(draft.customMaxModelBytes / 1e9) : "")}
                onChange={event => setCustomLimitText(event.target.value)}
                onBlur={blurCustomLimit}
                onKeyDown={event => { if (event.key === "Enter") blurCustomLimit() }}
                className="h-8 w-[calc(var(--cv-u)*112)] px-2 text-right text-platform-caption font-medium" />
            </CodevalancheLocalAiSettingsRow>
          ) : null}
        </>}
      </CodevalancheLocalAiSettingsGroup>

      <CodevalancheDesktopLocalAiModelSettings entries={modelRuntimeSettings} entry={modelEntry} draft={modelDraft} loadedTag={runtime?.tag ?? null}
        thinkingAvailable={runtime?.modelReady ? readModelThinkingSupport(runtime.executionReceipt) : null}
        onSelect={key => { setSelectedModelKey(key); setModelDraft(CODEVALANCHE_LOCAL_AI_EMPTY_MODEL_DRAFT) }}
        onDraftChange={changeModelDraft} />

      {/* One Save and one Reset for both groups above (owner, 20 Oct 2026). */}
      <div className="sticky bottom-0 z-10 -mt-2 flex min-w-0 flex-wrap items-center justify-between gap-3 border-t border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] py-3" data-testid="local-ai-runtime-save-bar">
        {draft ? (
          <Button size="sm" variant="ghost" onClick={() => { if (!saving) resetToDefaults() }} data-testid="local-ai-runtime-reset">
            <RotateCcw className="size-[var(--cv-icon)]" aria-hidden />
            {settingsT("settings.localModels.runtime.resetToDefaults")}
          </Button>
        ) : <span />}
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-3">
          {saveNotice ? <span role="status" className="min-w-0 text-platform-caption text-[var(--cv-fg-muted)]">{typeof saveNotice === "string" ? saveNotice : translateCodevalancheSettingsMessage(saveNotice)}</span>
            : dirty ? <span className="text-platform-caption text-[var(--cv-fg-muted)]">{settingsT("settings.localModels.runtime.unsavedChanges")}</span> : null}
          {modelEntry && runtime?.tag === modelEntry.tag && runtime?.planInputsCurrent === false ? (
            <Button size="sm" variant="secondary" aria-busy={pendingReload || undefined} data-testid="local-ai-model-reload"
              onClick={() => {
                if (pendingReload) return
                setPendingReload(true)
                void onRunAction("start_model", modelEntry.binding.modelId, true).then(result => setSaveNotice(result.ok
                  ? result.message ?? settingsT("settings.localModels.modelSettings.reloadRequested")
                  : presentLocalAiRuntimeFailure(result, settingsT("settings.localModels.modelSettings.reloadDeferred")))).finally(() => setPendingReload(false))
              }}>
              {settingsT("settings.localModels.modelSettings.reloadNow")}
            </Button>
          ) : null}
          {/* Astra 91: Save appears when there is something to save, never as a dead button. */}
          {draft && (dirty || saving) ? (
            <Button size="sm" aria-busy={saving || undefined} onClick={() => { if (!saving) void saveDraft() }} data-testid="local-ai-runtime-save">
              {saving ? <Spinner className="size-[var(--cv-icon)]" /> : null}
              {settingsT("common.save")}
            </Button>
          ) : null}
        </div>
      </div>

      <CodevalancheLocalAiSettingsGroup title={settingsT("settings.localModels.runtime.machineHeading")}>
        {hardware?.gpuName ? (
          <CodevalancheLocalAiSettingsRow label="GPU"
            hint={hardware.gpuVramUnderReportedByWindows ? settingsT("settings.localModels.runtime.vramUnderReported") : null}>
            <span className={READOUT_CLASS}>
              {hardware.gpuName}{hardware.totalVramBytes != null ? ` · ${settingsT("settings.localModels.runtime.videoMemory", { value: formatGigabytes(hardware.totalVramBytes) })}` : ""}
            </span>
          </CodevalancheLocalAiSettingsRow>
        ) : null}
        {hardware?.totalRamBytes ? (
          <CodevalancheLocalAiSettingsRow label="RAM">
            <span className={READOUT_CLASS}>
              {formatGigabytes(hardware.totalRamBytes)}{hardware.logicalCpuCount ? ` · ${hardware.logicalCpuCount} CPU` : ""}
            </span>
          </CodevalancheLocalAiSettingsRow>
        ) : null}
        {hardware?.availableRamBytes != null ? (
          <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.runtime.freeRamLabel")}>
            <span className={READOUT_CLASS}>{formatGigabytes(hardware.availableRamBytes)}</span>
          </CodevalancheLocalAiSettingsRow>
        ) : null}
        {hardware?.totalVramBytes != null ? (
          <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.runtime.freeVramLabel")}>
            <span className={READOUT_CLASS}>
              {hardware.availableVramBytes != null ? formatGigabytes(hardware.availableVramBytes) : settingsT("settings.localModels.unavailable")}
            </span>
          </CodevalancheLocalAiSettingsRow>
        ) : null}
        {/*
          RC-1 — the control plane and the INFERENCE runtime are two different
          processes and used to be printed as one line. `engine.available` is
          true whenever GET /api/tags answers 2xx, so this row said
          "Engine Running · llama.cpp b10453" with 0 instances on a machine
          where nothing could start: the llama binary was never installed. The
          inference runtime states itself on its own row.
        */}
        <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.runtime.engineLabel")}>
          <span className={READOUT_CLASS}>
            {status?.engine?.available
              ? settingsT("settings.localModels.runtime.engineRunning")
              : settingsT("settings.localModels.runtime.engineStopped")}
          </span>
        </CodevalancheLocalAiSettingsRow>
        {inferenceRuntime ? (
          <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.runtime.inferenceRuntimeLabel")}>
            <span className={READOUT_CLASS} data-testid="local-ai-runtime-inference-state">
              {inferenceRuntime.status === "ready"
                ? settingsT("settings.localModels.runtime.inferenceRuntimeReady")
                : inferenceRuntime.status === "unsupported"
                  ? settingsT("settings.localModels.runtime.inferenceRuntimeUnsupported")
                  : settingsT("settings.localModels.runtime.inferenceRuntimeMissing")}
            </span>
          </CodevalancheLocalAiSettingsRow>
        ) : null}
        {status?.engine?.disclosure?.dataPath ? (
          <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.runtime.modelStore")}>
            <span className="break-all font-mono text-platform-caption text-[var(--cv-fg-secondary)]">{status.engine.disclosure.dataPath}</span>
          </CodevalancheLocalAiSettingsRow>
        ) : null}
        {/* R3-9 (lane B4): the vendored build tag is a support fact. It used
            to ride on the "Installed" line itself. */}
        {inferenceRuntime?.status === "ready" && inferenceRuntime.engineVersion ? (
          <CodevalancheLocalAiSettingsRow testId="local-ai-runtime-engine-details" label={settingsT("settings.localModels.runtime.engineBuild")}>
            <span className="font-mono text-platform-caption text-[var(--cv-fg-secondary)]">{inferenceRuntime.engineVersion}</span>
          </CodevalancheLocalAiSettingsRow>
        ) : null}
      </CodevalancheLocalAiSettingsGroup>

      <CodevalancheLocalAiSettingsGroup title={settingsT("settings.localModels.runtime.serverHeading")}>
        <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.runtime.serverBaseUrl")}
          hint={settingsT("settings.localModels.runtime.serverAccessValue")}>
          {baseUrl ? <>
              <code className="rounded-[var(--cv-radius-control)] bg-[var(--cv-bg)] px-2 py-0 font-mono text-platform-caption text-[var(--cv-fg-secondary)]">{baseUrl}</code>
              <CopyButton
                size="sm"
                value={baseUrl}
                label={settingsT("common.copy")}
                copiedLabel={settingsT("settings.localModels.runtime.copied")}
              />
          </> : <span className={READOUT_CLASS}>{settingsT("settings.localModels.runtime.engineStopped")}</span>}
        </CodevalancheLocalAiSettingsRow>
        {/* R3-9 (lane B4): the API paths are for someone wiring another app
            to this server, so they sit behind Details rather than on the
            first screen of Local Models. */}
        <CodevalancheLocalAiSettingsRow testId="local-ai-runtime-server-details" label={settingsT("settings.localModels.runtime.serverSurface")}
          hint={<span className="font-mono">/v1/chat/completions · /v1/models · /v1/messages · /v1/responses</span>} />
      </CodevalancheLocalAiSettingsGroup>
    </div>
  )
}
