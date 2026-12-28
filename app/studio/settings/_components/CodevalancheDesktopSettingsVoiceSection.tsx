"use client"
import { readVoiceSettings, type VoiceInstalledPreview } from "../../../../lib/generated/contracts/workspace-routes/settings-reads.ts"

/**
 * Settings › Voice: where speech becomes text, the language it is spoken in,
 * how replies are read aloud, and the speech engines on this computer.
 *
 * THE LAYOUT IS THE OWNER-APPROVED WIREFRAME (audit C, section g; 2026-09-23):
 * a status line; three plain destinations (On this computer — recommended —,
 * Groq, OpenAI) with the one visible fallback; the language; the spoken-reply
 * preferences that used to hide on the voice-mode strip; and everything a
 * first-time user does not need — the one engines list, the pause that ends a
 * turn, the voice-mode shortcut, the provider list — under Advanced.
 *
 * WHERE THE CHOICES ARE KEPT. Every voice preference is part of the account's
 * settings file (`voice`), saved through the same path as every other section,
 * reset by "Restore defaults", and followed live by an open composer. The
 * voice-mode shortcut is the keyboard registry's `voice-mode` row, kept by the
 * keymap store like every other binding.
 *
 * WHY THE VIEW IS SPLIT FROM THE SHELL. Everything below the shell is a pure
 * function of its props, so the markup a user actually reads can be asserted
 * without a browser, a timer or a network. The shell owns the engine service,
 * the keymap, the voice list and the key custody — the parts that talk to the
 * machine.
 */

import { requestCodevalancheRoute } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { CODEVALANCHE_VOICE_CLOUD_RECIPIENT_NAMES, resolveCodevalancheVoiceDictationLanguageChoice } from "@/lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts"
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react"
import { Checkbox } from "@/components/ui/checkbox"
import { ChevronDown, Download, RefreshCw } from "@/components/ui/icons"
import { Range } from "@/components/ui/range"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"

import { Spinner } from "@/app/_components/Spinner"
import {
  ApiKeyRow,
  findCodevalancheDesktopApiKeyRef,
  useCodevalancheDesktopApiKeys,
} from "@/app/studio/settings/_components/ApiKeysSection"
import { CodevalancheKeyboardShortcutRecorder } from "@/app/studio/settings/_components/CodevalancheKeyboardShortcutRecorder"
import { useCodevalancheVoiceSystemVoices } from "@/app/studio/_components/useCodevalancheVoiceSystemVoices"
import { CodevalancheNaturalVoicePanel } from "./CodevalancheNaturalVoicePanel"
import { CodevalancheVoiceEngineList, CodevalancheVoiceEngineStatusLine, CodevalancheVoiceProviderSupport, renderEngineOffers, renderWithdrawnEngineRemove } from "./CodevalancheVoiceEngineList"
import {
  CODEVALANCHE_VOICE_MODE_SHORTCUT_ROW_ID,
  formatCodevalancheVoiceModeShortcut,
} from "@/app/studio/_components/codevalancheVoiceModeShortcut"
import {
  CODEVALANCHE_DESKTOP_SECRET_PROVIDERS,
  type CodevalancheDesktopSecretProviderInfo,
} from "@/lib/desktop/codevalancheDesktopSecretsClient"
import {
  CODEVALANCHE_DESKTOP_VOICE_SPEAKING_RATE_MAX,
  CODEVALANCHE_DESKTOP_VOICE_SPEAKING_RATE_MIN,
  CODEVALANCHE_DESKTOP_VOICE_TURN_END_SILENCE_MAX_MS,
  CODEVALANCHE_DESKTOP_VOICE_TURN_END_SILENCE_MIN_MS,
  normalizeCodevalancheDesktopVoiceSettings,
  type CodevalancheDesktopVoiceSettings,
} from "@/lib/desktop/voice/codevalancheDesktopVoiceSettings"
import {
  clearCodevalancheKeymapBinding,
  setCodevalancheKeymapBinding,
  useCodevalancheKeymap,
} from "@/lib/ui/codevalancheKeymapRuntime"
import { resolveCodevalancheKeyboardShortcutRow } from "@/lib/ui/keyboard-keymap.ts"
import {
  listCodevalancheKeyboardShortcuts,
  resolveCodevalancheKeyboardPlatform,
  type CodevalancheKeyboardChord,
  type CodevalancheKeyboardPlatform,
} from "@/lib/ui/keyboard-shortcuts.ts"
import type { CodevalancheVoiceSpeechVoice } from "@/lib/codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"
import { CODEVALANCHE_NATURAL_VOICES } from "@/lib/codevalanche/voice/codevalancheNaturalVoiceContract.ts"
import { toCodevalancheVoiceHostVoiceURI } from "@/lib/codevalanche/voice/codevalancheVoiceHostSpeaker.ts"
import { Button } from "@/components/ui/button"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { cn } from "@/lib/utils"
import {
  CODEVALANCHE_VOICE_MODEL_DOWNLOAD_CONFIRMATION_TOKEN,
  CODEVALANCHE_VOICE_MODEL_REMOVE_CONFIRMATION_TOKEN,
  CODEVALANCHE_VOICE_SETTINGS_SECTION_ID,
  type CodevalancheVoiceInstallAction,
  type VoiceSettingsStatus,
} from "@/lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts"
import {
  CODEVALANCHE_VOICE_DESTINATIONS_CHANGED_EVENT,
  CODEVALANCHE_VOICE_ENGINE_ENDPOINT,
  buildCodevalancheVoiceEngineView,
  codevalancheVoiceEngineActions,
  createCodevalancheVoiceEngineFailureMessage,
  describeCodevalancheVoiceDictationLanguageOptions,
  describeCodevalancheVoiceRouteOptions,
  describeCodevalancheVoiceStatusLine,
  formatCodevalancheVoiceSpeakingRate,
  formatCodevalancheVoiceTurnEndSilence,
  listCodevalancheVoiceProviderSupportRows,
  patchCodevalancheVoiceSettings,
  shouldOfferCodevalancheVoiceCloudFallback,
  shouldPollCodevalancheVoiceEngine,
  switchCodevalancheVoiceCloudFallback,
  type CodevalancheVoiceKeyCustody,
  type CodevalancheVoiceShortcutView,
  type CodevalancheVoiceVariantOfferKind,
} from "./codevalancheDesktopSettingsVoiceSectionModel"
import {
  createCodevalancheSettingsMessage,
  translateCodevalancheSettings as settingsT,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization";
import { shortcutMessages } from "@/lib/localization/codevalancheShortcutMessages"
import { SETTINGS_GROUP_CLASS, SETTINGS_GROUP_TITLE_CLASS, SETTINGS_PAGE_CLASS, SETTINGS_PAGE_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"

const CODEVALANCHE_VOICE_POLL_INTERVAL_MS = 5_000

/** Radix Select cannot carry an empty value, so "follow my language" has a name. */
const CODEVALANCHE_VOICE_MATCH_LANGUAGE_VALUE = "__match-language__"

/** The slider ranges are the ranges the loop honours, so a slider cannot lie. */
const CODEVALANCHE_VOICE_RATE_MIN = CODEVALANCHE_DESKTOP_VOICE_SPEAKING_RATE_MIN
const CODEVALANCHE_VOICE_RATE_MAX = CODEVALANCHE_DESKTOP_VOICE_SPEAKING_RATE_MAX
const CODEVALANCHE_VOICE_PAUSE_MIN_MS = CODEVALANCHE_DESKTOP_VOICE_TURN_END_SILENCE_MIN_MS
const CODEVALANCHE_VOICE_PAUSE_MAX_MS = CODEVALANCHE_DESKTOP_VOICE_TURN_END_SILENCE_MAX_MS

/**
 * The offer the user clicked, translated to a wire action.
 *
 * Resume and retry both post `install`. The engine decides whether a partial
 * file on disk is continued or restarted — a renderer that tried to decide it
 * would be guessing about bytes it cannot see.
 */
function buildCodevalancheVoiceAction(
  kind: CodevalancheVoiceVariantOfferKind,
  modelId: string,
): CodevalancheVoiceInstallAction {
  if (kind === "cancel") return { action: "cancel", modelId }
  if (kind === "activate") return { action: "activate", modelId }
  if (kind === "remove") {
    return {
      action: "remove",
      modelId,
      confirmationToken: CODEVALANCHE_VOICE_MODEL_REMOVE_CONFIRMATION_TOKEN,
    }
  }
  return {
    action: "install",
    modelId,
    confirmationToken: CODEVALANCHE_VOICE_MODEL_DOWNLOAD_CONFIRMATION_TOKEN,
  }
}

function findSecretProvider(providerId: "groq" | "openai"): CodevalancheDesktopSecretProviderInfo | null {
  return CODEVALANCHE_DESKTOP_SECRET_PROVIDERS.find((provider) => provider.providerId === providerId) ?? null
}

export function CodevalancheDesktopSettingsVoiceSection(input: {
  modelId?: string | null
  dictionary?: ReactNode
  /** Settings > Voice as the settings file holds it; defaults while it loads. */
  voiceSettings?: CodevalancheDesktopVoiceSettings | null
  /** False while the settings file cannot be written (loading, unavailable). */
  canSaveVoiceSettings?: boolean
  onVoiceSettingsChange?: (next: CodevalancheDesktopVoiceSettings) => void
} = {}) {
  const voiceSettings = useMemo(
    () => normalizeCodevalancheDesktopVoiceSettings(input.voiceSettings ?? undefined),
    [input.voiceSettings],
  )
  const [status, setStatus] = useState<VoiceSettingsStatus | null>(null)
  const [incomplete, setIncomplete] = useState<{ partial?: VoiceInstalledPreview } | null>(null)
  // Installation state belongs to this device. The speech destination belongs
  // only to the route and model whose status was actually confirmed.
  const [confirmedSelection, setConfirmedSelection] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<CodevalancheSettingsMessage | null>(null)
  const [notice, setNotice] = useState<CodevalancheSettingsMessage | null>(null)
  const [pendingModelIds, setPendingModelIds] = useState<readonly string[]>([])
  // The Groq speech key has no family on the AI Providers page (Groq is not a
  // chat provider here), so its one door is this section. The OpenAI key is
  // the same slot the AI Providers page manages, offered here too because
  // "OpenAI" is one of the three destinations.
  const apiKeys = useCodevalancheDesktopApiKeys()
  const systemVoices = useCodevalancheVoiceSystemVoices()
  const keymap = useCodevalancheKeymap()
  const [platform, setPlatform] = useState<CodevalancheKeyboardPlatform>("other")
  useEffect(() => {
    setPlatform(resolveCodevalancheKeyboardPlatform(typeof navigator === "undefined" ? null : navigator))
  }, [])
  const shortcut = useMemo<CodevalancheVoiceShortcutView | null>(() => {
    const row = listCodevalancheKeyboardShortcuts().find((entry) => entry.id === CODEVALANCHE_VOICE_MODE_SHORTCUT_ROW_ID)
    if (!row) return null
    const resolved = resolveCodevalancheKeyboardShortcutRow(row, keymap)
    return {
      platform,
      chord: resolved.chords[0] ?? null,
      label: formatCodevalancheVoiceModeShortcut(keymap, platform),
      customised: resolved.customised,
      condition: resolved.condition,
    }
  }, [keymap, platform])

  // A poll must never overlap a slower poll; one in-flight request at a time
  // keeps a stalled service from queueing a burst that all lands at once.
  const inFlightRef = useRef<AbortController | null>(null)
  const selectionKey = `${voiceSettings.route}:${voiceSettings.cloudFallback ? 1 : 0}:${voiceSettings.cloudFallbackTo ?? ""}:${input.modelId ?? ""}`
  const selectionKeyRef = useRef(selectionKey)
  selectionKeyRef.current = selectionKey
  const statusActiveRef = useRef(false)
  const route = voiceSettings.route
  const cloudFallback = voiceSettings.cloudFallback
  // The provider a cloud warning was accepted for: the server asks no other.
  const cloudFallbackTo = cloudFallback ? voiceSettings.cloudFallbackTo : undefined

  const load = useCallback(async (options?: { readonly quiet?: boolean; readonly invalidate?: boolean; readonly keepError?: boolean }) => {
    if (!statusActiveRef.current || selectionKeyRef.current !== selectionKey) return
    if (inFlightRef.current) {
      if (!options?.invalidate) return
      // A successful key change invalidates a pre-save observation. Replacing
      // that read is bounded, unlike silently dropping the required refresh.
      inFlightRef.current.abort()
    }
    const controller = new AbortController()
    inFlightRef.current = controller
    if (!options?.quiet) setIsLoading(true)
    try {
      const query = new URLSearchParams({ route, fallback: cloudFallback ? "1" : "0", ...(cloudFallbackTo ? { fallbackTo: cloudFallbackTo } : {}), chatModelId: input.modelId ?? "" })
      const response = await requestCodevalancheRoute(`${CODEVALANCHE_VOICE_ENGINE_ENDPOINT}?${query}`, {
        method: "GET",
        signal: controller.signal,
        cache: "no-store",
      })
      const payload = await readVoiceSettings(response)
      if (controller.signal.aborted || !statusActiveRef.current || selectionKeyRef.current !== selectionKey) return
      if (!payload.status) {
        setIncomplete(previous => ({ partial: payload.partial ?? previous?.partial }))
        if (options?.keepError) return
        setError(
          response.ok && payload.ok ? createCodevalancheSettingsMessage("settings.dialog.operationFailedPlain") : createCodevalancheVoiceEngineFailureMessage({
            status: response.status,
            message: payload.error,
            reason: payload.reason,
          }),
        )
        return
      }
      if (!options?.keepError) setError(null)
      setIncomplete(null)
      setStatus(payload.status)
      setConfirmedSelection(selectionKey)
    } catch (loadError) {
      if (controller.signal.aborted || !statusActiveRef.current || selectionKeyRef.current !== selectionKey) return
      setIncomplete(previous => previous ?? {})
      if (options?.keepError) return
      setError(
        createCodevalancheVoiceEngineFailureMessage({
          status: null,
          message: loadError instanceof Error ? loadError.message : null,
        }),
      )
    } finally {
      if (inFlightRef.current === controller) {
        inFlightRef.current = null
        setIsLoading(false)
      }
    }
  }, [cloudFallback, cloudFallbackTo, input.modelId, route, selectionKey])
  const currentLoadRef = useRef(load)
  currentLoadRef.current = load

  useEffect(() => {
    // A new route is a new question; an answer still in flight for the old
    // one must not land on it.
    inFlightRef.current?.abort()
    inFlightRef.current = null
    statusActiveRef.current = true
    setConfirmedSelection(null)
    void load()
    // An action sent before this page was reopened (or its route changed) may
    // still be on its way; what it leaves behind is read once it has ended.
    if (codevalancheVoiceEngineActions.pending() > 0) {
      void codevalancheVoiceEngineActions.settled().then(() => currentLoadRef.current({ quiet: true, invalidate: true }))
    }
    return () => {
      statusActiveRef.current = false
      inFlightRef.current?.abort()
      inFlightRef.current = null
    }
  }, [load])

  useEffect(() => {
    if (!status || !shouldPollCodevalancheVoiceEngine(status.jobs)) return
    const intervalId = window.setInterval(() => {
      void load({ quiet: true })
    }, CODEVALANCHE_VOICE_POLL_INTERVAL_MS)
    return () => window.clearInterval(intervalId)
  }, [status, load])

  // An engine finished downloading, was chosen or was removed: an open
  // composer re-asks where the voice can go, instead of keeping the answer it
  // had before (e.g. "Set up dictation" after the download completed).
  const engineFingerprint = status
    ? `${status.installed.map((entry) => entry.modelId).sort().join(",")}|${status.activeModelId ?? ""}|${status.selectedModelId ?? ""}`
    : null
  const engineFingerprintRef = useRef<string | null>(null)
  useEffect(() => {
    if (engineFingerprint === null) return
    const previous = engineFingerprintRef.current
    engineFingerprintRef.current = engineFingerprint
    if (previous !== null && previous !== engineFingerprint) {
      window.dispatchEvent(new Event(CODEVALANCHE_VOICE_DESTINATIONS_CHANGED_EVENT))
    }
  }, [engineFingerprint])

  /** Drops a status read that began before an action, whose answer is older than the action's. */
  function dropStatusRead() {
    inFlightRef.current?.abort()
    inFlightRef.current = null
    setIsLoading(false)
  }

  async function runOffer(kind: CodevalancheVoiceVariantOfferKind, modelId: string) {
    if (!status || incomplete) return
    const actionSelectionKey = selectionKey
    dropStatusRead()
    setPendingModelIds((current) => (current.includes(modelId) ? current : [...current, modelId]))
    setNotice(null)
    try {
      const send = async () => {
        const response = await requestCodevalancheRoute(CODEVALANCHE_VOICE_ENGINE_ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ...buildCodevalancheVoiceAction(kind, modelId),
            route,
            fallback: cloudFallback ? "1" : "0",
            ...(cloudFallbackTo ? { fallbackTo: cloudFallbackTo } : {}),
            chatModelId: input.modelId ?? "",
          }),
        })
        return { response, payload: await readVoiceSettings(response) }
      }
      // Cancelling a download never waits for an engine that is still starting.
      const { response, payload } = await (kind === "cancel" ? send() : codevalancheVoiceEngineActions.run(send))
      if (!payload.status) {
        if (response.ok && payload.ok && statusActiveRef.current && selectionKeyRef.current === actionSelectionKey) {
          setIncomplete(previous => previous ?? {})
        }
        setError(
          response.ok && payload.ok ? createCodevalancheSettingsMessage("settings.dialog.operationFailedPlain") : createCodevalancheVoiceEngineFailureMessage({
            status: response.status,
            message: payload.error,
            reason: payload.reason,
          }),
        )
        rereadAfterFailure()
        return
      }
      setError(null)
      if (statusActiveRef.current && selectionKeyRef.current === actionSelectionKey) {
        dropStatusRead()
        // Its answer may be older than the one of an engine chosen meanwhile.
        if (kind === "cancel") void currentLoadRef.current({ quiet: true })
        else {
          setIncomplete(null)
          setStatus(payload.status)
          setConfirmedSelection(actionSelectionKey)
        }
      }
      if (kind === "install" || kind === "resume" || kind === "retry") {
        setNotice(createCodevalancheSettingsMessage("settings.voice.downloadingTheSpeechEngineKeepCodevalancheOpenUntil"))
      }
    } catch (actionError) {
      setError(
        createCodevalancheVoiceEngineFailureMessage({
          status: null,
          message: actionError instanceof Error ? actionError.message : null,
        }),
      )
      rereadAfterFailure()
    } finally {
      setPendingModelIds((current) => current.filter((id) => id !== modelId))
    }
  }

  /** A refused or lost action says nothing about the engine in use, so it is read again; the message stays. */
  function rereadAfterFailure() {
    void currentLoadRef.current({ quiet: true, invalidate: true, keepError: true })
  }

  function keyCustody(providerId: "groq" | "openai"): CodevalancheVoiceKeyCustody | null {
    const provider = findSecretProvider(providerId)
    if (!provider || apiKeys.status !== "ready") return null
    return {
      provider,
      configuredRef: findCodevalancheDesktopApiKeyRef(apiKeys.refs, providerId),
      onChanged: async () => {
        await apiKeys.refresh()
        // The status line follows the key: saving one can make a cloud
        // destination ready, and removing one can take it away. So does an
        // open composer's microphone.
        await currentLoadRef.current({ quiet: true, invalidate: true })
        window.dispatchEvent(new Event(CODEVALANCHE_VOICE_DESTINATIONS_CHANGED_EVENT))
      },
      onEncryptionUnavailable: apiKeys.markEncryptionUnavailable,
    }
  }

  return (
    <CodevalancheDesktopSettingsVoiceSectionView
      status={status}
      installedPreview={status ? undefined : incomplete?.partial}
      inventoryIncomplete={incomplete !== null}
      destinationPending={confirmedSelection !== selectionKey}
      dictionary={input.dictionary}
      voiceSettings={voiceSettings}
      canSaveVoiceSettings={input.canSaveVoiceSettings !== false && Boolean(input.onVoiceSettingsChange)}
      onVoiceSettingsChange={(next) => input.onVoiceSettingsChange?.(next)}
      voices={systemVoices}
      naturalVoicePanel={<CodevalancheNaturalVoicePanel voiceURI={voiceSettings.voiceURI} rate={voiceSettings.speakingRate} />}
      shortcut={shortcut}
      onShortcutChange={(chord) =>
        // The condition chosen in Keyboard shortcuts stays: only the keys change here.
        setCodevalancheKeymapBinding(CODEVALANCHE_VOICE_MODE_SHORTCUT_ROW_ID, { chord, condition: shortcut?.condition ?? null })}
      onShortcutReset={() => clearCodevalancheKeymapBinding(CODEVALANCHE_VOICE_MODE_SHORTCUT_ROW_ID)}
      isLoading={isLoading}
      error={error}
      notice={notice}
      pendingModelIds={pendingModelIds}
      onOffer={(kind, modelId) => {
        void runOffer(kind, modelId)
      }}
      onRetryLoad={() => {
        void load()
      }}
      groqKey={keyCustody("groq")}
      openAiKey={keyCustody("openai")}
      onRetryKeys={apiKeys.status === "failed" ? () => { void apiKeys.refresh() } : null}
    />
  )
}

export function CodevalancheDesktopSettingsVoiceSectionView(input: {
  readonly status: VoiceSettingsStatus | null
  readonly installedPreview?: VoiceInstalledPreview
  readonly inventoryIncomplete?: boolean
  readonly destinationPending?: boolean
  readonly voiceSettings: CodevalancheDesktopVoiceSettings
  readonly canSaveVoiceSettings: boolean
  readonly onVoiceSettingsChange: (next: CodevalancheDesktopVoiceSettings) => void
  /** The voices replies can be read in, from the same speaker voice mode uses. */
  readonly voices: readonly CodevalancheVoiceSpeechVoice[]
  readonly dictionary?: ReactNode
  readonly naturalVoicePanel?: ReactNode
  readonly shortcut: CodevalancheVoiceShortcutView | null
  /** Resolves false when the keys could not be saved. */
  readonly onShortcutChange: (chord: CodevalancheKeyboardChord) => Promise<boolean> | void
  readonly onShortcutReset: () => Promise<boolean> | void
  readonly isLoading: boolean
  readonly error: CodevalancheSettingsMessage | null
  readonly notice: CodevalancheSettingsMessage | null
  readonly pendingModelIds: readonly string[]
  readonly onOffer: (kind: CodevalancheVoiceVariantOfferKind, modelId: string) => void
  readonly onRetryLoad: () => void
  /** Key rows for the two cloud destinations; null while the secret store is not ready. */
  readonly groqKey?: CodevalancheVoiceKeyCustody | null
  readonly openAiKey?: CodevalancheVoiceKeyCustody | null
  /** Set only while the saved keys could not be read. */
  readonly onRetryKeys?: (() => void) | null
}) {
  const [pendingRemoval, setPendingRemoval] = useState<
    { readonly modelId: string; readonly label: string } | null
  >(null)
  const [openKeyRow, setOpenKeyRow] = useState<"groq" | "openai" | null>(null)
  const [editingShortcut, setEditingShortcut] = useState(false)
  const [shortcutError, setShortcutError] = useState<string | null>(null)
  const saveShortcut = async (save: Promise<boolean> | void) => {
    setShortcutError(null)
    setEditingShortcut(false)
    if (await save === false) setShortcutError(shortcutMessages().saveFailed)
  }

  const settings = input.voiceSettings
  const naturalVoiceName = (voiceURI: string) => {
    const voice = CODEVALANCHE_NATURAL_VOICES.find((item) => toCodevalancheVoiceHostVoiceURI(item.id) === voiceURI)
    return voice ? settingsT(voice.id === "local:F1" ? "settings.voice.naturalFemale" : "settings.voice.naturalMale") : null
  }
  const chosenNaturalVoice = settings.voiceURI && naturalVoiceName(settings.voiceURI) ? settings.voiceURI : null
  const disabled = !input.canSaveVoiceSettings
  const change = (patch: Partial<CodevalancheDesktopVoiceSettings>) =>
    input.onVoiceSettingsChange(patchCodevalancheVoiceSettings(settings, patch))

  const inventoryReadOnly = !input.status || input.inventoryIncomplete
  const { rows, installedSummary, statusLine } = buildCodevalancheVoiceEngineView(input.status, settings.route, input.installedPreview)
  const providerRows = listCodevalancheVoiceProviderSupportRows()
  const routeOptions = describeCodevalancheVoiceRouteOptions()
  // Linux 1.1.85.2: no local speech engine is built for Linux, so no download
  // is offered there (it could not run); dictation goes through a cloud route.
  const localEngineUnavailable = readCodevalancheDesktopModeFromGlobal().platform === "linux"
  const offerDownloadRow = !localEngineUnavailable && !inventoryReadOnly && statusLine?.offerDownloadModelId
    ? rows.find((row) => row.variant.id === statusLine.offerDownloadModelId) ?? null
    : null
  const offerFallback = shouldOfferCodevalancheVoiceCloudFallback({
    route: settings.route,
    cloudKeys: input.status?.cloudKeys,
  })
  const keyCustody = { groq: input.groqKey ?? null, openai: input.openAiKey ?? null }
  const selectedRouteOption = routeOptions.find((option) => option.route === settings.route) ?? routeOptions[0] ?? null
  const selectedRouteCustody = selectedRouteOption?.keyProviderId
    ? keyCustody[selectedRouteOption.keyProviderId]
    : null

  return (
    <section
      id={CODEVALANCHE_VOICE_SETTINGS_SECTION_ID}
      aria-labelledby="codevalanche-settings-voice-heading"
      className={cn("scroll-mt-8", SETTINGS_PAGE_CLASS)}
    >
      <h2 id="codevalanche-settings-voice-heading" className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.voice.title")}</h2>

      {input.error && !(input.isLoading && input.destinationPending) ? (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-[var(--cv-radius-panel)] border border-[color-mix(in_srgb,var(--cv-danger)_30%,var(--cv-border-subtle))] bg-[var(--cv-danger-subtle)] px-3 py-2">
          <span className="min-w-0 text-sm text-[var(--cv-danger)]">{translateCodevalancheSettingsMessage(input.error)}</span>
          <Button type="button" variant="outline" size="sm" onClick={input.onRetryLoad}>
            <RefreshCw className="mr-2 size-[var(--cv-icon)]" />
            {settingsT("common.retry")}</Button>
        </div>
      ) : null}
      {input.notice ? (
        <div className="rounded-[var(--cv-radius-panel)] border border-[color-mix(in_srgb,var(--cv-success)_30%,transparent)] bg-[var(--cv-success-subtle)] px-3 py-2 text-sm text-[var(--cv-success)]">
          {translateCodevalancheSettingsMessage(input.notice)}
        </div>
      ) : null}

      {/* ------------------------------------------------------------------ */}
      {/* Status line: ready or not, and where the voice goes                */}
      {/* ------------------------------------------------------------------ */}
      {statusLine && !input.destinationPending ? (
        <CodevalancheVoiceEngineStatus
          statusLine={statusLine}
          download={offerDownloadRow ? {
            label: settingsT("settings.voice.downloadEngineWithSize", {
              engine: offerDownloadRow.variant.label, size: offerDownloadRow.sizeLabel,
            }),
            disabled: input.pendingModelIds.includes(offerDownloadRow.variant.id),
            onClick: () => input.onOffer("install", offerDownloadRow.variant.id),
          } : null}
        />
      ) : input.isLoading ? (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center gap-2 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-4 text-sm text-[var(--cv-fg-secondary)]"
        >
          <Spinner className="size-[var(--cv-icon)]" />
          {settingsT("settings.voice.checkingTheSpeechEngineOnThisMachine")}</div>
      ) : null}

      {localEngineUnavailable ? (
        <p data-testid="codevalanche-voice-local-engine-unavailable" className="text-platform-caption text-[var(--cv-fg-secondary)]">
          {settingsT("settings.voice.localEngineUnavailableOnLinux")}
        </p>
      ) : null}

      {/* ------------------------------------------------------------------ */}
      {/* Speech to text                                                      */}
      {/* ------------------------------------------------------------------ */}
      <div className={SETTINGS_GROUP_CLASS}>
        <h3 id="codevalanche-voice-routing-heading" className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.voice.speechToText")}</h3>
        <fieldset className="space-y-2" disabled={disabled}>
          <legend
            id="codevalanche-voice-route-question"
            className="mb-1 text-platform-caption font-medium text-[var(--cv-fg)]"
          >
            {settingsT("settings.voice.routeQuestion")}</legend>
          <Select
            value={settings.route}
            disabled={disabled}
            onValueChange={(route) => change({ route: route as CodevalancheDesktopVoiceSettings["route"] })}
          >
            <SelectTrigger
              presentation="caption"
              size="default"
              data-testid="codevalanche-voice-route-select"
              aria-labelledby="codevalanche-voice-route-question"
              className="w-full"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {routeOptions.map((option) => (
                <SelectItem key={option.route} value={option.route}>
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate">{option.label}</span>
                    {option.recommended ? (
                      <span className="shrink-0 rounded-[var(--cv-radius-pill)] border border-[color-mix(in_srgb,var(--cv-accent)_35%,transparent)] px-2 py-0 text-platform-caption font-medium text-[var(--cv-accent)]">
                        {settingsT("common.recommended")}
                      </span>
                    ) : null}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {selectedRouteOption ? (
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 py-2">
              <p data-testid="codevalanche-voice-route-hint" className="min-w-0 flex-1 text-platform-caption text-[var(--cv-fg-secondary)]">
                {selectedRouteOption.hint}
              </p>
              {selectedRouteCustody && selectedRouteOption.keyProviderId ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid={`codevalanche-voice-key-${selectedRouteOption.keyProviderId}`}
                  aria-expanded={openKeyRow === selectedRouteOption.keyProviderId}
                  onClick={() => setOpenKeyRow((current) => current === selectedRouteOption.keyProviderId ? null : selectedRouteOption.keyProviderId)}
                >
                  {selectedRouteCustody.configuredRef ? settingsT("settings.voice.manageKey") : settingsT("settings.voice.addKey")}
                </Button>
              ) : null}
              {selectedRouteOption.keyProviderId && input.onRetryKeys ? (
                <div className="flex items-center gap-2" data-testid="codevalanche-voice-keys-unread">
                  <span role="status" className="text-platform-caption text-[var(--cv-fg-secondary)]">{settingsT("settings.providers.statusUnavailable")}</span>
                  <Button type="button" variant="outline" size="sm" onClick={input.onRetryKeys}>{settingsT("common.retry")}</Button>
                </div>
              ) : null}
            </div>
          ) : null}
          {selectedRouteCustody && selectedRouteOption?.keyProviderId && openKeyRow === selectedRouteOption.keyProviderId ? (
            <div className="pt-1">
              <ApiKeyRow
                provider={selectedRouteCustody.provider}
                configuredRef={selectedRouteCustody.configuredRef}
                embedded
                onChanged={async () => {
                  await selectedRouteCustody.onChanged()
                }}
                onEncryptionUnavailable={selectedRouteCustody.onEncryptionUnavailable}
              />
            </div>
          ) : null}
          {offerFallback ? (
            <label
              data-testid="codevalanche-voice-cloud-fallback"
              className="flex min-w-0 cursor-pointer items-start gap-2 px-1 pt-1"
            >
              <Checkbox
                checked={settings.cloudFallback}
                onChange={(event) => input.onVoiceSettingsChange(switchCodevalancheVoiceCloudFallback(settings, event.target.checked))}
                className="mt-1"
              />
              <span className="min-w-0">
                <span className="block text-platform-caption font-medium text-[var(--cv-fg)]">
                  {settingsT("settings.voice.cloudFallback")}</span>
                <span data-testid="codevalanche-voice-cloud-fallback-hint" className="mt-1 block text-platform-caption text-[var(--cv-fg-secondary)]">
                  {settings.cloudFallback && settings.cloudFallbackTo
                    ? settingsT("settings.voice.cloudFallbackHintTo", { provider: CODEVALANCHE_VOICE_CLOUD_RECIPIENT_NAMES[settings.cloudFallbackTo] })
                    : settingsT("settings.voice.cloudFallbackHint")}</span>
              </span>
            </label>
          ) : null}
        </fieldset>

        <CodevalancheDictationPreferenceRows idPrefix="codevalanche-voice" settings={settings} disabled={disabled} onChange={change} />
        {input.dictionary}
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Spoken replies (voice mode)                                         */}
      {/* ------------------------------------------------------------------ */}
      <div className={SETTINGS_GROUP_CLASS}>
        <h3 id="codevalanche-voice-replies-heading" className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.voice.spokenReplies")}</h3>
        <div className="divide-y divide-[var(--cv-border-subtle)] rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]">
          <div className="flex min-w-0 items-center justify-between gap-4 px-4 py-2">
            <span id="codevalanche-voice-read-aloud" className="text-platform-caption text-[var(--cv-fg)]">
              {settingsT("settings.voice.readRepliesAloud")}</span>
            <Switch
              data-testid="codevalanche-voice-read-aloud"
              checked={settings.readRepliesAloud}
              disabled={disabled}
              aria-labelledby="codevalanche-voice-read-aloud"
              onCheckedChange={(readRepliesAloud) => change({ readRepliesAloud })}
            />
          </div>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-4 px-4 py-2">
            <span id="codevalanche-voice-voice-heading" className="text-platform-caption text-[var(--cv-fg)]">
              {settingsT("settings.voice.voice")}</span>
            <Select
              // A stored system voice dates from when there was one to choose (until 11 Nov 2026): it reads as
              // "match my language" and is never shown by its raw id. The setting itself stays on disk.
              value={chosenNaturalVoice ?? CODEVALANCHE_VOICE_MATCH_LANGUAGE_VALUE}
              disabled={disabled}
              onValueChange={(value) =>
                change({ voiceURI: value === CODEVALANCHE_VOICE_MATCH_LANGUAGE_VALUE ? null : value })}
            >
              <SelectTrigger presentation="caption" size="default"
                aria-labelledby="codevalanche-voice-voice-heading"
                className="min-w-48 max-w-md shrink-0"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={CODEVALANCHE_VOICE_MATCH_LANGUAGE_VALUE}>
                  <span className="truncate">{settingsT("settings.voice.matchMyLanguage")}</span>
                </SelectItem>
                {input.voices.map((entry) => (
                  <SelectItem key={entry.voiceURI} value={entry.voiceURI}>
                    <span className="truncate">{naturalVoiceName(entry.voiceURI) ?? entry.name}</span>
                  </SelectItem>
                ))}
                {chosenNaturalVoice && !input.voices.some((entry) => entry.voiceURI === chosenNaturalVoice) ? (
                  // A natural voice chosen here before it was removed from this computer:
                  // still named, so the choice is visible and can be changed.
                  <SelectItem value={chosenNaturalVoice}>
                    <span className="truncate">{naturalVoiceName(chosenNaturalVoice)}</span>
                  </SelectItem>
                ) : null}
              </SelectContent>
            </Select>
          </div>
          <CodevalancheVoiceReplyPreferenceRows idPrefix="codevalanche-voice" settings={settings} disabled={disabled} onChange={change} />
          {input.naturalVoicePanel}
        </div>
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Advanced, collapsed                                                 */}
      {/* ------------------------------------------------------------------ */}
      {/* The native marker is hidden; the chevron is the same one the selects
          use, turning the same way, so "this opens" reads the same across the
          platform. */}
      <details
        data-testid="codevalanche-voice-advanced"
        className="group rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]"
      >
        <summary className="ui-hover-surface flex cursor-pointer list-none items-center justify-between gap-3 rounded-[var(--cv-radius-control)] px-4 py-3 text-platform-body font-semibold text-[var(--cv-fg)] [&::-webkit-details-marker]:hidden">
          {settingsT("settings.voice.advanced")}
          <ChevronDown
            aria-hidden
            className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)] cv-voice-advanced-chevron"
          />
        </summary>
        <div className="space-y-6 px-4 pb-4">
          {/* One engines list (V-8): catalog, installed and in-use in one place. */}
          <CodevalancheVoiceEngineList
            rows={rows}
            installedSummary={installedSummary}
            pendingModelIds={input.pendingModelIds}
            renderOffers={(row, isPending) => inventoryReadOnly ? null : renderEngineOffers(localEngineUnavailable
              ? { ...row, offers: row.offers.filter((offer) => offer.kind !== "install") } : row, isPending, input.onOffer, setPendingRemoval)}
            renderWithdrawnRemove={(row, isPending) => inventoryReadOnly ? null : renderWithdrawnEngineRemove(row, isPending, setPendingRemoval)}
          />

          <div className="flex min-w-0 flex-wrap items-center justify-between gap-4">
            <span id="codevalanche-voice-pause-heading" className="text-platform-caption text-[var(--cv-fg)]">
              {settingsT("settings.voice.pauseThatEndsYourTurn")}</span>
            <span className="flex min-w-0 max-w-full items-center gap-3">
              <Range
                data-testid="codevalanche-voice-pause"
                aria-labelledby="codevalanche-voice-pause-heading"
                min={CODEVALANCHE_VOICE_PAUSE_MIN_MS}
                max={CODEVALANCHE_VOICE_PAUSE_MAX_MS}
                step={100}
                value={settings.turnEndSilenceMs}
                disabled={disabled}
                onChange={(event) => change({ turnEndSilenceMs: Number(event.target.value) })}
                className="w-40 min-w-0 shrink accent-[var(--cv-accent)]"
              />
              <span className="min-w-[calc(var(--cv-u)*56)] shrink-0 whitespace-nowrap text-right text-platform-caption tabular-nums text-[var(--cv-fg-muted)]">
                {formatCodevalancheVoiceTurnEndSilence(settings.turnEndSilenceMs)}
              </span>
            </span>
          </div>

          {input.shortcut ? (
            <div className="space-y-2">
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-4">
                <span className="min-w-0">
                  <span
                    id="codevalanche-voice-shortcut-heading"
                    className="block text-platform-caption text-[var(--cv-fg)]"
                  >
                    {settingsT("settings.voice.voiceModeShortcut")}</span>
                  <span className="mt-1 block text-platform-caption text-[var(--cv-fg-muted)]">
                    {settingsT("settings.voice.voiceModeShortcutHint")}</span>
                </span>
                <span className="flex items-center gap-2">
                  <kbd
                    data-testid="codevalanche-voice-shortcut"
                    className="rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] px-2 py-1 text-platform-caption font-medium text-[var(--cv-fg)]"
                  >
                    {input.shortcut.label ?? settingsT("settings.voice.shortcutNone")}
                  </kbd>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="codevalanche-voice-shortcut-change"
                    onClick={() => {
                      setShortcutError(null)
                      setEditingShortcut(true)
                    }}
                  >
                    {settingsT("settings.voice.changeShortcut")}</Button>
                  {input.shortcut.customised ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        void saveShortcut(input.onShortcutReset())
                      }}
                    >
                      {settingsT("common.reset")}</Button>
                  ) : null}
                </span>
              </div>
              {editingShortcut ? (
                <div className="space-y-2">
                  <CodevalancheKeyboardShortcutRecorder
                    platform={input.shortcut.platform}
                    chord={input.shortcut.chord}
                    label={settingsT("settings.voice.pressNewShortcut")}
                    onCapture={(chord) => {
                      void saveShortcut(input.onShortcutChange(chord))
                    }}
                    onRejected={setShortcutError}
                    onCommit={() => setEditingShortcut(false)}
                    onCancel={() => setEditingShortcut(false)}
                  />
                </div>
              ) : null}
              {shortcutError ? (
                <p role="alert" className="text-platform-caption text-[var(--cv-danger)]">{shortcutError}</p>
              ) : null}
            </div>
          ) : null}

          <CodevalancheVoiceProviderSupport rows={providerRows} />
        </div>
      </details>

      <ConfirmDialog
        open={pendingRemoval !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemoval(null)
        }}
        title={settingsT("settings.voice.removeThisSpeechEngine")}
        objectName={pendingRemoval?.label ?? ""}
        description={settingsT("settings.voice.removeEngineDescription")}
        confirmLabel={settingsT("common.remove")}
        pendingLabel={settingsT("settings.common.removing")}
        isPending={pendingRemoval !== null && input.pendingModelIds.includes(pendingRemoval.modelId)}
        onConfirm={() => {
          if (!pendingRemoval || inventoryReadOnly) return
          input.onOffer("remove", pendingRemoval.modelId)
          setPendingRemoval(null)
        }}
        testId="codevalanche-voice-remove-confirm"
      />
    </section>
  )
}


export function CodevalancheVoiceEngineStatus({ statusLine, download }: {
  readonly statusLine: ReturnType<typeof describeCodevalancheVoiceStatusLine>
  readonly download?: { readonly label: string; readonly disabled: boolean; readonly onClick: () => void } | null
}) {
  return (
    <CodevalancheVoiceEngineStatusLine statusLine={statusLine}>
      {download ? (
        <Button
          type="button"
          size="sm"
          data-testid="codevalanche-voice-status-download"
          disabled={download.disabled}
          onClick={download.onClick}
        >
          <Download className="mr-2 size-[var(--cv-icon)]" />
          {download.label}
        </Button>
      ) : null}
    </CodevalancheVoiceEngineStatusLine>
  )
}

type VoicePreferenceRowsProps = {
  readonly idPrefix?: string
  readonly settings: CodevalancheDesktopVoiceSettings
  readonly disabled: boolean
  readonly onChange: (patch: Partial<CodevalancheDesktopVoiceSettings>) => void
}

export function CodevalancheDictationPreferenceRows({ idPrefix, settings, disabled, onChange: change }: VoicePreferenceRowsProps) {
  const generatedId = useId()
  const languageId = `${idPrefix ?? generatedId}-language-heading`
  const holdToRecordId = `${idPrefix ?? generatedId}-hold-to-record`
  const dictationLanguageOptions = describeCodevalancheVoiceDictationLanguageOptions()
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <span
          id={languageId}
          className="text-platform-caption font-semibold text-[var(--cv-fg)]"
        >
          {settingsT("settings.voice.languageYouSpeak")}</span>
        <Select
          value={resolveCodevalancheVoiceDictationLanguageChoice(settings.dictationLanguage)}
          disabled={disabled}
          onValueChange={(value) => change({ dictationLanguage: value, dictationLanguageChosen: true })}
        >
          <SelectTrigger presentation="caption" size="default"
            aria-labelledby={languageId}
            className="min-w-56 max-w-md shrink-0"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {dictationLanguageOptions.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                <span className="truncate">{option.label}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {/* Hold to record lives here, with one line saying what it does (owner,
          9 Nov 2026: unclear in the microphone's menu, which no longer has it). */}
      <div className="flex min-w-0 items-center justify-between gap-4">
        <span className="min-w-0">
          <span id={holdToRecordId} className="block text-platform-caption font-semibold text-[var(--cv-fg)]">
            {settingsT("settings.voice.holdToRecord")}</span>
          <span className="mt-1 block text-platform-caption text-[var(--cv-fg-secondary)]" data-testid="codevalanche-voice-hold-to-record-hint">
            {settingsT("settings.voice.holdToRecordHint")}</span>
        </span>
        <Switch
          data-testid="codevalanche-voice-hold-to-record"
          checked={settings.holdToRecord === true}
          disabled={disabled}
          aria-labelledby={holdToRecordId}
          onCheckedChange={(on) => change({ holdToRecord: on ? true : undefined })}
        />
      </div>
    </>
  )
}

export function CodevalancheVoiceReplyPreferenceRows({ idPrefix, settings, disabled, onChange: change }: VoicePreferenceRowsProps) {
  const generatedId = useId()
  const rateId = `${idPrefix ?? generatedId}-rate-heading`
  const interruptId = `${idPrefix ?? generatedId}-barge-in`
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-4 px-4 py-2">
        <span id={rateId} className="text-platform-caption text-[var(--cv-fg)]">
          {settingsT("settings.voice.speakingSpeed")}</span>
        <span className="flex min-w-0 max-w-full items-center gap-3">
          <Range
            data-testid="codevalanche-voice-rate"
            aria-labelledby={rateId}
            min={CODEVALANCHE_VOICE_RATE_MIN}
            max={CODEVALANCHE_VOICE_RATE_MAX}
            step={0.05}
            value={settings.speakingRate}
            disabled={disabled}
            onChange={(event) => change({ speakingRate: Number(event.target.value) })}
            className="w-40 min-w-0 shrink accent-[var(--cv-accent)]"
          />
          <span className="min-w-[calc(var(--cv-u)*56)] shrink-0 whitespace-nowrap text-right text-platform-caption tabular-nums text-[var(--cv-fg-muted)]">
            {formatCodevalancheVoiceSpeakingRate(settings.speakingRate)}
          </span>
        </span>
      </div>
      <div className="flex min-w-0 items-center justify-between gap-4 px-4 py-2">
        <span id={interruptId} className="text-platform-caption text-[var(--cv-fg)]">
          {settingsT("settings.voice.stopWhenInterrupted")}</span>
        <Switch
          data-testid="codevalanche-voice-barge-in"
          checked={settings.stopWhenInterrupted}
          disabled={disabled}
          aria-labelledby={interruptId}
          onCheckedChange={(stopWhenInterrupted) => change({ stopWhenInterrupted })}
        />
      </div>
    </>
  )
}
