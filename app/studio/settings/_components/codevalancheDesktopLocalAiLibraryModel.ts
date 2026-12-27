/**
 * Local Models, Astra 91: what each row of "Your models" says and offers, as
 * pure functions over what the engine and the job service report. Approved
 * mockup: docs/mockups/modele-locale/.
 *
 * One row per model, one primary button at most, and a control that cannot be
 * used is not drawn. Lifecycle facts still come from
 * `resolveCodevalancheDesktopLocalAiRowRuntimeControls`; this file only turns
 * them into the row's words and its single action.
 */

import type { CodevalancheSettingsTranslationKey } from "../../../../lib/localization/codevalancheSettingsLocaleKeys.ts"
import { modelFit } from "../../../../lib/desktop/local-models/index.ts"
import {
  extractCodevalancheDesktopLocalAiDownloadingModels,
  extractCodevalancheDesktopLocalAiInstalledModels,
  isCodevalancheDesktopLocalAiImportedModel,
} from "./codevalancheDesktopLocalAiSectionHelpers.ts"
import type {
  CodevalancheDesktopLocalAiClientAction,
  CodevalancheDesktopLocalAiCompatibilityClient,
  CodevalancheDesktopLocalAiHardwareClient,
  CodevalancheDesktopLocalAiInstallJobClient,
} from "../../../../lib/ui/settings/codevalancheDesktopLocalAiSectionContracts.ts"
import type { CodevalancheDesktopLocalAiRowRuntimeControls } from "./codevalancheDesktopLocalAiRowRuntimeControls.ts"

type CodevalancheLocalAiMessage = {
  readonly key: CodevalancheSettingsTranslationKey
  readonly values?: Readonly<Record<string, string | number>>
}

export type CodevalancheLocalAiRowTone = "running" | "ready" | "working" | "attention" | "muted"

type CodevalancheLocalAiRowPrimary = {
  readonly action: CodevalancheDesktopLocalAiClientAction
  readonly label: CodevalancheSettingsTranslationKey
  /** Visual weight: a Start or Download is the main thing to do; a Stop is not. */
  readonly emphasis: "primary" | "secondary"
}

export type CodevalancheLocalAiRowPresentation = {
  readonly state: CodevalancheLocalAiMessage
  readonly tone: CodevalancheLocalAiRowTone
  readonly primary: CodevalancheLocalAiRowPrimary | null
  /** Pending: the primary is shown working and does not take a second click. */
  readonly primaryPending: boolean
  readonly menu: {
    readonly useForNewConversations: boolean
    readonly showInFolder: boolean
    readonly remove: boolean
    readonly update: boolean
    readonly cancelDownload: boolean
  }
}

/** The use a model is good for, in plain words. */
export function resolveCodevalancheLocalAiUseKey(model: {
  readonly role: string
  readonly emitsReasoningChannel?: boolean
}): CodevalancheSettingsTranslationKey {
  if (model.role === "coder") return "settings.localModels.library.useCode"
  if (model.role === "quick") return "settings.localModels.library.useQuick"
  if (model.role !== "product" && model.emitsReasoningChannel) return "settings.localModels.library.useThinks"
  return "settings.localModels.library.useWriting"
}

// Sizing advice only. Without a priced context the existing estimator
// can rule out a fit, never promise that a model will load. Starting a model
// first closes the loaded one, so the video memory it holds counts as free.
export function localAiMemoryPressure(
  model: { modelId: string; gguf?: { sizeBytes: number } },
  hardware: CodevalancheDesktopLocalAiHardwareClient | null,
  loadedModelVramBytes = 0,
): boolean {
  const verdict = hardware?.agentModels?.find(entry => entry.modelId === model.modelId)?.verdict
  if (verdict === "too_large" || verdict === "insufficient") return true
  const free = hardware?.availableRamBytes
  if (!hardware || free == null || !Number.isSafeInteger(free) || free < 0) return false
  return modelFit.estimateCodevalancheDesktopLocalAiFit({
    sizeBytes: model.gguf?.sizeBytes ?? 0,
    fingerprint: {
      totalRamBytes: hardware.totalRamBytes ?? "unknown",
      availableRamBytes: free,
      maxVramBytes: hardware.totalVramBytes ?? "unknown",
      availableVramBytes: hardware.availableVramBytes == null ? null : hardware.availableVramBytes + loadedModelVramBytes,
      gpuProbeStatus: hardware.gpuProbeStatus === "observed" ? "observed" : "not_probed",
      hasUnreadableVram: hardware.gpuVramUnderReportedByWindows === true,
    },
  }) === "willNotFit"
}

type JobLike = {
  readonly status: "queued" | "running" | "paused" | "failed" | "succeeded" | "canceled"
  readonly percent?: number | null
  readonly etaSeconds?: number | null
}

export function resolveCodevalancheLocalAiCatalogRow(input: {
  readonly installed: boolean
  readonly downloadable: boolean
  readonly job: JobLike | null
  readonly controls: CodevalancheDesktopLocalAiRowRuntimeControls
  /** The engine would refuse to start it here (proof only, never a guess). */
  readonly launchWithheld: boolean
  readonly isDefault: boolean
  readonly updateAvailable: boolean
  readonly pendingActions: readonly CodevalancheDesktopLocalAiClientAction[]
  readonly preparingEngine: boolean
}): CodevalancheLocalAiRowPresentation {
  const pending = (action: CodevalancheDesktopLocalAiClientAction) => input.pendingActions.includes(action)
  const job = input.job
  const noMenu = { useForNewConversations: false, showInFolder: false, remove: false, update: false, cancelDownload: false }

  if (job && (job.status === "queued" || job.status === "running")) {
    const percent = job.percent ?? 0
    const minutes = job.etaSeconds && job.etaSeconds > 0 ? Math.max(1, Math.round(job.etaSeconds / 60)) : null
    return {
      state: job.status === "queued" && (job.percent ?? null) === null
        ? { key: "settings.localModels.library.queued" }
        : minutes !== null
          ? { key: "settings.localModels.library.downloadingEta", values: { percent, minutes } }
          : { key: "settings.localModels.library.downloading", values: { percent } },
      tone: "working",
      // A download the engine would refuse to start is not continued from here.
      primary: input.launchWithheld ? null : { action: "pause", label: "settings.common.pause", emphasis: "secondary" },
      primaryPending: pending("pause"),
      menu: { ...noMenu, cancelDownload: true },
    }
  }
  if (job && job.status === "paused") {
    return {
      state: { key: "settings.localModels.library.paused", values: { percent: job.percent ?? 0 } },
      tone: "muted",
      primary: input.launchWithheld ? null : { action: "resume", label: "settings.common.resume", emphasis: "primary" },
      primaryPending: pending("resume") || input.preparingEngine,
      menu: { ...noMenu, cancelDownload: true },
    }
  }
  if (job && job.status === "failed") {
    return {
      state: { key: "settings.localModels.library.failed" },
      tone: "attention",
      primary: input.launchWithheld ? null : { action: "retry", label: "common.retry", emphasis: "primary" },
      primaryPending: pending("retry") || input.preparingEngine,
      menu: { ...noMenu, cancelDownload: true },
    }
  }

  if (!input.installed) {
    return {
      state: input.launchWithheld ? { key: "settings.localModels.library.tooBig" } : { key: "settings.localModels.library.notDownloaded" },
      tone: "muted",
      primary: input.launchWithheld || !input.downloadable
        ? null
        : { action: "pull", label: "settings.localModels.library.download", emphasis: "primary" },
      primaryPending: pending("pull") || input.preparingEngine,
      menu: noMenu,
    }
  }

  const controls = input.controls
  const menu = {
    useForNewConversations: !input.isDefault && !input.launchWithheld && !(controls.primaryControl === "start" && controls.primaryReason),
    showInFolder: true,
    remove: !controls.fileOperationsDisabled,
    update: input.updateAvailable && !controls.runtimeHoldsModel && !input.launchWithheld,
    cancelDownload: false,
  }
  if (input.launchWithheld && controls.primaryControl !== "unload") {
    return { state: { key: "settings.localModels.library.cannotStartNow" }, tone: "muted", primary: null, primaryPending: false, menu }
  }
  switch (controls.primaryControl) {
    case "restart":
      // The engine itself is down: the page shows ONE "Fix it" for it above the
      // list, so the rows only say why they wait.
      return { state: { key: "settings.localModels.library.engineStopped" }, tone: "attention", primary: null, primaryPending: false, menu }
    case "recover":
      return {
        state: { key: "settings.localModels.library.needsRecovery" },
        tone: "attention",
        primary: { action: "recover_runtime", label: "settings.localModels.recover", emphasis: "primary" },
        primaryPending: pending("recover_runtime"),
        menu,
      }
    case "unload": {
      const status = controls.status
      if (status === "starting" || status === "stopping") {
        return {
          state: { key: status === "starting" ? "settings.localModels.library.starting" : "settings.localModels.library.stopping" },
          tone: "working",
          primary: null,
          primaryPending: false,
          menu,
        }
      }
      if (status === "busy") {
        // Answering a request: stopping it here would cut someone's answer off.
        return { state: { key: "settings.localModels.library.busy" }, tone: "running", primary: null, primaryPending: false, menu }
      }
      return {
        state: { key: status === "error" ? "settings.localModels.library.needsRecovery" : "settings.localModels.library.running" },
        tone: status === "error" ? "attention" : "running",
        primary: status === "error"
          ? { action: "stop_model", label: "settings.localModels.library.stop", emphasis: "secondary" }
          : { action: "stop_model", label: "settings.localModels.runtime.unload", emphasis: "secondary" },
        primaryPending: pending("stop_model"),
        menu,
      }
    }
    case "start":
      return {
        state: controls.primaryDisabled && controls.primaryReason && !pending("start_model")
          ? { key: "settings.localModels.library.cannotStartNow" }
          : { key: "settings.localModels.library.ready" },
        tone: "ready",
        // A Start the engine would refuse right now is not offered as a dead button.
        primary: controls.primaryDisabled && !pending("start_model")
          ? null
          : { action: "start_model", label: "settings.localModels.start", emphasis: "primary" },
        primaryPending: pending("start_model"),
        menu,
      }
    default:
      return { state: { key: "settings.localModels.library.ready" }, tone: "ready", primary: null, primaryPending: false, menu }
  }
}

type LibraryModel = {
  readonly modelId: string
  readonly tag: string
  readonly installed: boolean
  readonly downloadable: boolean
  readonly cloudOnly: boolean
  readonly gguf?: { readonly sizeBytes: number }
}

/** The list and the recommendation share a catalog. Imported files have
 * their own registry rows. A failed or paused download still has a row. */
export function resolveCodevalancheLocalAiLibrary<TModel extends LibraryModel>(input: {
  readonly models: readonly TModel[]
  readonly hardware: CodevalancheDesktopLocalAiHardwareClient | null
  readonly compatibility: readonly Pick<CodevalancheDesktopLocalAiCompatibilityClient, "modelId" | "verdict">[]
  readonly jobs: readonly Pick<CodevalancheDesktopLocalAiInstallJobClient, "modelId" | "status">[]
  readonly starterModelId: string | null
  readonly loadedTag: string | null
  readonly loadedModelVramBytes?: number | null
}) {
  const catalog = input.models.filter(model => !isCodevalancheDesktopLocalAiImportedModel(model))
  const installed = extractCodevalancheDesktopLocalAiInstalledModels(catalog)
  const installedIds = new Set(installed.map(model => model.modelId))
  const downloads = extractCodevalancheDesktopLocalAiDownloadingModels(catalog, input.jobs)
  const libraryCatalogModels = [...installed, ...downloads.filter(model => !installedIds.has(model.modelId))]
  const memoryPressure = new Set<string>()
  const blocked = new Set(input.compatibility.filter(entry => entry.verdict === "blocked").map(entry => entry.modelId))
  const runnable = new Set(input.hardware?.agentModels
    ?.filter(entry => entry.verdict === "runnable" && entry.withinLoadBudget !== false)
    .map(entry => entry.modelId))

  for (const model of input.models) {
    if (localAiMemoryPressure(model, input.hardware, input.loadedModelVramBytes ?? 0)) memoryPressure.add(model.modelId)
  }

  // Prefer the starter, otherwise the largest runnable model. Keep the
  // first on ties and suppress a busy winner rather than picking a runner-up.
  let pick: TModel | null = null
  for (const model of catalog) {
    if (model.cloudOnly || !runnable.has(model.modelId) || blocked.has(model.modelId)
      || memoryPressure.has(model.modelId) || !(model.installed || model.downloadable)) continue
    if (model.modelId === input.starterModelId) {
      pick = model
      break
    }
    if (!pick || (model.gguf?.sizeBytes ?? 0) > (pick.gguf?.sizeBytes ?? 0)) pick = model
  }
  const pickedId = pick?.modelId
  const recommendation = pick
    && !(input.loadedTag && input.models.some(model => model.modelId === pickedId && model.tag === input.loadedTag))
    && !input.jobs.some(job => job.modelId === pickedId && job.status !== "succeeded" && job.status !== "canceled")
    ? { model: pick, action: pick.installed ? "start_model" as const : "pull" as const } : null
  return { libraryCatalogModels, memoryPressure, recommendation }
}
