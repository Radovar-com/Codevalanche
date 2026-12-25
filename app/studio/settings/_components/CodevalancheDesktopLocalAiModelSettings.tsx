"use client"
import { Input } from "@/components/ui/input"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { localizeCodevalancheFailure } from "../../../../lib/localization/codevalancheLocalizedFailure.ts"
import { formatCodevalancheLocalModelDisplayName } from "@/lib/desktop/local-models/index.ts"
import { formatCodevalancheLocalAiTokenCount } from "@/lib/desktop/local-models/index.ts"
import { formatCodevalancheCount } from "@/lib/localization/codevalancheDisplayFormat"
import {
  codevalancheLocalAiModelSettingsKey,
  validateCodevalancheLocalAiModelSettingsPatch,
  type CodevalancheLocalAiModelRuntimeSettings,
  type CodevalancheLocalAiModelRuntimeSettingsEntry,
  type CodevalancheLocalAiModelRuntimeWrite,
  type CodevalancheLocalAiSampling,
} from "../../../../lib/desktop/local-models/index.ts"
import { CODEVALANCHE_LOCAL_AI_MAX_CONTEXT_TOKENS, CODEVALANCHE_LOCAL_AI_MIN_CONTEXT_TOKENS } from "../../../../lib/desktop/local-models/index.ts"
import { CODEVALANCHE_LOCAL_RESPONSE_MAX_CAP, CODEVALANCHE_LOCAL_RESPONSE_MIN_CAP, isValidCodevalancheLocalResponseCap } from "../../../../lib/desktop/local-models/index.ts"
import {
  CodevalancheLocalAiChoiceSelect,
  CodevalancheLocalAiSettingsGroup,
  CodevalancheLocalAiSettingsRow,
  type CodevalancheLocalAiChoice,
} from "./CodevalancheDesktopLocalAiSettingsRows"

/**
 * "This model" — the load and answer settings of ONE installed model, as rows
 * (owner, 20 Oct 2026). Every value offers Automatic inside its own control;
 * nothing sits greyed out beside a checkbox. The form is controlled: the
 * Runtime pane owns the draft so one Save covers this group and "All models".
 */
export type CodevalancheLocalAiModelDraft = {
  /** Plain fields the person changed: keep in memory, parallel, KV cache, sampling. */
  readonly patch: Partial<CodevalancheLocalAiModelRuntimeSettings>
  /** Untouched when absent. `choice` is "auto", a preset token count, or "custom". */
  readonly context?: { readonly choice: string; readonly text: string }
  readonly cap?: { readonly choice: "auto" | "custom"; readonly text: string }
  /** Untouched when undefined; null is Automatic. */
  readonly thinking?: boolean | null
  /** Sampling shown as Custom with every field blank (still Automatic until a value is typed). */
  readonly samplingOpen?: boolean
}

export const CODEVALANCHE_LOCAL_AI_EMPTY_MODEL_DRAFT: CodevalancheLocalAiModelDraft = { patch: {} }

export function isCodevalancheLocalAiModelDraftDirty(draft: CodevalancheLocalAiModelDraft): boolean {
  return Object.keys(draft.patch).length > 0 || draft.context !== undefined || draft.cap !== undefined || draft.thinking !== undefined
}

/** Every value back to Automatic. A value already Automatic is restated, which the writer treats as no change. */
export const CODEVALANCHE_LOCAL_AI_RESET_MODEL_DRAFT: CodevalancheLocalAiModelDraft = {
  patch: { keepInMemory: null, parallelRequests: null, kvCachePreference: null, sampling: null },
  context: { choice: "auto", text: "" },
  cap: { choice: "auto", text: "" },
  thinking: null,
  samplingOpen: false,
}

const CONTEXT_PRESETS = [8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576] as const
const SAMPLING_FIELDS = [
  ["temperature", "settings.localModels.modelSettings.temperature", 0.01],
  ["topK", "settings.localModels.modelSettings.topK", 1],
  ["topP", "settings.localModels.modelSettings.topP", 0.01],
  ["minP", "settings.localModels.modelSettings.minP", 0.01],
  ["repeatPenalty", "settings.localModels.modelSettings.repeatPenalty", 0.01],
] as const
const SAMPLING_RANGES: Readonly<Record<(typeof SAMPLING_FIELDS)[number][0], string>> = { temperature: "≥ 0", topK: "0, 1, 2…", topP: "0–1", minP: "0–1", repeatPenalty: "> 0" }

export { formatCodevalancheLocalAiTokenCount }

function savedContextChoice(entry: CodevalancheLocalAiModelRuntimeSettingsEntry): { choice: string; text: string } {
  const saved = entry.settings.contextTokens
  if (saved === null) return { choice: "auto", text: "" }
  return (CONTEXT_PRESETS as readonly number[]).includes(saved) ? { choice: String(saved), text: "" } : { choice: "custom", text: String(saved) }
}

function savedCapChoice(entry: CodevalancheLocalAiModelRuntimeSettingsEntry): { choice: "auto" | "custom"; text: string } {
  const saved = entry.responseTokenCap ?? null
  return saved === null ? { choice: "auto", text: "" } : { choice: "custom", text: String(saved) }
}

/**
 * The write a Save sends for this model, or why it cannot be sent. Null when
 * the person changed nothing here. Only the edited fields travel.
 */
export function buildCodevalancheLocalAiModelWrite(
  entry: CodevalancheLocalAiModelRuntimeSettingsEntry,
  draft: CodevalancheLocalAiModelDraft,
): { readonly write: CodevalancheLocalAiModelRuntimeWrite | null; readonly error: string | null } {
  if (!isCodevalancheLocalAiModelDraftDirty(draft)) return { write: null, error: null }
  const settings: { -readonly [Key in keyof CodevalancheLocalAiModelRuntimeSettings]?: CodevalancheLocalAiModelRuntimeSettings[Key] } = { ...draft.patch }
  if (draft.context) {
    if (draft.context.choice === "auto") settings.contextTokens = null
    else if (draft.context.choice === "custom") {
      if (!draft.context.text.trim()) return { write: null, error: settingsT("settings.localModels.modelSettings.contextRequired") }
      settings.contextTokens = Number(draft.context.text)
    } else settings.contextTokens = Number(draft.context.choice)
  }
  const contextTokens = settings.contextTokens
  if (typeof contextTokens === "number" && !(Number.isSafeInteger(contextTokens)
    && contextTokens >= CODEVALANCHE_LOCAL_AI_MIN_CONTEXT_TOKENS && contextTokens <= CODEVALANCHE_LOCAL_AI_MAX_CONTEXT_TOKENS)) {
    return { write: null, error: settingsT("settings.localModels.runtime.contextTokensInvalid") }
  }
  // Name the sampling field that is out of range; the validator's own text is English and technical.
  for (const [field, labelKey] of SAMPLING_FIELDS) {
    const value = settings.sampling?.[field]
    if (value === undefined) continue
    try { validateCodevalancheLocalAiModelSettingsPatch({ sampling: { [field]: value } }) }
    catch { return { write: null, error: `${settingsT(labelKey)}: ${SAMPLING_RANGES[field]}` } }
  }
  try { validateCodevalancheLocalAiModelSettingsPatch(settings) }
  catch { return { write: null, error: settingsT("settings.localModels.modelSettings.saveFailed") } }
  let responseTokenCap: number | null | undefined
  if (draft.cap) {
    responseTokenCap = draft.cap.choice === "auto" ? null : Number(draft.cap.text)
    if (draft.cap.choice === "custom" && (!draft.cap.text.trim() || !isValidCodevalancheLocalResponseCap(responseTokenCap))) {
      return { write: null, error: `${settingsT("settings.localModels.modelSettings.responseCapLabel")}: ${formatCodevalancheCount(CODEVALANCHE_LOCAL_RESPONSE_MIN_CAP)}–${formatCodevalancheCount(CODEVALANCHE_LOCAL_RESPONSE_MAX_CAP)}` }
    }
  }
  return {
    write: {
      binding: entry.binding,
      settings,
      ...(responseTokenCap === undefined ? {} : { responseTokenCap }),
      ...(draft.thinking === undefined ? {} : { thinking: draft.thinking }),
    },
    error: null,
  }
}

export function CodevalancheDesktopLocalAiModelSettings(props: {
  readonly entries: readonly CodevalancheLocalAiModelRuntimeSettingsEntry[]
  readonly entry: CodevalancheLocalAiModelRuntimeSettingsEntry | undefined
  readonly draft: CodevalancheLocalAiModelDraft
  readonly loadedTag: string | null
  readonly thinkingAvailable?: boolean | null
  readonly onSelect: (key: string) => void
  readonly onDraftChange: (draft: CodevalancheLocalAiModelDraft) => void
}) {
  const { entry, draft } = props
  const automatic = settingsT("settings.localModels.modelSettings.automatic")
  const modelOptions: CodevalancheLocalAiChoice[] = props.entries.map((item) => ({
    value: codevalancheLocalAiModelSettingsKey(item.binding),
    label: formatCodevalancheLocalModelDisplayName(item.label),
  }))
  return (
    <CodevalancheLocalAiSettingsGroup title={settingsT("settings.localModels.runtime.thisModelHeading")} testId="local-ai-model-settings">
      <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.modelSettings.modelLabel")}
        hint={entry ? null : settingsT("settings.localModels.modelSettings.noEntry")}>
        {modelOptions.length > 0 ? (
          <CodevalancheLocalAiChoiceSelect value={entry ? codevalancheLocalAiModelSettingsKey(entry.binding) : modelOptions[0]!.value}
            options={modelOptions} ariaLabel={settingsT("settings.localModels.modelSettings.targetAria")}
            onValueChange={props.onSelect} testId="local-ai-model-target" widthClassName="w-[calc(var(--cv-u)*256)] max-w-full" />
        ) : null}
      </CodevalancheLocalAiSettingsRow>
      {entry?.reason ? (
        <CodevalancheLocalAiSettingsRow label={<span role="alert">{localizeCodevalancheFailure(entry.reason, settingsT("settings.localModels.modelSettings.unsupportedSaved"), studioT)}</span>}
          hint={settingsT("settings.localModels.modelSettings.storedPreserved")} />
      ) : entry ? <ModelRows {...props} entry={entry} draft={draft} automatic={automatic} /> : null}
    </CodevalancheLocalAiSettingsGroup>
  )
}

function ModelRows({ entry, draft, loadedTag, thinkingAvailable, onDraftChange, automatic }: {
  readonly entry: CodevalancheLocalAiModelRuntimeSettingsEntry
  readonly draft: CodevalancheLocalAiModelDraft
  readonly loadedTag: string | null
  readonly thinkingAvailable?: boolean | null
  readonly onDraftChange: (draft: CodevalancheLocalAiModelDraft) => void
  readonly automatic: string
}) {
  const saved = entry.settings
  const values = { ...entry.settings, ...draft.patch }
  const edit = (next: Partial<CodevalancheLocalAiModelDraft>) => onDraftChange({ ...draft, ...next })
  const editPatch = (next: Partial<CodevalancheLocalAiModelRuntimeSettings>) => edit({ patch: { ...draft.patch, ...next } })
  const planned = entry.plannedContextTokens

  const context = draft.context ?? savedContextChoice(entry)
  const contextOptions: CodevalancheLocalAiChoice[] = [
    { value: "auto", label: planned ? `${automatic} · ${formatCodevalancheLocalAiTokenCount(planned)}` : automatic },
    ...CONTEXT_PRESETS.map((tokens) => ({ value: String(tokens), label: formatCodevalancheLocalAiTokenCount(tokens) })),
    { value: "custom", label: settingsT("settings.localModels.runtime.guardrails.custom") },
  ]
  const cap = draft.cap ?? savedCapChoice(entry)
  const capOptions: CodevalancheLocalAiChoice[] = [
    { value: "auto", label: entry.autoResponseTokenCap ? `${automatic} · ${formatCodevalancheCount(entry.autoResponseTokenCap)}` : automatic },
    { value: "custom", label: settingsT("settings.localModels.runtime.guardrails.custom") },
  ]
  const thinking = draft.thinking === undefined ? (entry.thinking ?? null) : draft.thinking
  const thinkingSupport = loadedTag === entry.tag ? thinkingAvailable : null
  const samplingCustom = values.sampling !== null || draft.samplingOpen === true
  const contextHint = (entry.agentContextWarning ? settingsT("settings.localModels.runtime.contextSmallForAgents") : null)
    ?? (planned ? settingsT("settings.localModels.runtime.contextFitsHint", { tokens: formatCodevalancheCount(planned) }) : null)

  return <>
    <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.modelSettings.contextLabel")} hint={contextHint} testId="local-ai-model-context-row">
      <CodevalancheLocalAiChoiceSelect value={context.choice} options={contextOptions}
        ariaLabel={settingsT("settings.localModels.modelSettings.contextLabel")} testId="local-ai-model-context"
        onValueChange={(choice) => edit({ context: { choice, text: choice === "custom" ? context.text || String(planned ?? "") : "" } })} />
      {context.choice === "custom" ? (
        <Input variant="strong" type="number" min={CODEVALANCHE_LOCAL_AI_MIN_CONTEXT_TOKENS} max={CODEVALANCHE_LOCAL_AI_MAX_CONTEXT_TOKENS} step={1}
          aria-label={settingsT("settings.localModels.modelSettings.contextAria")} value={context.text}
          onChange={(event) => edit({ context: { choice: "custom", text: event.target.value } })} className="h-8 w-[calc(var(--cv-u)*128)] text-right" />
      ) : null}
    </CodevalancheLocalAiSettingsRow>
    {/* 6 Dec 2026 (1.1.79.2, Neon): keep in memory, parallel requests, KV
        cache and custom sampling have no consumer in the engine yet, which
        refuses a start that asks for them. Owner law, no dead options: these
        rows exist only to bring a choice saved earlier back to Automatic. */}
    {saved.keepInMemory != null ? (
      <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.modelSettings.keepWeights")}>
        <CodevalancheLocalAiChoiceSelect value={values.keepInMemory == null ? "auto" : String(values.keepInMemory)}
          options={[{ value: "auto", label: automatic }, { value: String(saved.keepInMemory), label: settingsT(saved.keepInMemory ? "settings.localModels.modelSettings.on" : "settings.localModels.modelSettings.off") }]}
          ariaLabel={settingsT("settings.localModels.modelSettings.keepWeights")} testId="local-ai-model-keep-weights"
          onValueChange={(value) => editPatch({ keepInMemory: value === "auto" ? null : value === "true" })} />
      </CodevalancheLocalAiSettingsRow>
    ) : null}
    {saved.parallelRequests != null ? (
      <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.modelSettings.parallelRequests")}>
        <CodevalancheLocalAiChoiceSelect value={values.parallelRequests == null ? "auto" : String(values.parallelRequests)}
          options={[{ value: "auto", label: automatic }, { value: String(saved.parallelRequests), label: String(saved.parallelRequests) }]}
          ariaLabel={settingsT("settings.localModels.modelSettings.parallelRequests")} testId="local-ai-model-parallel"
          onValueChange={(value) => editPatch({ parallelRequests: value === "auto" ? null : Number(value) })} />
      </CodevalancheLocalAiSettingsRow>
    ) : null}
    {saved.kvCachePreference != null ? (
      <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.modelSettings.kvCache")} hint={settingsT("settings.localModels.runtime.kvCacheRowHint")}>
        <CodevalancheLocalAiChoiceSelect value={values.kvCachePreference ?? "auto"}
          options={[{ value: "auto", label: automatic }, { value: "disable_quantization", label: settingsT("settings.localModels.modelSettings.kvDisableQuantization") }]}
          ariaLabel={settingsT("settings.localModels.modelSettings.kvCacheAria")} testId="local-ai-model-kv-cache"
          onValueChange={(value) => editPatch({ kvCachePreference: value === "auto" ? null : "disable_quantization" })} />
      </CodevalancheLocalAiSettingsRow>
    ) : null}
    {/* Owner law: no dead options. The row exists only where On/Off really
        switch this loaded model, or to bring a saved choice back to Automatic. */}
    {(thinkingSupport === true || thinking !== null) ? (
      <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.modelSettings.thinking")} hint={settingsT("settings.localModels.modelSettings.thinkingHint")}>
        <CodevalancheLocalAiChoiceSelect value={thinking === null ? "auto" : thinking ? "on" : "off"}
          options={[
            { value: "auto", label: automatic },
            ...((thinkingSupport === true || thinking === true) ? [{ value: "on", label: settingsT("settings.localModels.modelSettings.on") }] : []),
            ...((thinkingSupport === true || thinking === false) ? [{ value: "off", label: settingsT("settings.localModels.modelSettings.off") }] : []),
          ]}
          ariaLabel={settingsT("settings.localModels.modelSettings.thinking")} testId="local-ai-model-thinking"
          onValueChange={(value) => edit({ thinking: value === "auto" ? null : value === "on" })} />
      </CodevalancheLocalAiSettingsRow>
    ) : null}
    <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.modelSettings.responseCapLabel")} hint={settingsT("settings.localModels.runtime.responseCapRowHint")}>
      <CodevalancheLocalAiChoiceSelect value={cap.choice} options={capOptions}
        ariaLabel={settingsT("settings.localModels.modelSettings.responseCapLabel")} testId="local-ai-model-response-cap-choice"
        onValueChange={(choice) => edit({ cap: { choice: choice === "custom" ? "custom" : "auto", text: choice === "custom" ? cap.text || String(entry.autoResponseTokenCap ?? "") : "" } })} />
      {cap.choice === "custom" ? (
        <Input variant="strong" type="number" min={CODEVALANCHE_LOCAL_RESPONSE_MIN_CAP} max={CODEVALANCHE_LOCAL_RESPONSE_MAX_CAP} step={1}
          aria-label={settingsT("settings.localModels.modelSettings.responseCapAria")} data-testid="local-ai-model-response-cap" value={cap.text}
          onChange={(event) => edit({ cap: { choice: "custom", text: event.target.value } })} className="h-8 w-[calc(var(--cv-u)*128)] text-right" />
      ) : null}
    </CodevalancheLocalAiSettingsRow>
    {saved.sampling != null ? (
      <CodevalancheLocalAiSettingsRow label={settingsT("settings.localModels.runtime.samplingLabel")} hint={settingsT("settings.localModels.runtime.samplingRowHint")}>
        <CodevalancheLocalAiChoiceSelect value={samplingCustom ? "custom" : "auto"}
          options={[{ value: "auto", label: automatic }, { value: "custom", label: settingsT("settings.localModels.runtime.guardrails.custom") }]}
          ariaLabel={settingsT("settings.localModels.runtime.samplingLabel")} testId="local-ai-model-sampling"
          onValueChange={(value) => value === "auto"
            ? edit({ samplingOpen: false, patch: { ...draft.patch, sampling: null } })
            : edit({ samplingOpen: true })} />
      </CodevalancheLocalAiSettingsRow>
    ) : null}
    {saved.sampling != null && samplingCustom ? SAMPLING_FIELDS.map(([field, labelKey, step]) => {
      const label = settingsT(labelKey)
      return (
        <CodevalancheLocalAiSettingsRow key={field} label={<span className="pl-3 font-medium">{label}</span>}>
          <Input variant="strong" type="number" aria-label={label} step={step} value={values.sampling?.[field] ?? ""} placeholder={automatic}
            onChange={(event) => {
              const sampling: Record<string, number> = { ...(draft.patch.sampling === undefined ? entry.settings.sampling : draft.patch.sampling) }
              if (event.target.value === "") delete sampling[field]
              else sampling[field] = Number(event.target.value)
              edit({ samplingOpen: true, patch: { ...draft.patch, sampling: Object.keys(sampling).length ? sampling as CodevalancheLocalAiSampling : null } })
            }} className="h-8 w-[calc(var(--cv-u)*112)] text-right" />
        </CodevalancheLocalAiSettingsRow>
      )
    }) : null}
  </>
}
