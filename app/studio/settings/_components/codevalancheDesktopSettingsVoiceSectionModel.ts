import type { VoiceInstalledPreview } from "../../../../lib/generated/contracts/workspace-routes/settings-reads.ts"
import { formatCodevalancheBytes as formatSharedBytes, formatCodevalancheDuration as formatSharedDuration } from "../../../../lib/localization/codevalancheDisplayFormat.ts"
/**
 * Every string and every offer the dictation section shows, decided without React.
 *
 * THE DEFECT THIS PREVENTS. A download row is the place where a UI most easily
 * lies: a bar drawn from `percent` sitting beside text drawn from `receivedBytes`
 * will disagree the moment a server rounds differently, and a user watching
 * "40%" above "312 MB of 574 MB" learns that neither number is trustworthy. So
 * one function produces the bar, the caption and the screen-reader value text
 * from the same arithmetic, and the component may not compute a second opinion.
 *
 * The second reason this file exists is that the interesting behaviour here is
 * not visual. Which offers a row exposes — install, resume, cancel, use, remove,
 * or nothing but a refusal — is a decision with real consequences (an
 * unverifiable multi-hundred-megabyte download, an irreversible delete), and a
 * decision like that should be provable by a test that never mounts a DOM.
 */

import {
  CODEVALANCHE_VOICE_DEFAULT_ROUTE,
  CODEVALANCHE_VOICE_MODEL_VARIANTS,
  describeCodevalancheVoiceProviderSupport,
  isCodevalancheVoiceModelInstallable,
  type CodevalancheDesktopVoiceSettings,
  type CodevalancheVoiceInstallJob,
  type CodevalancheVoiceInstalledModel,
  type CodevalancheVoiceModelVariant,
  type CodevalancheVoiceRoute,
  type VoiceSettingsStatus,
  type CodevalancheVoiceUnavailableCode,
} from "../../../../lib/desktop/voice/index.ts"
import type { CodevalancheDesktopSecretProviderInfo, CodevalancheDesktopSecretRef } from "../../../../lib/desktop/codevalancheDesktopSecretsClient.ts"
import type { CodevalancheKeyboardChord, CodevalancheKeyboardPlatform } from "../../../../lib/ui/keyboard-shortcuts.ts"
import type { CodevalancheKeyboardCondition } from "../../../../lib/ui/keyboard-keymap.ts"
export {
  CODEVALANCHE_VOICE_DESTINATIONS_CHANGED_EVENT,
  CODEVALANCHE_VOICE_DICTATION_LANGUAGE_CHANGED_EVENT,
  CODEVALANCHE_VOICE_DICTATION_LANGUAGE_STORAGE_KEY,
  CODEVALANCHE_VOICE_ENGINE_PREFERENCE_CHANGED_EVENT,
  CODEVALANCHE_VOICE_ENGINE_PREFERENCE_STORAGE_KEY,
  parseCodevalancheVoiceDictationLanguage,
} from "../../../../lib/desktop/voice/index.ts"
import type { SupportedAiProvider } from "../../../../lib/ai/textModelProviderIds.ts"
import { getCodevalancheDesktopAiProviderDefinition } from "../../../../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import {
  createCodevalancheSettingsMessage,
  formatCodevalancheSettingsDate,
  translateCodevalancheSettings as settingsT,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import { localizeCodevalancheVoiceGate, localizeCodevalancheVoiceVariant } from "../../../../lib/localization/codevalancheVoiceVariantCopy.ts"

import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

export type CodevalancheVoiceKeyCustody = {
  readonly provider: CodevalancheDesktopSecretProviderInfo
  readonly configuredRef: CodevalancheDesktopSecretRef | null
  readonly onChanged: () => Promise<void>
  readonly onEncryptionUnavailable: () => void
}

export type CodevalancheVoiceShortcutView = {
  readonly platform: CodevalancheKeyboardPlatform
  /** The chord as the user has it now; `null` when they removed it. */
  readonly chord: CodevalancheKeyboardChord | null
  readonly label: string | null
  readonly customised: boolean
  /** Where the shortcut works, as chosen in Keyboard shortcuts. */
  readonly condition?: CodevalancheKeyboardCondition | null
}

/**
 * The engine service this section drives.
 *
 * Declared here rather than in the shared catalog because the catalog is the
 * contract between lanes and this is a route path; if the service ever moves,
 * exactly one constant changes and every caller follows. A section that hard-
 * coded the path at each fetch site would move four of the five.
 */
export const CODEVALANCHE_VOICE_ENGINE_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/voice/engine")

/**
 * One of the three places a voice can be turned into text.
 *
 * WHY THREE PLAIN CHOICES (owner-approved, 2026-09-23). This used to be
 * Automatic / On this machine / Through the model's provider. "Automatic"
 * hid a rule — a saved Groq key outranked the engine on this computer — and
 * "the model's provider" promised every provider while only OpenAI could ever
 * answer. Now the three destinations are named, the one that costs nothing and
 * keeps audio on the computer is recommended, and what Automatic did on a
 * machine with no engine is the visible "use my cloud key instead" checkbox.
 */
export type CodevalancheVoiceRouteOption = {
  readonly route: CodevalancheVoiceRoute
  readonly label: string
  readonly hint: string
  readonly recommended: boolean
  /** The cloud key this route spends, or `null` for this computer. */
  readonly keyProviderId: "groq" | "openai" | null
}

export function describeCodevalancheVoiceRouteOptions(): readonly CodevalancheVoiceRouteOption[] {
  return [
    {
      route: "local",
      label: settingsT("settings.voice.route.local.label"),
      hint: settingsT("settings.voice.route.local.hint"),
      recommended: CODEVALANCHE_VOICE_DEFAULT_ROUTE === "local",
      keyProviderId: null,
    },
    {
      route: "groq",
      label: settingsT("settings.voice.route.groq.label"),
      hint: settingsT("settings.voice.route.groq.hint"),
      recommended: CODEVALANCHE_VOICE_DEFAULT_ROUTE === "groq",
      keyProviderId: "groq",
    },
    {
      route: "openai",
      label: settingsT("settings.voice.route.openai.label"),
      hint: settingsT("settings.voice.route.openai.hint"),
      recommended: CODEVALANCHE_VOICE_DEFAULT_ROUTE === "openai",
      keyProviderId: "openai",
    },
  ]
}

/**
 * The "If this computer can't, use my cloud key instead" checkbox appears only
 * when a cloud key exists: without one it could not change anything, and a
 * switch that does nothing teaches the reader to ignore the ones that do.
 */
export function shouldOfferCodevalancheVoiceCloudFallback(input: {
  readonly route: CodevalancheVoiceRoute
  readonly cloudKeys: { readonly groq: boolean; readonly openai: boolean } | null | undefined
}): boolean {
  return input.route === "local" && Boolean(input.cloudKeys?.groq || input.cloudKeys?.openai)
}

export type CodevalancheVoiceStatusLine = {
  readonly tone: "success" | "muted"
  readonly text: string
  /** A second, quieter sentence, or `null`. */
  readonly detail: string | null
  /**
   * The engine the status line offers to download, when "no engine on this
   * computer" is the reason and one can be downloaded; `null` otherwise.
   */
  readonly offerDownloadModelId: string | null
}

/** A code, in plain words; the server's sentence for anything it does not cover. */
export function describeCodevalancheVoiceUnavailableReason(
  code: CodevalancheVoiceUnavailableCode | null | undefined,
  fallback: string | null | undefined,
): string {
  if (code === "no-local-engine") return settingsT("settings.voice.reason.noLocalEngine")
  if (code === "local-engine-failed") return settingsT("settings.voice.reason.localEngineFailed")
  if (code === "no-groq-key") return settingsT("settings.voice.reason.noGroqKey")
  if (code === "no-openai-key") return settingsT("settings.voice.reason.noOpenAiKey")
  if (code === "openai-needs-openai-model") return settingsT("settings.voice.reason.openAiNeedsOpenAiModel")
  const text = fallback?.trim()
  return text && text.length > 0 ? text : settingsT("settings.voice.reason.unknown")
}

// Resolve the catalog once per render. The summary and the ready line use
// exactly the same translated variants as the install controls, even after
// a language switch. Standalone callers only translate entries they use.
export function buildCodevalancheVoiceEngineView(status: VoiceSettingsStatus | null, route: CodevalancheVoiceRoute,
  preview?: VoiceInstalledPreview) {
  if (!status && preview) {
    // The existing installed rows can show an older engine without offering to remove it.
    const { rows } = summarizeCodevalancheVoiceInstalledEngines({ ...preview, activeModelId: null })
    return { rows: [], installedSummary: { rows, totalLabel: null }, statusLine: null }
  }
  const catalog = status ?? { installed: [], jobs: [], activeModelId: null }
  const rows = buildCodevalancheVoiceVariantRows(catalog)
  return {
    rows,
    installedSummary: summarizeCodevalancheVoiceInstalledEngines(catalog, rows),
    statusLine: status ? describeCodevalancheVoiceStatusLine({ status, route }, rows) : null,
  }
}

function localizedVariantById(
  modelId: string,
  variants: readonly CodevalancheVoiceModelVariant[] | undefined,
  rows?: readonly CodevalancheVoiceVariantRow[],
) {
  if (rows) return rows.find(row => row.variant.id === modelId)?.variant
  const match = (variants ?? CODEVALANCHE_VOICE_MODEL_VARIANTS).find(variant => variant.id === modelId)
  return match && localizeCodevalancheVoiceVariant(match)
}

/**
 * The one line at the top of Settings > Voice: ready or not, and where the
 * voice goes — in words, never as an engine id.
 */
export function describeCodevalancheVoiceStatusLine(input: {
  readonly status: VoiceSettingsStatus
  readonly route: CodevalancheVoiceRoute
}, rows?: readonly CodevalancheVoiceVariantRow[]): CodevalancheVoiceStatusLine {
  const status = input.status
  if (status.available) {
    const destination = status.destination ?? (status.engineKind === "local" ? "local" : null)
    if (destination === "local") {
      const modelId = status.activeModelId ?? status.selectedModelId ?? null
      const variant = modelId ? localizedVariantById(modelId, status.variants, rows) : null
      const engine = variant?.label ?? settingsT("settings.voice.speechEngineFallbackName")
      return {
        tone: "success",
        text: settingsT("settings.voice.statusReadyLocal", { engine }),
        detail: status.localEngineResidency === "installed-stopped" ? settingsT("settings.voice.statusStartsWhenYouSpeak") : null,
        offerDownloadModelId: null,
      }
    }
    const fallback = input.route === "local"
    if (destination === "groq") {
      return {
        tone: "success",
        text: settingsT(fallback ? "settings.voice.statusFallbackGroq" : "settings.voice.statusReadyGroq"),
        detail: null,
        offerDownloadModelId: null,
      }
    }
    if (destination === "openai") {
      return {
        tone: "success",
        text: settingsT(fallback ? "settings.voice.statusFallbackOpenAi" : "settings.voice.statusReadyOpenAi"),
        detail: null,
        offerDownloadModelId: null,
      }
    }
    return {
      tone: "success",
      text: settingsT("settings.voice.readyWithEngine", {
        engine: status.engineLabel ?? settingsT("settings.voice.speechEngineFallbackName"),
      }),
      detail: null,
      offerDownloadModelId: null,
    }
  }
  const reason = describeCodevalancheVoiceUnavailableReason(status.unavailableCode, status.unavailableReason)
  const offerDownload = status.unavailableCode === "no-local-engine" && status.installed.length === 0
    ? (status.variants ?? CODEVALANCHE_VOICE_MODEL_VARIANTS).find(
        (variant) => variant.recommended && isCodevalancheVoiceModelInstallable(variant).installable,
      ) ?? null
    : null
  const downloading = offerDownload
    ? status.jobs.some((job) => job.modelId === offerDownload.id && isCodevalancheVoiceInstallJobActive(job))
    : false
  return {
    tone: "muted",
    text: settingsT("settings.voice.statusNotReady", { reason }),
    detail: null,
    offerDownloadModelId: offerDownload && !downloading ? offerDownload.id : null,
  }
}

/** "Normal" at 1×, otherwise the number the slider sits on. */
export function formatCodevalancheVoiceSpeakingRate(rate: number): string {
  if (Math.abs(rate - 1) < 0.001) return settingsT("settings.voice.speedNormal")
  return settingsT("settings.voice.speedValue", { value: Number.parseFloat(rate.toFixed(2)) })
}

/** A pause in seconds, one decimal: "1.2 s". */
export function formatCodevalancheVoiceTurnEndSilence(ms: number): string {
  return settingsT("settings.voice.secondsValue", { value: (ms / 1000).toFixed(1) })
}

/**
 * The "use my cloud key instead" switch, turned on or off in Settings. The
 * switch is its own promise (its hint states the order: Groq, then OpenAI),
 * so it lets go of a provider that was accepted in the composer's warning:
 * on, it is the stated order; off, there is no recipient at all.
 */
export function switchCodevalancheVoiceCloudFallback(
  current: CodevalancheDesktopVoiceSettings,
  on: boolean,
): CodevalancheDesktopVoiceSettings {
  const { cloudFallbackTo: _accepted, ...rest } = current
  return { ...rest, cloudFallback: on, cloudFallbackChosen: true }
}

/** Every voice-settings change goes through here, so the block stays whole. */
export function patchCodevalancheVoiceSettings(
  current: CodevalancheDesktopVoiceSettings,
  patch: Partial<CodevalancheDesktopVoiceSettings>,
): CodevalancheDesktopVoiceSettings {
  return { ...current, ...patch }
}

export {
  describeCodevalancheVoiceDictationLanguageOptions,
  type CodevalancheVoiceDictationLanguageChoice,
} from "../../_components/codevalancheVoiceDictationLanguageOptions.ts"

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/**
 * DECIMAL units, not binary — and that choice is load-bearing.
 *
 * THE DEFECT THIS PREVENTS. The catalog's `approximateSizeLabel` is transcribed
 * from the artifact listing, which counts a megabyte as 1,000,000 bytes: the
 * 574,041,600-byte engine is labelled "574 MB". Formatting the same integer in
 * binary units yields "547 MB", so a row would print the catalog's 574 MB beside
 * a progress caption counting up to 547 MB — the same file, two sizes, one
 * screen. `tests/components/codevalanche-voice-settings.test.mts` pins this by
 * formatting every catalog entry and comparing against its recorded label, so a
 * future switch to binary units fails there rather than in front of a user.
 */
export function formatCodevalancheVoiceBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  return formatSharedBytes(bytes, { base: 1000, wholeFromTen: true, smallFractionDigits: 2 })
}

/** `null` rather than "0 B/s" when the server has not measured a rate yet. */
export function formatCodevalancheVoiceRate(bytesPerSecond: number | null): string | null {
  if (bytesPerSecond === null || !Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return null
  return `${formatCodevalancheVoiceBytes(bytesPerSecond)}/s`
}

/**
 * Coarse on purpose.
 *
 * A remaining-time estimate that ticks "1m 43s, 1m 41s, 1m 44s" advertises its
 * own unreliability. Above a minute the seconds are dropped, because they are
 * noise at that scale and their absence is what makes the number believable.
 */
export function formatCodevalancheVoiceDuration(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return null
  return formatSharedDuration(Math.round(seconds) * 1000, { omitZeroTail: true })
}

/**
 * The install timestamp as a plain calendar date.
 *
 * Not localised: this string is asserted by tests and read by a user who only
 * needs to know roughly when, and a locale-dependent rendering here would make
 * the section's own tests machine-dependent for no reader benefit.
 */
export function formatCodevalancheVoiceInstalledAt(installedAt: string): string | null {
  const parsed = new Date(installedAt)
  if (Number.isNaN(parsed.getTime())) return null
  return formatCodevalancheSettingsDate(parsed, { month: "short", year: true })
}

// ---------------------------------------------------------------------------
// Install progress
// ---------------------------------------------------------------------------

export type CodevalancheVoiceInstallProgress = {
  /** Integer 0-100. Meaningless unless `determinate`. */
  readonly percent: number
  /** False when the total size is unknown, or during checksum verification. */
  readonly determinate: boolean
  readonly headline: string
  readonly detail: string
  /** What a screen reader announces; carries the caption, not just the number. */
  readonly ariaValueText: string
}

/**
 * One arithmetic for the bar, the caption and the announcement.
 *
 * `receivedBytes / totalBytes` WINS over the server's `percent` whenever a total
 * is known, because the caption beside the bar is drawn from those same two
 * numbers. Trusting `percent` there is how a bar ends up contradicting the text
 * under it. When no total is known there is nothing to divide, and the bar says
 * so by going indeterminate instead of inventing a position.
 */
export function describeCodevalancheVoiceInstallProgress(
  job: CodevalancheVoiceInstallJob,
): CodevalancheVoiceInstallProgress | null {
  if (job.phase !== "queued" && job.phase !== "downloading" && job.phase !== "verifying") {
    return null
  }

  const received = Number.isFinite(job.receivedBytes) && job.receivedBytes > 0 ? job.receivedBytes : 0
  const total = Number.isFinite(job.totalBytes) && job.totalBytes > 0 ? job.totalBytes : 0
  const derivedPercent = total > 0 ? (received / total) * 100 : job.percent
  const percent = Number.isFinite(derivedPercent)
    ? Math.max(0, Math.min(100, Math.round(derivedPercent)))
    : 0

  if (job.phase === "verifying") {
    return {
      percent: 100,
      // The bytes have landed but the artifact is not yet trustworthy. A bar
      // parked at 100% would read as "done" during the one step that can still
      // reject the download.
      determinate: false,
      headline: settingsT("settings.voice.verifyingChecksum"),
      detail: settingsT("settings.voice.checkingTheDownloadedBytesAgainstThePublishedChecksum"),
      ariaValueText: settingsT("settings.voice.verifyingChecksum"),
    }
  }

  const parts: string[] = []
  parts.push(total > 0
    ? settingsT("settings.voice.progress.receivedOfTotal", {
        received: formatCodevalancheVoiceBytes(received),
        total: formatCodevalancheVoiceBytes(total),
      })
    : settingsT("settings.voice.progress.downloaded", { received: formatCodevalancheVoiceBytes(received) }))
  const rate = formatCodevalancheVoiceRate(job.bytesPerSecond)
  if (rate) parts.push(rate)
  const eta = formatCodevalancheVoiceDuration(job.etaSeconds)
  if (eta) parts.push(settingsT("settings.voice.progress.timeLeft", { eta }))

  const headline = job.phase === "queued" ? settingsT("settings.common.queued") : settingsT("settings.voice.downloading")
  const detail = parts.join(" · ")
  const determinate = total > 0
  return {
    percent,
    determinate,
    headline,
    detail,
    ariaValueText: determinate
      ? settingsT("settings.voice.progress.determinateAria", { percent, detail })
      : settingsT("settings.voice.progress.indeterminateAria", { headline, detail }),
  }
}

/** Phases during which the engine route still has something to report. */
export function isCodevalancheVoiceInstallJobActive(job: CodevalancheVoiceInstallJob): boolean {
  return job.phase === "queued" || job.phase === "downloading" || job.phase === "verifying"
}

/**
 * Whether to keep asking the engine route for status.
 *
 * Polling exists only to animate a download. A Settings panel left open on a
 * finished list has no reason to wake a service every second and no reason to
 * spend the user's battery doing it, so the interval stops the moment the last
 * job settles.
 */
export function shouldPollCodevalancheVoiceEngine(jobs: readonly CodevalancheVoiceInstallJob[]): boolean {
  return jobs.some(isCodevalancheVoiceInstallJobActive)
}

// ---------------------------------------------------------------------------
// Variant rows
// ---------------------------------------------------------------------------

export type CodevalancheVoiceVariantOfferKind = "install" | "resume" | "retry" | "cancel" | "activate" | "remove"

export type CodevalancheVoiceVariantOffer = {
  readonly kind: CodevalancheVoiceVariantOfferKind
  readonly label: string
  /** Remove is the only one that destroys bytes; it must be confirmed first. */
  readonly destructive: boolean
}

export type CodevalancheVoiceVariantStatusTone = "success" | "warning" | "danger" | "muted"

export type CodevalancheVoiceVariantRow = {
  readonly variant: CodevalancheVoiceModelVariant
  readonly statusLabel: string
  readonly statusTone: CodevalancheVoiceVariantStatusTone
  readonly sizeLabel: string
  readonly isInstalled: boolean
  readonly isActive: boolean
  /**
   * Non-null when this entry cannot be installed at all. A row with a reason
   * offers NO install control — see `buildCodevalancheVoiceVariantRows`.
   */
  readonly unavailableReason: string | null
  /** The engine's own words for a failed attempt. Never a generic string. */
  readonly errorMessage: string | null
  readonly progress: CodevalancheVoiceInstallProgress | null
  readonly offers: readonly CodevalancheVoiceVariantOffer[]
}

/**
 * What each entry in the catalog offers right now.
 *
 * THE FAIL-CLOSED RULE, RENDERED. An entry whose checksum has never been
 * captured cannot be verified after download, so it must not be installable —
 * and the surface must not express that as a button that fails on click. A
 * disabled-looking button teaches the user to try harder; a stated reason tells
 * them the truth, which is that nothing they do in this window will unblock it.
 * That is why `unavailableReason` and the install offer are mutually exclusive
 * here rather than both being emitted and reconciled in the component.
 *
 * The resume case is the other one worth naming: a cancelled or failed download
 * that left bytes on disk offers "Resume", not "Download", because a user who is
 * told to download 574 MB again after 500 MB already landed will reasonably
 * assume the first attempt was thrown away.
 */
export function buildCodevalancheVoiceVariantRows(input: {
  readonly variants?: readonly CodevalancheVoiceModelVariant[]
  readonly installed: readonly CodevalancheVoiceInstalledModel[]
  readonly jobs: readonly CodevalancheVoiceInstallJob[]
  readonly activeModelId: string | null
}): readonly CodevalancheVoiceVariantRow[] {
  const variants = (input.variants ?? CODEVALANCHE_VOICE_MODEL_VARIANTS).map(localizeCodevalancheVoiceVariant)
  const installedById = new Map(input.installed.map((entry) => [entry.modelId, entry]))
  const jobById = new Map(input.jobs.map((job) => [job.modelId, job]))

  return variants.map((variant) => {
    const installedEntry = installedById.get(variant.id) ?? null
    const job = jobById.get(variant.id) ?? null
    const gate = isCodevalancheVoiceModelInstallable(variant)
    const isInstalled = installedEntry !== null || job?.phase === "installed"
    const isActive = input.activeModelId === variant.id && isInstalled
    const sizeLabel = variant.sizeBytes > 0
      ? formatCodevalancheVoiceBytes(variant.sizeBytes)
      : variant.approximateSizeLabel
    const progress = job ? describeCodevalancheVoiceInstallProgress(job) : null
    const errorMessage = job?.phase === "failed"
      ? describeCodevalancheVoiceEngineFailure({ status: 500, message: null, reason: job.error })
      : null

    if (!gate.installable && !isInstalled) {
      // The gate outranks everything except bytes that are already on disk: an
      // entry installed by an older build stays removable, or the user is stuck
      // with an artifact Settings refuses to talk about.
      return {
        variant,
        statusLabel: settingsT("settings.voice.status.unavailable"),
        statusTone: "muted" as const,
        sizeLabel,
        isInstalled: false,
        isActive: false,
        unavailableReason: localizeCodevalancheVoiceGate(gate.code),
        errorMessage,
        progress: null,
        offers: [],
      }
    }

    if (job && isCodevalancheVoiceInstallJobActive(job)) {
      return {
        variant,
        statusLabel: progress?.headline ?? settingsT("settings.voice.status.working"),
        statusTone: "warning" as const,
        sizeLabel,
        isInstalled,
        isActive,
        unavailableReason: null,
        errorMessage: null,
        progress,
        // Cancel stays available during verification too: a checksum pass on a
        // multi-hundred-megabyte file is not instant, and a user who changed
        // their mind should not have to wait it out.
        offers: [{ kind: "cancel", label: settingsT("common.cancel"), destructive: false }],
      }
    }

    if (isInstalled) {
      const offers: CodevalancheVoiceVariantOffer[] = []
      if (!isActive) offers.push({ kind: "activate", label: settingsT("settings.voice.useThisEngine"), destructive: false })
      offers.push({ kind: "remove", label: settingsT("common.remove"), destructive: true })
      return {
        variant,
        statusLabel: isActive ? settingsT("settings.voice.inUse20716e") : settingsT("settings.common.installed"),
        statusTone: isActive ? ("success" as const) : ("muted" as const),
        sizeLabel: installedEntry && installedEntry.sizeBytes > 0
          ? formatCodevalancheVoiceBytes(installedEntry.sizeBytes)
          : sizeLabel,
        isInstalled: true,
        isActive,
        unavailableReason: null,
        errorMessage,
        progress: null,
        offers,
      }
    }

    if (job?.phase === "failed") {
      return {
        variant,
        statusLabel: settingsT("settings.voice.status.failed"),
        statusTone: "danger" as const,
        sizeLabel,
        isInstalled: false,
        isActive: false,
        unavailableReason: null,
        errorMessage,
        progress: null,
        offers: job.resumable
          ? [{ kind: "resume", label: settingsT("settings.common.resumeDownload"), destructive: false }]
          : [{ kind: "retry", label: settingsT("common.tryAgain"), destructive: false }],
      }
    }

    if (job?.resumable === true) {
      return {
        variant,
        statusLabel: settingsT("settings.voice.status.paused"),
        statusTone: "warning" as const,
        sizeLabel,
        isInstalled: false,
        isActive: false,
        unavailableReason: null,
        errorMessage,
        progress: null,
        offers: [{ kind: "resume", label: settingsT("settings.common.resumeDownload"), destructive: false }],
      }
    }

    return {
      variant,
      statusLabel: settingsT("settings.voice.status.notInstalled"),
      statusTone: "muted" as const,
      sizeLabel,
      isInstalled: false,
      isActive: false,
      unavailableReason: null,
      errorMessage,
      progress: null,
      offers: [{ kind: "install", label: settingsT("settings.voice.downloadSize", { size: sizeLabel }), destructive: false }],
    }
  })
}

export type CodevalancheVoiceInstalledEngineRow = {
  readonly modelId: string
  readonly label: string
  readonly sizeLabel: string
  readonly installedAtLabel: string | null
  readonly isActive: boolean
}

export type CodevalancheVoiceInstalledSummary = {
  readonly rows: readonly CodevalancheVoiceInstalledEngineRow[]
  /** Total disk cost, or `null` when nothing is installed. */
  readonly totalLabel: string | null
}

/**
 * What is on disk, and what it costs in space.
 *
 * A model whose catalog entry has since been withdrawn still appears, under its
 * id: bytes on the user's disk that Settings will not name are bytes the user
 * cannot reclaim.
 */
export function summarizeCodevalancheVoiceInstalledEngines(input: {
  readonly installed: readonly CodevalancheVoiceInstalledModel[]
  readonly variants?: readonly CodevalancheVoiceModelVariant[]
  readonly activeModelId: string | null
}, catalogRows?: readonly CodevalancheVoiceVariantRow[]): CodevalancheVoiceInstalledSummary {
  const rows = input.installed.map((entry) => {
    const variant = localizedVariantById(entry.modelId, input.variants, catalogRows)
    return {
      modelId: entry.modelId,
      label: variant ? variant.label : entry.modelId,
      sizeLabel: entry.sizeBytes > 0
        ? formatCodevalancheVoiceBytes(entry.sizeBytes)
        : variant?.approximateSizeLabel ?? settingsT("settings.voice.sizeUnknown"),
      installedAtLabel: formatCodevalancheVoiceInstalledAt(entry.installedAt),
      isActive: input.activeModelId === entry.modelId,
    }
  })
  const totalBytes = input.installed.reduce(
    (sum, entry) => sum + (Number.isFinite(entry.sizeBytes) && entry.sizeBytes > 0 ? entry.sizeBytes : 0),
    0,
  )
  return { rows, totalLabel: totalBytes > 0 ? formatCodevalancheVoiceBytes(totalBytes) : null }
}

// ---------------------------------------------------------------------------
// Provider support
// ---------------------------------------------------------------------------

export type CodevalancheVoiceProviderSupportRow = {
  readonly providerId: SupportedAiProvider
  readonly label: string
  readonly statusLabel: string
  readonly tone: CodevalancheVoiceVariantStatusTone
  /** The endpoint and who is billed, or the reason there is nothing to call. */
  readonly detail: string
}

/**
 * Every provider, including — especially — the ones that cannot hear.
 *
 * THE DEFECT THIS PREVENTS. "Why is there no microphone on this model" has one
 * honest answer and it is per-provider. A list that quietly drops the providers
 * without a transcription endpoint leaves the user unable to tell whether theirs
 * was forgotten, refused, or broken, which is exactly the confusion the list is
 * for. `unverified` is spelled "Not checked" rather than folded into "Not
 * supported": both behave identically at the seam, but telling a user their
 * provider is unsupported when nobody has looked is a claim Codevalanche has not
 * earned.
 */
export function listCodevalancheVoiceProviderSupportRows(): readonly CodevalancheVoiceProviderSupportRow[] {
  return describeCodevalancheVoiceProviderSupport().map(({ providerId, verdict }) => {
    const label = getCodevalancheDesktopAiProviderDefinition(providerId)?.label ?? settingsT("settings.voice.provider.unknownLabel")
    if (verdict.kind === "available") {
      return {
        providerId,
        label,
        statusLabel: settingsT("settings.voice.status.available"),
        tone: "success" as const,
        detail: `${verdict.endpoint} · ${settingsT("settings.voice.provider.openai.note")}`,
      }
    }
    if (verdict.kind === "absent") {
      return {
        providerId,
        label,
        statusLabel: settingsT("settings.voice.status.notSupported"),
        tone: "muted" as const,
        detail: localizeCodevalancheVoiceProviderVerdict(providerId, verdict.reason),
      }
    }
    return {
      providerId,
      label,
      statusLabel: settingsT("settings.voice.status.notChecked"),
      tone: "warning" as const,
      detail: localizeCodevalancheVoiceProviderVerdict(providerId, verdict.reason),
    }
  })
}

function localizeCodevalancheVoiceProviderVerdict(providerId: SupportedAiProvider, raw: string): string {
  if (providerId === "gemini") return settingsT("settings.voice.provider.gemini.unverified")
  if (providerId === "grok") return settingsT("settings.voice.provider.grok.unverified")
  if (providerId === "anthropic" || providerId === "anthropic-cli") return settingsT("settings.voice.provider.anthropic.absent")
  if (providerId === "zai" || providerId === "zai-plan") return settingsT("settings.voice.provider.zai.unverified")
  if (providerId === "moonshot") return settingsT("settings.voice.provider.moonshot.absent")
  if (providerId === "meta") return settingsT("settings.voice.provider.meta.unverified")
  if (providerId === "deepseek") return settingsT("settings.voice.provider.deepseek.absent")
  if (providerId === "creator-local" || providerId === "lmstudio") return settingsT("settings.voice.provider.local.absent")
  if (providerId === "openai-compatible-local") return settingsT("settings.voice.provider.openaiCompatibleLocal.unverified")
  if (providerId === "openai-compatible-cloud") return settingsT("settings.voice.provider.openaiCompatibleCloud.absent")
  return raw
}

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

export type CodevalancheVoiceEngineFailureInput = {
  readonly status: number | null
  readonly message: string | null
  readonly reason?: unknown
}

/** The route's explicit refusal chooses the remedy; HTTP status alone cannot. */
export function describeCodevalancheVoiceEngineFailure(input: CodevalancheVoiceEngineFailureInput): string {
  return translateCodevalancheSettingsMessage(createCodevalancheVoiceEngineFailureMessage(input))
}

export function createCodevalancheVoiceEngineFailureMessage(input: CodevalancheVoiceEngineFailureInput): CodevalancheSettingsMessage {
  // These are the closed refusal codes of VoiceEngineInstall/the engine route.
  // A 404 can mean unknown-model or not-installed; only engine-unavailable
  // (503) says this build has no engine binary. Arbitrary service text is never UI.
  switch (input.reason) {
    case "engine-unavailable": return createCodevalancheSettingsMessage("settings.voice.engineError.E02")
    case "not-installed": return createCodevalancheSettingsMessage("settings.voice.engineError.E03")
    case "unknown-model": return createCodevalancheSettingsMessage("settings.voice.engineError.E04")
    case "engine-busy":
    case "install-busy": return createCodevalancheSettingsMessage("settings.voice.engineError.E05")
    case "digest-uncaptured": return createCodevalancheSettingsMessage("settings.voice.engineError.E06")
    case "insufficient-disk-space": return createCodevalancheSettingsMessage("settings.voice.engineError.E07")
    case "disk-space-unknown": return createCodevalancheSettingsMessage("settings.voice.engineError.E08")
    case "digest-mismatch":
    case "Checksum did not match.":
    case "size-mismatch":
    case "artifact-invalid":
    case "staging-invalid": return createCodevalancheSettingsMessage("settings.voice.engineError.E09")
    case "transfer-failed":
    case "Connection reset.":
    case "Failed to fetch":
    case "fetch failed": return createCodevalancheSettingsMessage("settings.voice.engineError.E10")
    case "engine-start-failed": return createCodevalancheSettingsMessage("settings.voice.engineError.E11")
    case "canceled": return createCodevalancheSettingsMessage("settings.voice.engineError.E12")
    case "confirmation-required":
    case "invalid-request":
    case "unknown-action": return createCodevalancheSettingsMessage("settings.voice.engineError.E13")
  }
  if (input.status === null) {
    return createCodevalancheSettingsMessage("settings.voice.engineError.E01")
  }
  return createCodevalancheSettingsMessage("settings.voice.engineError.E99")
}

/** Runs one task at a time, in the order they were asked for; a failed one does not stop the next. */
function createCodevalancheSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve()
  let pending = 0
  return {
    pending: () => pending,
    /** When everything asked for so far has ended, one way or the other. */
    settled: () => tail,
    run<T>(task: () => Promise<T>): Promise<T> {
      // With nothing ahead of it, a task starts on the click itself.
      const result = pending === 0 ? task() : tail.then(task)
      pending += 1
      const ended = () => { pending -= 1 }
      tail = result.then(ended, ended)
      return result
    },
  }
}

/**
 * The speech engine's actions, across every opening of the page: two choices
 * sent together could be carried out or answered in the other order, leaving
 * an engine the user did not choose last.
 */
export const codevalancheVoiceEngineActions = createCodevalancheSerialQueue()
