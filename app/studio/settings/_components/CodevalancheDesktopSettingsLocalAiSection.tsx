"use client"

import { readCodevalancheDesktopLocalAiReply } from "@/lib/ui/settings/codevalancheDesktopLocalAiReply.ts"
import type {
  CodevalancheDesktopLocalAiClientResponse,
  CodevalancheDesktopLocalAiRuntimeClient,
  CodevalancheDesktopLocalAiCompatibilityClient,
  CodevalancheDesktopLocalAiHardwareClient,
  CodevalancheDesktopLocalAiModelIndexClient,
  CodevalancheDesktopLocalAiImportedInstallationClient,
  CodevalancheDesktopLocalAiBrowseInstallClient,
  CodevalancheDesktopLocalAiLocalArtifactClient,
  CodevalancheDesktopLocalAiOrphanedModelDirectoryClient,
  CodevalancheDesktopLocalAiInstallJobClient,
  CodevalancheDesktopLocalAiAvailabilityClient,
  CodevalancheDesktopLocalAiStoreUsageClient,
  CodevalancheDesktopLocalAiLegacyStoreClient,
  CodevalancheDesktopLocalAiModelContextClient,
  CodevalancheDesktopLocalAiInferenceRuntimeClient,
  CodevalancheDesktopLocalAiClientAction,
  CodevalancheDesktopLocalAiClientActionResult,
} from "@/lib/ui/settings/codevalancheDesktopLocalAiSectionContracts"
export type {
  CodevalancheDesktopLocalAiRuntimeClient,
  CodevalancheDesktopLocalAiCompatibilityClient,
  CodevalancheDesktopLocalAiHardwareClient,
  CodevalancheDesktopLocalAiModelIndexClient,
  CodevalancheDesktopLocalAiImportedInstallationClient,
  CodevalancheDesktopLocalAiBrowseInstallClient,
  CodevalancheDesktopLocalAiLocalArtifactClient,
  CodevalancheDesktopLocalAiOrphanedModelDirectoryClient,
  CodevalancheDesktopLocalAiInstallJobClient,
  CodevalancheDesktopLocalAiAvailabilityClient,
  CodevalancheDesktopLocalAiStoreUsageClient,
  CodevalancheDesktopLocalAiLegacyStoreClient,
  CodevalancheDesktopLocalAiModelContextClient,
  CodevalancheDesktopLocalAiInferenceRuntimeClient,
  CodevalancheDesktopLocalAiClientAction,
  CodevalancheDesktopLocalAiClientActionResult,
} from "@/lib/ui/settings/codevalancheDesktopLocalAiSectionContracts"

import { codevalancheDesktopLocalAiErrorInfo, createCodevalancheDesktopLocalAiErrorMessage, presentCodevalancheDesktopLocalAiError } from "../../../../lib/ui/settings/codevalancheDesktopLocalAiErrorPresentation.ts"
import type { CodevalancheLocalAiModelRuntimeSettingsEntry } from "../../../../lib/desktop/local-models/index.ts"

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { useCodevalancheDesktopSettingsSectionActive } from "./codevalancheDesktopSettingsSectionActivity"
import { resolveCodevalancheDesktopLocalAiStatusResource } from "@/lib/desktop/local-models/codevalancheDesktopLocalAiStatusResource"
import { Download, RefreshCw } from "@/components/ui/icons"
import { Spinner } from "@/app/_components/Spinner"
import { CodevalancheLocalModelsSkeleton } from "@/app/_components/CodevalancheLoadingSkeletons"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import type {
  CodevalancheDesktopLocalAiRuntimeCatalogModel,
  CodevalancheDesktopLocalAiStatus,
} from "@/lib/desktop/local-models/codevalancheDesktopLocalAiRuntime"
import type { CodevalancheDesktopLocalAiRole } from "@/lib/desktop/codevalancheDesktopSettings"
import {
  isCodevalancheDesktopLocalAiInstalledLaunchWithheld,
  isCodevalancheDesktopLocalAiLaunchOfferable,
  type CodevalancheDesktopLocalAiInstalledLaunch,
  type CodevalancheDesktopLocalAiLaunchQualification,
} from "@/lib/desktop/local-models/index.ts"
import {
  CODEVALANCHE_LOCAL_ENGINE_INSTALL_CONFIRMATION_TOKEN,
  CODEVALANCHE_LOCAL_MODEL_DOWNLOAD_CONFIRMATION_TOKEN,
  CODEVALANCHE_LOCAL_MODEL_REMOVE_CONFIRMATION_TOKEN,
} from "@/lib/desktop/local-models/index.ts"
import {
  CodevalancheDesktopSettingsStatusBanner,
  CodevalancheSettingsMessageText,
  describeCodevalancheSettingsMessagePlainly,
} from "./CodevalancheDesktopSettingsAtoms"
import { CodevalancheDesktopLocalAiDiscoverPane } from "./CodevalancheDesktopLocalAiDiscoverPane"
import { buildCodevalancheDesktopLocalAiDiscoveryDownloads } from "./CodevalancheDesktopLocalAiCancelDownloadButton"
import type { CodevalancheDesktopLocalAiRuntimeSettingsClient } from "./CodevalancheDesktopLocalAiRuntimePane"
import { readCodevalancheDesktopLocalAiStatus } from "@/lib/ui/settings/codevalancheDesktopLocalAiStatusRead"
import { resolveCodevalancheLocalAiLibrary } from "./codevalancheDesktopLocalAiLibraryModel"
import { cn } from "@/lib/utils"
import { createCodevalancheLocalAiEngineInstallerModel } from "./CodevalancheDesktopLocalAiEngineControls"
import {
  formatCodevalancheDesktopLocalAiJobBytes,
  resolveCodevalancheDesktopLocalAiRowSizeLabel,
} from "./codevalancheDesktopLocalAiRowRuntimeControls"
import {
  buildCodevalancheDesktopLocalAiImportRequestBody,
  findCodevalancheDesktopLocalAiMissingDefaultModelTag,
  isCodevalancheDesktopLocalAiLifecycleAction,
  mapCodevalancheDesktopLocalAiImportResponse,
  CODEVALANCHE_DESKTOP_LOCAL_AI_MODELS_CHANGED_EVENT,
  resolveCodevalancheDesktopLocalAiInitialLoadBannerState,
  resolveCodevalancheDesktopLocalAiRuntimeObservation,
  shouldAnnounceCodevalancheDesktopLocalAiModelsChangedAfterAction,
  validateCodevalancheDesktopLocalAiImportPath,
} from "./codevalancheDesktopLocalAiSectionHelpers"
import {
  createCodevalancheSettingsMessage,
  translateCodevalancheSettings as settingsT,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization";
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_GROUP_TITLE_TRAILING_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
} from "@/lib/ui/settings-layout-styles"
import type { CodevalancheSettingsTranslationKey } from "@/lib/localization/codevalancheSettingsLocaleKeys"
import { cancelCodevalancheDesktopLocalAiDownload, postCodevalancheDesktopLocalAi } from "@/lib/desktop/local-models/codevalancheDesktopLocalAiRequest"
import { CodevalancheDesktopLocalAiAdvancedView } from "./CodevalancheDesktopLocalAiAdvancedView"
import {
  CodevalancheDesktopLocalAiDefaultConfirmDialog,
  CodevalancheDesktopLocalAiDownloadDetail,
  CodevalancheDesktopLocalAiEngineDownBanner,
  CodevalancheDesktopLocalAiInferenceBanner,
  CodevalancheDesktopLocalAiLibraryList,
  CodevalancheDesktopLocalAiMoreLinks,
  CodevalancheDesktopLocalAiRecommendationCard,
  CodevalancheDesktopLocalAiSectionHeader,
} from "./CodevalancheDesktopLocalAiLibraryRows"
import {
  confirmRemoveCodevalancheLocalAiEngine,
  installCodevalancheLocalAiInferenceRuntimeAndRetry,
  reclaimCodevalancheLocalAiOrphanedDirectory,
  removeCodevalancheLocalAiImportedInstallation,
  revealCodevalancheLocalAiInstalledModel,
  runCodevalancheLocalAiImportedLifecycleAction,
  runCodevalancheLocalAiRowAction,
  runCodevalancheLocalAiRuntimePaneAction,
  saveCodevalancheLocalAiRuntimeSettingsAction,
} from "./codevalancheDesktopLocalAiSectionActions"

/**
 * How long the panel waits before re-reading a payload marked `availabilityPending`.
 * Lot E â€” E2: 5 s, the Studio's poll law for I/O (it was 2 s); the chain is
 * still bounded by the limits below.
 */
export const CODEVALANCHE_LOCAL_AI_AVAILABILITY_FOLLOW_UP_DELAY_MS = 5_000
/** How many follow-up reads one mount will chain before it stops asking. */
export const CODEVALANCHE_LOCAL_AI_AVAILABILITY_FOLLOW_UP_LIMIT = 4
/**
 * L2-G round 2: the same follow-up, for a payload marked `legacyStoresPending`.
 * The old-store duplicate check runs in the background and lasts as long as
 * hashing the duplicates takes (about 18 GB on the reference system), so it gets
 * a longer chain than the download-size sweep.
 */
const CODEVALANCHE_LOCAL_AI_LEGACY_STORES_FOLLOW_UP_LIMIT = 20

function getCodevalancheDesktopLocalAiConsentToken(action: CodevalancheDesktopLocalAiClientAction): string | undefined {
  if (action === "install_engine") return CODEVALANCHE_LOCAL_ENGINE_INSTALL_CONFIRMATION_TOKEN
  if (action === "pull" || action === "update" || action === "resume" || action === "retry") {
    return CODEVALANCHE_LOCAL_MODEL_DOWNLOAD_CONFIRMATION_TOKEN
  }
  if (action === "remove") return CODEVALANCHE_LOCAL_MODEL_REMOVE_CONFIRMATION_TOKEN
  return undefined
}

export function CodevalancheDesktopSettingsLocalAiSection({
  modelIndex: _modelIndex = null,
  appDefaultModelId = null,
  embedded = false,
  view: shownView,
  onViewChange,
  favoriteShortcut = null,
}: {
  /**
   * Signed model-index entries for the Browse decoration (quant, license,
   * size, thinking/recommended badges). Absent or null renders the catalog
   * rows exactly as before â€” the index is never consulted for anything else.
   */
  readonly modelIndex?: CodevalancheDesktopLocalAiModelIndexClient | null
  /** R2-3: the saved default model for new conversations, so the row that already is it says so. */
  readonly appDefaultModelId?: string | null
  /**
   * Owner, 11 Nov 2026: this page is the "Local models" side of "Your AIs".
   * That page already carries the title and the "Download models" button, so
   * embedded the section shows neither a title of its own nor a second way to
   * the model search. Absent, the section stands alone as it always did.
   */
  readonly embedded?: boolean
  /** Which of the three pages is shown, when the page around this one decides it (its button opens the model search). */
  readonly view?: "main" | "discover" | "advanced"
  readonly onViewChange?: (view: "main" | "discover" | "advanced") => void
  /**
   * "Add to favorites" in an installed model's menu. The owner of the shared
   * favorites decides which models may be added; absent, no row offers it.
   */
  readonly favoriteShortcut?: {
    readonly canAdd: (modelId: string) => boolean
    readonly add: (modelId: string, name: string) => Promise<void>
  } | null
} = {}) {
  const [useForNewConversationsModel, setUseForNewConversationsModel] =
    useState<CodevalancheDesktopLocalAiRuntimeCatalogModel | null>(null)
  const [useForNewConversationsError, setUseForNewConversationsError] = useState<CodevalancheSettingsMessage | null>(null)
  // The panel's settings snapshot may be older than a choice made here; the
  // successful action is the newer fact until the panel reloads.
  const [appDefaultModelOverride, setAppDefaultModelOverride] = useState<string | null>(null)
  const effectiveAppDefaultModelId = appDefaultModelOverride ?? appDefaultModelId
  const [status, setStatus] = useState<CodevalancheDesktopLocalAiStatus | null>(null)
  const [jobs, setJobs] = useState<readonly CodevalancheDesktopLocalAiInstallJobClient[]>([])
  const [cancelingDownloadIds, setCancelingDownloadIds] = useState<readonly string[]>([])
  const optimisticJobActionsRef = useRef(new Map<string, {
    readonly previous: CodevalancheDesktopLocalAiInstallJobClient | undefined
  }>())
  const [availability, setAvailability] = useState<readonly CodevalancheDesktopLocalAiAvailabilityClient[]>([])
  const [runtime, setRuntime] = useState<CodevalancheDesktopLocalAiRuntimeClient | null>(null)
  const [compatibility, setCompatibility] = useState<readonly CodevalancheDesktopLocalAiCompatibilityClient[]>([])
  const [hardware, setHardware] = useState<CodevalancheDesktopLocalAiHardwareClient | null>(null)
  const [, setPayloadModelIndex] = useState<CodevalancheDesktopLocalAiModelIndexClient | null>(null)
  const [importedInstallations, setImportedInstallations] = useState<readonly CodevalancheDesktopLocalAiImportedInstallationClient[]>([])
  const [browseInstalls, setBrowseInstalls] = useState<readonly CodevalancheDesktopLocalAiBrowseInstallClient[]>([])
  const [runtimeSettings, setRuntimeSettings] = useState<CodevalancheDesktopLocalAiRuntimeSettingsClient | null>(null)
  const [modelRuntimeSettings, setModelRuntimeSettings] = useState<readonly CodevalancheLocalAiModelRuntimeSettingsEntry[]>([])
  const [starterLaunch, setStarterLaunch] = useState<{
    readonly modelId: string
    readonly qualification: CodevalancheDesktopLocalAiLaunchQualification
  } | null>(null)
  const [installedLaunch, setInstalledLaunch] = useState<readonly CodevalancheDesktopLocalAiInstalledLaunch[] | null>(null)
  // Astra 91: one page with two sub-pages reached from "More models" (Find a
  // model, Advanced), each with a way back; no tab bar.
  const [ownView, setOwnView] = useState<"main" | "discover" | "advanced">("main")
  const view = shownView ?? ownView
  const setView = onViewChange ?? setOwnView
  const [localArtifacts, setLocalArtifacts] = useState<readonly CodevalancheDesktopLocalAiLocalArtifactClient[]>([])
  const [orphanedModelDirectories, setOrphanedModelDirectories] =
    useState<readonly CodevalancheDesktopLocalAiOrphanedModelDirectoryClient[]>([])
  const [reclaimingDirectories, setReclaimingDirectories] = useState<readonly string[]>([])
  const [inferenceRuntime, setInferenceRuntime] =
    useState<CodevalancheDesktopLocalAiInferenceRuntimeClient | null>(null)
  const [installingInferenceRuntime, setInstallingInferenceRuntime] = useState(false)
  const [storeUsage, setStoreUsage] = useState<CodevalancheDesktopLocalAiStoreUsageClient | null>(null)
  const [modelContexts, setModelContexts] = useState<readonly CodevalancheDesktopLocalAiModelContextClient[]>([])
  const [legacyStores, setLegacyStores] =
    useState<readonly CodevalancheDesktopLocalAiLegacyStoreClient[]>([])
  const inferenceRuntimeInstallPromiseRef = useRef<Promise<CodevalancheDesktopLocalAiClientActionResult> | null>(null)
  const [importSourcePath, setImportSourcePath] = useState("")
  const [importLabel, setImportLabel] = useState("")
  const [importPending, setImportPending] = useState(false)
  // What went wrong with an import, said beside the import field: the page is long and its top is out of sight there.
  const [importError, setImportError] = useState<CodevalancheSettingsMessage | null>(null)
  /**
   * 4D.1 + 4D.2 + 4D.3. `isSectionActive` is false while this section is the
   * hidden-but-mounted one (the panel keeps it mounted so the form state, the
   * expanded rows and the scroll position survive a tab switch). The resource is
   * process-wide on purpose: an active download is the job service's business, so
   * it keeps being tracked and announced across mounts and while the tab is
   * hidden, and repeated visits add neither a request nor a timer.
   */
  const isSectionActive = useCodevalancheDesktopSettingsSectionActive()
  const localAiStatusResource = useMemo(
    () => resolveCodevalancheDesktopLocalAiStatusResource({
      // 15 s limit: a read that never answered held the resource's one
      // in-flight slot, and every later read joined it for good.
      fetchStatus: () => readCodevalancheDesktopLocalAiStatus(),
      announceCompletedJob: () => {
        window.dispatchEvent(new Event("codevalanche-desktop-local-ai-models-changed"))
      },
    }),
    [],
  )
  // Audit UI-03 (26 Sep): EVERY PAYLOAD THE RESOURCE PUBLISHES REACHES THE PANEL.
  // The resource polls every 5 s while a download runs and publishes to its
  // listeners, but since the one-resource change (d5be9a25c) the section never
  // subscribed: only its own foreground reads were applied, so a multi-GB
  // download showed the same percent, bytes and ETA until the person clicked
  // something. Declared before the section's other effects, so it is listening
  // before the first read; the latest applyResponsePayload is read through a ref.
  const applyResponsePayloadRef = useRef<(payload: CodevalancheDesktopLocalAiClientResponse) => void>(() => {})
  useEffect(() => localAiStatusResource.subscribe((outcome) => {
    if (outcome.ok && outcome.payload) applyResponsePayloadRef.current(readCodevalancheDesktopLocalAiReply(outcome.payload))
  }), [localAiStatusResource])
  const [isLoading, setIsLoading] = useState(false)
  const [pendingKeys, setPendingKeys] = useState<readonly string[]>([])
  const [notice, setNotice] = useState<CodevalancheSettingsMessage | null>(null)
  const [error, setError] = useState<CodevalancheSettingsMessage | null>(null)
  // The line on screen was left by a Start / Restart / Recover that failed. A
  // later status read that finds the model ready proves that line out of date
  // (the engine may finish a load our request gave up on); no other error is
  // cleared by it.
  const lifecycleErrorOnScreenRef = useRef<CodevalancheSettingsMessage | null>(null)
  const previousRuntimeObservationRef = useRef<{ status: string; engineReachable: boolean; modelReady: boolean } | null>(null)
  const [preparingEngineModelIds, setPreparingEngineModelIds] = useState<readonly string[]>([])
  const engineInstallPromiseRef = useRef<Promise<CodevalancheDesktopLocalAiClientActionResult> | null>(null)
  const [confirmEngineRemoveOpen, setConfirmEngineRemoveOpen] = useState(false)
  const [engineRemovePending, setEngineRemovePending] = useState(false)
  const [engineRemoveError, setEngineRemoveError] = useState<CodevalancheSettingsMessage | null>(null)
  // First-load watchdog: a hung fetch must not leave the page on an eternal
  // loading banner with nothing to click.
  const firstLoadSettledRef = useRef(false)
  const loadStallTimerRef = useRef<number | null>(null)
  // One follow-up read, armed only when the server says the remote source sweep
  // is still out. It replaces the wait that used to happen INSIDE the request:
  // the panel paints its local facts now and the download sizes arrive when
  // they arrive. Held in a ref so a second pending payload re-arms rather than
  // stacking timers, and so unmount cancels it.
  const availabilityFollowUpRef = useRef<number | null>(null)
  // How many follow-ups this panel has already chained. The sweep settles at
  // its own abort, so the chain terminates on its own; the cap only stops a
  // server that answers `availabilityPending` forever from polling forever.
  const availabilityFollowUpCountRef = useRef(0)
  const [loadStalled, setLoadStalled] = useState(false)

  const technicalMessage = createCodevalancheDesktopLocalAiErrorMessage

  /**
   * The outcome of a lifecycle action reaches the composer's catalog (Start,
   * Stop, Restart engine, Recover), and a failure it leaves on screen is
   * remembered as such so a later ready status can retire it.
   */
  function settleLifecycleAction(action: string, response: { readonly status: number }) {
    if (shouldAnnounceCodevalancheDesktopLocalAiModelsChangedAfterAction(action, response)) {
      window.dispatchEvent(new Event(CODEVALANCHE_DESKTOP_LOCAL_AI_MODELS_CHANGED_EVENT))
    }
  }

  /** A failed action's line; a lifecycle one is remembered so a ready status can retire it. */
  function reportActionFailure(action: string, payload: unknown) {
    const message = technicalMessage(payload)
    setError(message)
    lifecycleErrorOnScreenRef.current = isCodevalancheDesktopLocalAiLifecycleAction(action) ? message : null
  }

  // A status read may predate a click. Until that action's POST answers, its
  // local card owns this model's feedback; other models still take server facts.
  function applyServerJobs(serverJobs: readonly CodevalancheDesktopLocalAiInstallJobClient[], actionModelId?: string) {
    setJobs((prev) => {
      const protectedModel = (modelId: string) => modelId !== actionModelId && optimisticJobActionsRef.current.has(modelId)
      const serverModelIds = new Set(serverJobs.map((job) => job.modelId))
      const survivingOptimistic = prev.filter(
        (job) => protectedModel(job.modelId)
          || job.id.startsWith("optimistic:") && !serverModelIds.has(job.modelId),
      )
      return [...serverJobs.filter((job) => !protectedModel(job.modelId)), ...survivingOptimistic]
    })
  }

  function settleOptimisticJobAction(
    modelId: string,
    owned: { readonly previous: CodevalancheDesktopLocalAiInstallJobClient | undefined },
    restorePrevious: boolean,
  ) {
    if (optimisticJobActionsRef.current.get(modelId) !== owned) return
    optimisticJobActionsRef.current.delete(modelId)
    if (restorePrevious) setJobs((prev) => [
      ...prev.filter((job) => job.modelId !== modelId),
      ...(owned.previous ? [owned.previous] : []),
    ])
  }

  applyResponsePayloadRef.current = applyResponsePayload
  function applyResponsePayload(payload: CodevalancheDesktopLocalAiClientResponse, actionModelId?: string) {
    if (payload.status) setStatus(payload.status)
    if (payload.jobs) applyServerJobs(payload.jobs, actionModelId)
    if (payload.availability) setAvailability(payload.availability)
    if (payload.availabilityPending || payload.legacyStoresPending) {
      armAvailabilityFollowUp(payload.legacyStoresPending === true)
    }
    if (payload.runtime) {
      setRuntime(payload.runtime)
      const observed = { status: payload.runtime.status, engineReachable: payload.runtime.engineReachable, modelReady: payload.runtime.modelReady }
      const decision = resolveCodevalancheDesktopLocalAiRuntimeObservation(previousRuntimeObservationRef.current, observed)
      previousRuntimeObservationRef.current = observed
      if (decision.clearLifecycleError && lifecycleErrorOnScreenRef.current) {
        const stale = lifecycleErrorOnScreenRef.current
        lifecycleErrorOnScreenRef.current = null
        // Only the failure that action left: anything else on screen stays.
        setError((current) => current === stale ? null : current)
      }
      if (decision.modelsChanged) window.dispatchEvent(new Event(CODEVALANCHE_DESKTOP_LOCAL_AI_MODELS_CHANGED_EVENT))
    }
    if (payload.compatibility) setCompatibility(payload.compatibility)
    if (payload.hardware) setHardware(payload.hardware)
    if (payload.modelIndex) setPayloadModelIndex(payload.modelIndex)
    if (payload.importedInstallations) setImportedInstallations(payload.importedInstallations)
    if (payload.browseInstalls) setBrowseInstalls(payload.browseInstalls)
    if (payload.runtimeSettings) setRuntimeSettings(payload.runtimeSettings)
    if (payload.modelRuntimeSettings) setModelRuntimeSettings(payload.modelRuntimeSettings)
    if (payload.firstRun?.starterLaunch) setStarterLaunch(payload.firstRun.starterLaunch)
    if (Array.isArray(payload.installedLaunch)) setInstalledLaunch(payload.installedLaunch)
    if (payload.localArtifacts) setLocalArtifacts(payload.localArtifacts)
    if (payload.orphanedModelDirectories) setOrphanedModelDirectories(payload.orphanedModelDirectories)
    if (payload.inferenceRuntime) setInferenceRuntime(payload.inferenceRuntime)
    if (payload.storeUsage) setStoreUsage(payload.storeUsage)
    if (payload.modelContexts) setModelContexts(payload.modelContexts)
    if (payload.legacyStores) setLegacyStores(payload.legacyStores)
  }

  function startOptimisticJob(model: Pick<CodevalancheDesktopLocalAiRuntimeCatalogModel, "modelId" | "tag" | "label">, action: "pull" | "update") {
    const now = new Date().toISOString()
    const remoteSize = availability.find((entry) => entry.modelId === model.modelId)?.sizeBytes ?? null
    setJobs((prev) => {
      const existing = prev.find((job) => job.modelId === model.modelId)
      if (existing) {
        // Resume/retry/update on a known card: flip it to queued instantly.
        return prev.map((job) =>
          job.modelId === model.modelId
            ? {
                ...job,
                status: "queued" as const,
                action,
                message: "",
                messageKey: job.completedBytes ? "settings.localModels.resuming" : "settings.common.queued",
                error: null,
              }
            : job,
        )
      }
      const optimistic: CodevalancheDesktopLocalAiInstallJobClient = {
        id: `optimistic:${model.modelId}`,
        action,
        modelId: model.modelId,
        modelTag: model.tag,
        label: model.label,
        status: "queued",
        percent: null,
        completedBytes: null,
        totalBytes: remoteSize,
        speedBytesPerSec: null,
        etaSeconds: null,
        resumable: true,
        message: "",
        messageKey: "settings.common.queued",
        error: null,
        startedAt: now,
        updatedAt: now,
        finishedAt: null,
      }
      return [...prev, optimistic]
    })
  }

  function markJobOptimistically(
    modelId: string,
    status: "paused" | "canceled",
    messageKey: CodevalancheSettingsTranslationKey,
  ) {
    setJobs((prev) =>
      prev.map((job) =>
        job.modelId === modelId
          ? { ...job, status, message: "", messageKey, speedBytesPerSec: null, etaSeconds: null }
          : job,
      ),
    )
  }

  /**
   * `background: true` reads the same endpoint without touching the panel's
   * foreground state. A background read must never raise the spinner banner or
   * the error banner on a panel that has already painted: the availability
   * follow-up exists precisely because the sweep is slow, so putting the
   * "loading" surface back up while it finishes would re-create the wait this
   * whole change removed â€” and would do it on exactly the slow or offline
   * machine the change targets, where every read comes back pending.
   */
  async function loadLocalAiStatus(loadOptions?: { background?: boolean }) {
    const background = loadOptions?.background === true
    if (!background) {
      setIsLoading(true)
      setError(null)
    }
    // One resource, one request in flight: a second caller lands on the same
    // promise instead of adding a request. Every existing call site is unchanged.
    const outcome = await localAiStatusResource.refresh()
    if (outcome.ok) {
      // Applied by the subscription above (UI-03) before this await resumes, so not here too.
      const payload = readCodevalancheDesktopLocalAiReply(outcome.payload)
      if (!background && payload.ok === false) {
        setError(payload.error
          ? technicalMessage(payload)
          : createCodevalancheSettingsMessage("settings.localModels.couldNotLoadLocalAiStatus"))
      }
    } else if (!background) {
      setError(outcome.error
        ? technicalMessage(outcome.error)
        : createCodevalancheSettingsMessage("settings.localModels.couldNotLoadLocalAiStatus"))
    }
    if (!background) {
      firstLoadSettledRef.current = true
      setLoadStalled(false)
      setIsLoading(false)
    }
  }

  function armAvailabilityFollowUp(legacyStoresPending = false) {
    const limit = legacyStoresPending
      ? CODEVALANCHE_LOCAL_AI_LEGACY_STORES_FOLLOW_UP_LIMIT
      : CODEVALANCHE_LOCAL_AI_AVAILABILITY_FOLLOW_UP_LIMIT
    if (availabilityFollowUpCountRef.current >= limit) return
    availabilityFollowUpCountRef.current += 1
    if (availabilityFollowUpRef.current !== null) window.clearTimeout(availabilityFollowUpRef.current)
    availabilityFollowUpRef.current = window.setTimeout(() => {
      availabilityFollowUpRef.current = null
      void loadLocalAiStatus({ background: true })
    }, CODEVALANCHE_LOCAL_AI_AVAILABILITY_FOLLOW_UP_DELAY_MS)
  }

  function armLoadStallTimer() {
    if (loadStallTimerRef.current !== null) window.clearTimeout(loadStallTimerRef.current)
    loadStallTimerRef.current = window.setTimeout(() => {
      if (!firstLoadSettledRef.current) setLoadStalled(true)
    }, 6000)
  }

  useEffect(() => {
    armLoadStallTimer()
    void loadLocalAiStatus()
    return () => {
      if (loadStallTimerRef.current !== null) window.clearTimeout(loadStallTimerRef.current)
      if (availabilityFollowUpRef.current !== null) window.clearTimeout(availabilityFollowUpRef.current)
    }
  }, [])

  // Fresh facts when the eye moves: switching views re-reads the status so the
  // Discovered group, the Runtime instance card and the knobs reflect what the
  // engine holds NOW â€” not what it held when the dialog first mounted (the
  // 20260829 live run caught exactly that staleness).
  useEffect(() => {
    if (!firstLoadSettledRef.current) return
    void loadLocalAiStatus()
  }, [view])

  /**
   * 4D.2 + 4D.3: the two overlapping five-second intervals and the completion
   * announcement all moved into `codevalancheDesktopLocalAiStatusResource.ts`.
   *
   * What is left here are the two facts the resource cannot know: whether this
   * section is the visible one (informational watching stops when the user looks
   * away), and whether a card the user just clicked is still waiting for its
   * first acknowledging payload. Both are single assignments, not timers â€” the
   * resource keeps exactly one timer for all of it, and it keeps tracking an
   * active download whether or not this section is mounted or on screen.
   */
  useEffect(() => {
    localAiStatusResource.setVisible(isSectionActive)
    // D3: a closed Settings dialog is nobody looking, too.
    return () => localAiStatusResource.setVisible(false)
  }, [localAiStatusResource, isSectionActive])

  useEffect(() => {
    localAiStatusResource.setPendingJobHint(
      jobs.filter((job) => job.status === "queued" || job.status === "running"),
    )
  }, [localAiStatusResource, jobs])

  const reclaimOrphanedModelDirectory = (directoryName: string, sizeBytes: number, storeRoot?: string) =>
    reclaimCodevalancheLocalAiOrphanedDirectory({
      directoryName, sizeBytes, storeRoot, setReclaimingDirectories, setError, setNotice,
      setOrphanedModelDirectories, applyResponsePayload,
    })

  const removeImportedInstallation = (installation: CodevalancheDesktopLocalAiImportedInstallationClient) =>
    removeCodevalancheLocalAiImportedInstallation({
      installation, setPendingKeys, setError, setNotice, setImportedInstallations,
      applyResponsePayload, loadLocalAiStatus,
    })

  const runImportedLifecycleAction = (
    action: "start_model" | "stop_model",
    installation: CodevalancheDesktopLocalAiImportedInstallationClient,
  ) => runCodevalancheLocalAiImportedLifecycleAction({
    action, installation, setPendingKeys, setNotice, setError,
    applyResponsePayload, settleLifecycleAction, reportActionFailure, loadLocalAiStatus,
  })

  async function runImportModel(): Promise<void> {
    const verdict = validateCodevalancheDesktopLocalAiImportPath(importSourcePath)
    if (!verdict.ok) {
      setNotice(null)
      setImportError(createCodevalancheSettingsMessage(
        importSourcePath.trim().length === 0
          ? "settings.localModels.enterFullGgufPath"
          : "settings.localModels.onlyGgufFiles",
      ))
      return
    }
    setImportPending(true)
    setError(null)
    setImportError(null)
    try {
      const response = await postCodevalancheDesktopLocalAi({
        body: JSON.stringify(buildCodevalancheDesktopLocalAiImportRequestBody(importSourcePath, importLabel)),
      })
      const payload = readCodevalancheDesktopLocalAiReply(await response.json().catch(() => null))
      applyResponsePayload(payload)
      const outcome = mapCodevalancheDesktopLocalAiImportResponse({ responseOk: response.ok && payload.ok === true, payload })
      if (!outcome.ok) {
        setImportError(technicalMessage(payload))
        return
      }
      setImportSourcePath("")
      setImportLabel("")
      setNotice(createCodevalancheSettingsMessage("settings.localModels.actionCompleted"))
      window.dispatchEvent(new Event("codevalanche-desktop-local-ai-models-changed"))
      // The action response may carry only the action envelope; without a
      // fresh status the new row would wait for the next poll to appear.
      if (!payload.status) void loadLocalAiStatus()
    } catch (caught) {
      setImportError(caught instanceof Error
        ? technicalMessage(caught)
        : createCodevalancheSettingsMessage("settings.localModels.couldNotImportThatModelFile"))
    } finally {
      setImportPending(false)
    }
  }

  async function runLocalAiAction(
    action: CodevalancheDesktopLocalAiClientAction,
    model: CodevalancheDesktopLocalAiRuntimeCatalogModel | CodevalancheDesktopLocalAiBrowseInstallClient,
    role?: CodevalancheDesktopLocalAiRole,
    options?: { readonly quiet?: boolean; readonly confirmationToken?: string; readonly skipRuntimeGate?: boolean },
  ): Promise<CodevalancheDesktopLocalAiClientActionResult> {
    // Plug and play (owner, 2026-09-06): a Start on a PC without the signed
    // inference pack installs the pack first and then starts the model, in one
    // click, instead of asking the user to find a separate install button.
    // The retry after the install passes skipRuntimeGate so a stale runtime
    // snapshot cannot loop back here.
    const runtimeMissing = Boolean(inferenceRuntime && inferenceRuntime.status !== "ready" && inferenceRuntime.installable)
    if (!("installed" in model) && action !== "resume" && action !== "retry") return { ok: false }
    if (action === "start_model" && runtimeMissing && !options?.skipRuntimeGate) {
      if (!("installed" in model)) return { ok: false }
      return installInferenceRuntimeAndRetry(model)
    }
    const key = `${action}:${model.modelId}:${role || ""}`
    setPendingKeys((current) => current.includes(key) ? current : [...current, key])
    const optimisticJobAction = action === "pull" || action === "resume" || action === "retry" || action === "update"
      ? { previous: jobs.find((job) => job.modelId === model.modelId) } : null
    if (optimisticJobAction) optimisticJobActionsRef.current.set(model.modelId, optimisticJobAction)

    // Instant feedback before the round-trip completes.
    if (action === "pull" || action === "resume" || action === "retry") {
      startOptimisticJob(model, "pull")
      // Fetch the inference pack alongside the first model download, so the
      // model is runnable the moment its download lands.
      if (runtimeMissing && !inferenceRuntimeInstallPromiseRef.current) void installInferenceRuntimeAndRetry(null)
    } else if (action === "update") {
      startOptimisticJob(model, "update")
    } else if (action === "pause") {
      markJobOptimistically(model.modelId, "paused", "settings.localModels.pausing")
    } else if (action === "cancel") {
      markJobOptimistically(model.modelId, "canceled", "settings.localModels.canceling")
    }

    if (!options?.quiet) {
      setNotice(
        action === "pull"
          ? createCodevalancheSettingsMessage("settings.localModels.installingNotice", { model: model.label })
          : action === "update"
            ? createCodevalancheSettingsMessage("settings.localModels.updatingNotice", { model: model.label })
            : action === "resume" || action === "retry"
              ? createCodevalancheSettingsMessage("settings.localModels.resumingNotice", { model: model.label })
              : null,
      )
    }
    setError(null)
    try {
      const response = await postCodevalancheDesktopLocalAi({
        body: JSON.stringify({
          action,
          modelId: model.modelId,
          role,
          confirmationToken: options?.confirmationToken ?? getCodevalancheDesktopLocalAiConsentToken(action),
        }),
      })
      const payload = readCodevalancheDesktopLocalAiReply(await response.json().catch(() => null))
      // Only the action contract can refuse the job. A missing ACK (including
      // an HTTP error without one) may follow acceptance and must keep tracking.
      if (optimisticJobAction) settleOptimisticJobAction(model.modelId, optimisticJobAction, payload.ok === false)
      applyResponsePayload(payload, model.modelId)
      settleLifecycleAction(action, response)
      if (!response.ok || payload.ok !== true) {
        // The optimistic card was already settled above: a refusal restores the
        // previous job, a missing ACK keeps tracking (it may follow acceptance).
        const rawMessage = presentCodevalancheDesktopLocalAiError(payload)
        reportActionFailure(action, payload)
        return { ok: false, error: rawMessage, errorInfo: codevalancheDesktopLocalAiErrorInfo(payload) }
      } else {
        // A 202 is a Start still loading: the row says Starting; "completed" would be a lie.
        // An accepted download has only begun: its "Installing ..." notice stays, and its row shows the progress.
        if (response.status !== 202 && !optimisticJobAction) setNotice(createCodevalancheSettingsMessage("settings.localModels.actionCompleted"))
        if (action === "remove" || action === "set_default") {
          window.dispatchEvent(new Event(CODEVALANCHE_DESKTOP_LOCAL_AI_MODELS_CHANGED_EVENT))
        }
        if (action === "start_model" || action === "stop_model") {
          await loadLocalAiStatus()
        }
        return { ok: true }
      }
    } catch (actionError) {
      if (optimisticJobAction) settleOptimisticJobAction(model.modelId, optimisticJobAction, false)
      const rawMessage = presentCodevalancheDesktopLocalAiError(actionError)
      setError(technicalMessage(actionError))
      return { ok: false, error: rawMessage, errorInfo: codevalancheDesktopLocalAiErrorInfo(actionError) }
    } finally {
      setPendingKeys((current) => current.filter((item) => item !== key))
    }
  }

  const runRowAction = (
    action: CodevalancheDesktopLocalAiClientAction,
    model: CodevalancheDesktopLocalAiRuntimeCatalogModel,
    role?: CodevalancheDesktopLocalAiRole,
  ) => runCodevalancheLocalAiRowAction({
    action, model, role, status, setPreparingEngineModelIds, engineInstallPromiseRef, runLocalAiAction,
  })

  const installInferenceRuntimeAndRetry = (model: CodevalancheDesktopLocalAiRuntimeCatalogModel | null) =>
    installCodevalancheLocalAiInferenceRuntimeAndRetry({
      model,
      inferenceRuntimeInstallPromiseRef,
      setInstallingInferenceRuntime,
      setError,
      loadLocalAiStatus,
      runLocalAiAction,
    })

  const confirmRemoveLocalAiEngine = () => confirmRemoveCodevalancheLocalAiEngine({
    setEngineRemovePending, setEngineRemoveError, setConfirmEngineRemoveOpen, runLocalAiAction,
  })

  function retryInitialLoad() {
    firstLoadSettledRef.current = false
    availabilityFollowUpCountRef.current = 0
    setLoadStalled(false)
    armLoadStallTimer()
    void loadLocalAiStatus()
  }

  const revealInstalledModel = (modelId: string) =>
    revealCodevalancheLocalAiInstalledModel({ modelId, setError })

  const runRuntimePaneAction = (
    action: "stop_model" | "restart_engine" | "start_model",
    modelId: string | null,
    replan = false,
  ) => runCodevalancheLocalAiRuntimePaneAction({
    action, modelId, replan, runtime, setError, applyResponsePayload,
    settleLifecycleAction, reportActionFailure, loadLocalAiStatus,
  })

  const saveLocalAiRuntimeSettings = (patch: Partial<CodevalancheDesktopLocalAiRuntimeSettingsClient>) =>
    saveCodevalancheLocalAiRuntimeSettingsAction({ patch, applyResponsePayload, loadLocalAiStatus })

  // COR-L (owner, 5 Dec 2026): the × on the progress line cancels that
  // download, whichever screen started it (a discovered model is not in the
  // catalog, so this goes by the job's model id). No question first.
  async function cancelDownloadJob(job: CodevalancheDesktopLocalAiInstallJobClient) {
    setCancelingDownloadIds((current) => current.includes(job.modelId) ? current : [...current, job.modelId])
    setError(null)
    try {
      const response = await cancelCodevalancheDesktopLocalAiDownload(job.modelId)
      const payload = readCodevalancheDesktopLocalAiReply(await response.json().catch(() => null))
      if (!response.ok || payload.ok !== true) {
        reportActionFailure("cancel", payload)
        return
      }
      markJobOptimistically(job.modelId, "canceled", "settings.localModels.canceling")
      window.dispatchEvent(new Event(CODEVALANCHE_DESKTOP_LOCAL_AI_MODELS_CHANGED_EVENT))
      await loadLocalAiStatus({ background: true })
    } catch (caught) {
      setError(technicalMessage(caught))
    } finally {
      setCancelingDownloadIds((current) => current.filter((id) => id !== job.modelId))
    }
  }

  const findJobForModel = (modelId: string) => jobs.find((job) => job.modelId === modelId) ?? null
  const availabilityByModelId = new Map(availability.map((entry) => [entry.modelId, entry]))
  const findAvailabilityForModel = (modelId: string) => availabilityByModelId.get(modelId) ?? null
  const localArtifactByModelId = new Map(localArtifacts.map((entry) => [entry.modelId, entry]))
  const catalogModels = useMemo(() => status?.catalog.flatMap(section => section.models) ?? [], [status?.catalog])
  const loadedTag = runtime?.modelLoaded ? runtime.tag : null
  const loadedModelVramBytes = runtime?.modelLoaded ? runtime.telemetry?.vramDedicatedBytes ?? null : null
  const { libraryCatalogModels, memoryPressure, recommendation } = useMemo(() =>
    resolveCodevalancheLocalAiLibrary({
      models: catalogModels,
      hardware, compatibility, jobs,
      loadedTag, loadedModelVramBytes,
      starterModelId: starterLaunch && isCodevalancheDesktopLocalAiLaunchOfferable(starterLaunch.qualification)
        ? starterLaunch.modelId : null,
    }), [catalogModels, hardware, compatibility, jobs, loadedTag, loadedModelVramBytes, starterLaunch])
  const installedModels = catalogModels.filter((model) => model.installed)
  const missingDefaultModelTag = findCodevalancheDesktopLocalAiMissingDefaultModelTag({
    defaultModelId: effectiveAppDefaultModelId,
    status,
    installedModelIds: [...installedModels, ...importedInstallations, ...browseInstalls].map((model) => model.modelId),
  })
  const missingDefaultModelLabel = missingDefaultModelTag
    ? catalogModels.find((model) => model.tag === missingDefaultModelTag || model.modelId === effectiveAppDefaultModelId?.trim())?.label
      ?? missingDefaultModelTag
    : null
  const installedBytes = installedModels.reduce((sum, model) => {
    const probed = availabilityByModelId.get(model.modelId)
    const bytes = probed?.available && probed.sizeBytes > 0 ? probed.sizeBytes : model.gguf?.sizeBytes ?? 0
    return sum + bytes
  }, 0)
  // installingInferenceRuntime gates this: `refresh_inference_runtime` (RC-1)
  // is an app-owned engine-control RESTART â€” kill and respawn the control
  // plane so its immutable child environment picks up the newly activated
  // runtime pack. For the seconds that restart takes, `runtime.engineReachable`
  // is genuinely false, and rendering that as "the connection disappears" (a
  // red outage banner) told the user their OWN button press had broken
  // something. It had not: this is the intentional, in-progress half of the
  // install the user just started, and installingInferenceRuntime is already
  // tracked precisely for that window.
  const runtimeNeedsAttention = Boolean(
    !installingInferenceRuntime
    && runtime && (!runtime.engineReachable || runtime.status === "error" || runtime.status === "recovery_required"),
  )
  const fixAction: CodevalancheDesktopLocalAiClientAction =
    runtime && !runtime.engineReachable ? "restart_engine" : "recover_runtime"
  const isFixingRuntime = pendingKeys.includes("restart_engine::") || pendingKeys.includes("recover_runtime::")
  const initialLoadBannerState = resolveCodevalancheDesktopLocalAiInitialLoadBannerState({
    hasStatus: status !== null,
    hasError: error !== null,
    loadStalled,
  })
  // "No models yet" is a CONFIDENT claim: it must only render once the first
  // status load has actually settled. Before that the list is trivially empty
  // (the response has not arrived), and saying so told the owner his
  // installed models were gone.
  const myModelsStillLoading = status === null && (isLoading || initialLoadBannerState === "slow")

  const pendingActionsFor = (modelId: string): CodevalancheDesktopLocalAiClientAction[] => pendingKeys
    .filter((key) => key.includes(`:${modelId}:`))
    .map((key) => key.slice(0, key.indexOf(":")) as CodevalancheDesktopLocalAiClientAction)
  const engineReachable = runtime?.engineReachable ?? false
  const describeResult = (result: CodevalancheDesktopLocalAiClientActionResult) => result.ok
    ? { ok: true }
    : { ok: false, error: describeCodevalancheSettingsMessagePlainly(technicalMessage(result), "settings.localModels.removeModelFailed") }

  const downloads = buildCodevalancheDesktopLocalAiDiscoveryDownloads({
    status, browseInstalls, catalogModels, jobs,
    cancelingDownloadIds, pendingActionsFor,
    runLocalAiAction, cancelDownloadJob,
  })
  const { discoveryInstalls, downloadDetail } = downloads
  const recommendationWithheld = recommendation?.model.installed === true
    && isCodevalancheDesktopLocalAiInstalledLaunchWithheld(installedLaunch, {
      modelId: recommendation.model.modelId,
      tag: recommendation.model.tag,
    })
  /**
   * One first step, not two (owner, 11 Nov 2026): the Download of the model
   * recommended for this PC already brings the engine with it (runRowAction,
   * runLocalAiAction), so a PC with nothing yet is shown that one card and the
   * separate "the engine is needed" card stays for a PC that has models.
   */
  const engineComesWithRecommendedDownload = Boolean(
    inferenceRuntime && inferenceRuntime.status !== "ready" && inferenceRuntime.installable
    && recommendation?.action === "pull" && !recommendationWithheld,
  )
  const sectionRef = useRef<HTMLDivElement>(null)
  const [discoverBounds, setDiscoverBounds] = useState<{ width: number; height: number } | null>(null)
  const discoverOpen = view === "discover"

  useLayoutEffect(() => {
    if (!discoverOpen) return
    const settings = sectionRef.current?.closest<HTMLElement>('[data-slot="dialog-content"]')
    if (!settings) return
    const measure = () => setDiscoverBounds({
      width: Math.max(0, Math.min(980, settings.clientWidth - 32)),
      height: Math.min(680, Math.floor(settings.clientHeight * 0.86)),
    })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(settings)
    return () => observer.disconnect()
  }, [discoverOpen])

  const freeRam = hardware?.availableRamBytes
  const storageUsedBytes = storeUsage?.exists ? storeUsage.totalBytes : installedBytes
  const rowCount = libraryCatalogModels.length + discoveryInstalls.length + importedInstallations.length + downloads.interruptedCount
  const showMainPage = view === "main" || view === "discover"

  return (
    <div ref={sectionRef} className={SETTINGS_PAGE_CLASS} data-testid="local-ai-section" data-view={view} data-embedded={embedded || undefined}>
      {showMainPage ? embedded ? null : (
        <div className="space-y-2">
          <h2 className={SETTINGS_PAGE_TITLE_CLASS} data-testid="local-ai-title">{settingsT("settings.localModels.title")}</h2>
          <p className="max-w-[70ch] text-platform-caption text-[var(--cv-fg-secondary)]">{settingsT("settings.localModels.library.lead")}</p>
        </div>
      ) : <CodevalancheDesktopLocalAiSectionHeader view={view} embedded={embedded} onBack={() => setView("main")} />}
      {initialLoadBannerState === "failed" ? (
        <div className={cn(SETTINGS_CARD_CLASS, "flex min-w-0 flex-wrap items-center justify-between gap-3 px-4 py-3")} role="alert">
          <span className="text-platform-caption">
            {error ? translateCodevalancheSettingsMessage(error) : settingsT("settings.localModels.settingsCouldnTLoad")}
          </span>
          <Button type="button" variant="outline" size="sm" onClick={retryInitialLoad}>
            <RefreshCw className="size-[var(--cv-icon)]" aria-hidden />
            {settingsT("common.retry")}</Button>
        </div>
      ) : initialLoadBannerState === "slow" ? (
        <div className="flex min-w-0 items-center gap-2 text-platform-caption text-[var(--cv-fg-secondary)]">
          <Spinner className="size-[var(--cv-icon)] shrink-0" />
          {settingsT("settings.localModels.preparingLocalAi")}
        </div>
      ) : (
        <CodevalancheDesktopSettingsStatusBanner error={error ? <CodevalancheSettingsMessageText message={error} /> : null} isLoading={isLoading && status !== null} />
      )}
      {notice ? (
        <p role="status" className="text-platform-caption text-[var(--cv-success)]">
          {translateCodevalancheSettingsMessage(notice)}
        </p>
      ) : null}
      {runtimeNeedsAttention ? (
        <CodevalancheDesktopLocalAiEngineDownBanner
          isFixingRuntime={isFixingRuntime}
          fixAction={fixAction}
          onFix={(action) => void runLocalAiAction(action, createCodevalancheLocalAiEngineInstallerModel(), undefined, { quiet: true })}
        />
      ) : null}
      <Dialog open={discoverOpen} onOpenChange={(open) => { if (!open) setView("main") }}>
        <DialogContent
          closeLabel={settingsT("common.close")}
          aria-describedby={undefined}
          data-testid="local-ai-discover-dialog"
          overlayClassName="bg-black/30 backdrop-blur-[4px]"
          className="flex min-h-0 flex-col gap-0 overflow-hidden border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-0 text-[var(--cv-fg)] sm:max-w-[min(980px,calc(100vw-32px))]"
          style={{
            "--ui-dialog-max-height": discoverBounds ? `${discoverBounds.height}px` : "min(680px, 84dvh)",
            height: discoverBounds ? `${discoverBounds.height}px` : "min(680px, 84dvh)",
            width: discoverBounds ? `min(${discoverBounds.width}px, calc(100vw - 32px))` : "min(980px, calc(100vw - 32px))",
          } as CSSProperties}
          onOpenAutoFocus={(event) => {
            if (!(event.target instanceof HTMLElement)) return
            const heading = event.target.querySelector<HTMLElement>("h2[tabindex='-1']")
            if (!heading) return
            event.preventDefault()
            heading.focus({ preventScroll: true })
          }}
          onCloseAutoFocus={(event) => {
            const trigger = document.querySelector<HTMLElement>('[data-testid="settings-ai-download-models"]')
            if (!trigger?.isConnected) return
            event.preventDefault()
            trigger.focus({ preventScroll: true })
          }}
        >
          <DialogTitle className="sr-only" aria-hidden="true">{settingsT("settings.aiConnections.downloadModels")}</DialogTitle>
          <div className="flex shrink-0 flex-wrap items-start justify-between gap-3 border-b border-[var(--cv-border-subtle)]/75 pb-3 ps-4 pe-12 pt-4 sm:ps-5">
            <div className="flex min-w-0 items-start gap-2.5">
              <span aria-hidden className="mt-0.5 hidden size-8 shrink-0 place-items-center rounded-cv-panel border border-[color-mix(in_srgb,var(--cv-fg)_16%,var(--cv-border-subtle))] bg-[color-mix(in_srgb,var(--cv-fg)_8%,var(--cv-surface-raised))] text-[var(--cv-fg)] sm:grid">
                <Download className="size-3.5" />
              </span>
              <div className="min-w-0 space-y-0.5">
                <h2 tabIndex={-1} data-testid="local-ai-subpage-title" className={SETTINGS_GROUP_TITLE_CLASS + " break-words tracking-[-0.015em] outline-none"}>
                  {settingsT("settings.aiConnections.downloadModels")}
                </h2>
                <p className="text-platform-caption text-[var(--cv-fg-secondary)]">
                  {settingsT("settings.localModels.library.lead")}
                </p>
              </div>
            </div>
          </div>
          {downloadDetail.job ? (
            <div className="shrink-0 border-b border-[var(--cv-border-subtle)]/60 bg-[color-mix(in_srgb,var(--cv-surface-raised)_45%,var(--cv-surface))] px-4 py-2 sm:px-5">
              <CodevalancheDesktopLocalAiDownloadDetail {...downloadDetail} />
            </div>
          ) : null}
          {discoverOpen ? (
            <CodevalancheDesktopLocalAiDiscoverPane
              inDialog
              engineAvailable={Boolean(status?.available)}
              onModelsChanged={() => {
                window.dispatchEvent(new Event("codevalanche-desktop-local-ai-models-changed"))
                void loadLocalAiStatus()
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
      {showMainPage ? (<>
      <CodevalancheDesktopLocalAiInferenceBanner
        inferenceRuntime={inferenceRuntime}
        installingInferenceRuntime={installingInferenceRuntime}
        engineComesWithRecommendedDownload={engineComesWithRecommendedDownload}
        onInstallInferenceRuntime={() => void installInferenceRuntimeAndRetry(null)}
      />
      {recommendation && !recommendationWithheld && !runtimeNeedsAttention ? (
        <CodevalancheDesktopLocalAiRecommendationCard
          model={recommendation.model}
          action={recommendation.action}
          sizeLabel={resolveCodevalancheDesktopLocalAiRowSizeLabel(recommendation.model, findAvailabilityForModel(recommendation.model.modelId))}
          pending={pendingActionsFor(recommendation.model.modelId).includes(recommendation.action) || preparingEngineModelIds.includes(recommendation.model.modelId)}
          engineComesWithRecommendedDownload={engineComesWithRecommendedDownload}
          onAction={() => void runRowAction(recommendation.action, recommendation.model)}
        />
      ) : null}
      {missingDefaultModelLabel ? (
        <p role="status" className="m-0 text-platform-caption text-[var(--cv-fg-secondary)]" data-testid="local-ai-default-model-not-installed">
          {settingsT("settings.localModels.defaultModelNotInstalled", { model: missingDefaultModelLabel })}</p>
      ) : null}
      {status === null && initialLoadBannerState === "failed" ? null : <section className={SETTINGS_GROUP_CLASS} data-testid="local-ai-library">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <h3 className={cn(SETTINGS_GROUP_TITLE_CLASS, "me-auto")}>{settingsT("settings.localModels.library.yourModels")}</h3>
          {freeRam != null && Number.isSafeInteger(freeRam) && freeRam >= 0 ? (
            <span className={SETTINGS_GROUP_TITLE_TRAILING_CLASS} data-testid="local-ai-free-ram">
              {settingsT("settings.localModels.runtime.freeRamLabel")} {formatCodevalancheDesktopLocalAiJobBytes(freeRam)}
            </span>
          ) : null}
          {storageUsedBytes > 0 ? (
            <span className={SETTINGS_GROUP_TITLE_TRAILING_CLASS} data-testid="local-ai-storage">
              {settingsT("settings.localModels.library.storage")} {formatCodevalancheDesktopLocalAiJobBytes(storageUsedBytes)}
            </span>
          ) : null}
        </div>
        {!myModelsStillLoading && downloads.renderInterruptedDownloads()}
        {myModelsStillLoading ? (
          <CodevalancheLocalModelsSkeleton
            label={settingsT("settings.localModels.preparingLocalAi")}
            rows={3}
            className="py-1"
          />
        ) : (
          <CodevalancheDesktopLocalAiLibraryList
            rowCount={rowCount} libraryCatalogModels={libraryCatalogModels} discoveryInstalls={discoveryInstalls}
            importedInstallations={importedInstallations} findJobForModel={findJobForModel} findAvailabilityForModel={findAvailabilityForModel}
            pendingActionsFor={pendingActionsFor} engineAvailable={Boolean(status?.available)} engineReachable={engineReachable}
            modelContexts={modelContexts} memoryPressure={memoryPressure}
            runtime={runtime} compatibility={compatibility} installedLaunch={installedLaunch} starterLaunch={starterLaunch}
            preparingEngineModelIds={preparingEngineModelIds} effectiveAppDefaultModelId={effectiveAppDefaultModelId}
            localArtifactByModelId={localArtifactByModelId} favoriteShortcut={favoriteShortcut}
            onRunEngineAction={(action, installerModel) => void runLocalAiAction(action, installerModel, undefined, { quiet: true })}
            onRunRowAction={runRowAction}
            onChooseDefaultModel={(chosen) => { setUseForNewConversationsError(null); setUseForNewConversationsModel(chosen) }}
            onRevealInstalledModel={(modelId) => void revealInstalledModel(modelId)}
            describeResult={describeResult}
            onRunLifecycleAction={(action, target) => void runImportedLifecycleAction(action, target)}
            onRemoveInstallation={removeImportedInstallation}
          />
        )}
        <CodevalancheDesktopLocalAiDownloadDetail {...downloadDetail} />
      </section>}
      <CodevalancheDesktopLocalAiMoreLinks
        embedded={embedded} hasStatus={Boolean(status)}
        onOpenDiscover={() => setView("discover")} onOpenAdvanced={() => setView("advanced")}
      />
      </>) : null}
      {view === "advanced" ? (
        <CodevalancheDesktopLocalAiAdvancedView
          status={status} runtime={runtime} hardware={hardware} inferenceRuntime={inferenceRuntime}
          runtimeSettings={runtimeSettings} modelRuntimeSettings={modelRuntimeSettings} installedModels={installedModels}
          effectiveAppDefaultModelId={effectiveAppDefaultModelId} missingDefaultModelLabel={missingDefaultModelLabel}
          storeUsage={storeUsage} installedBytes={installedBytes} legacyStores={legacyStores}
          orphanedModelDirectories={orphanedModelDirectories} reclaimingDirectories={reclaimingDirectories}
          importSourcePath={importSourcePath} setImportSourcePath={setImportSourcePath}
          importLabel={importLabel} setImportLabel={setImportLabel} importPending={importPending}
          importError={importError} setImportError={setImportError}
          confirmEngineRemoveOpen={confirmEngineRemoveOpen} setConfirmEngineRemoveOpen={setConfirmEngineRemoveOpen}
          engineRemovePending={engineRemovePending} engineRemoveError={engineRemoveError} setEngineRemoveError={setEngineRemoveError}
          onSelectDefaultModel={(model) => { setUseForNewConversationsError(null); setUseForNewConversationsModel(model) }}
          onRunRuntimePaneAction={runRuntimePaneAction} onSaveRuntimeSettings={saveLocalAiRuntimeSettings}
          onReclaimOrphanedDirectory={reclaimOrphanedModelDirectory} onRunImportModel={runImportModel}
          onConfirmRemoveEngine={confirmRemoveLocalAiEngine}
        />
      ) : null}
      <CodevalancheDesktopLocalAiDefaultConfirmDialog
        model={useForNewConversationsModel}
        isPending={useForNewConversationsModel !== null && pendingKeys.includes(`set_default:${useForNewConversationsModel.modelId}:`)}
        error={useForNewConversationsError}
        onClose={() => { setUseForNewConversationsModel(null); setUseForNewConversationsError(null) }}
        onConfirm={(model) => {
          void runLocalAiAction("set_default", model).then((result) => {
            if (result.ok) { setAppDefaultModelOverride(model.modelId); setUseForNewConversationsModel(null) }
            else setUseForNewConversationsError(technicalMessage(result))
          })
        }}
      />
    </div>
  )
}
