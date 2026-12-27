"use client"

import { ChevronLeft, ChevronRight, MessageSquarePlus, Star, Download, FolderOpen, CircleStop } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { CodevalancheDesktopLocalAiCancelDownloadButton } from "./CodevalancheDesktopLocalAiCancelDownloadButton"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { BusyIndicator, EmptyState } from "@/components/ui/screen-states"
import { cn } from "@/lib/utils"
import type {
  CodevalancheDesktopLocalAiAvailabilityClient,
  CodevalancheDesktopLocalAiBrowseInstallClient,
  CodevalancheDesktopLocalAiClientAction,
  CodevalancheDesktopLocalAiClientActionResult,
  CodevalancheDesktopLocalAiCompatibilityClient,
  CodevalancheDesktopLocalAiImportedInstallationClient,
  CodevalancheDesktopLocalAiInferenceRuntimeClient,
  CodevalancheDesktopLocalAiInstallJobClient,
  CodevalancheDesktopLocalAiLocalArtifactClient,
  CodevalancheDesktopLocalAiModelContextClient,
  CodevalancheDesktopLocalAiRuntimeClient,
} from "@/lib/ui/settings/codevalancheDesktopLocalAiSectionContracts"
import type { CodevalancheDesktopLocalAiRuntimeCatalogModel } from "@/lib/desktop/local-models/index.ts"
import {
  isCodevalancheDesktopLocalAiInstalledLaunchWithheld,
  isCodevalancheDesktopLocalAiLaunchOfferable,
  type CodevalancheDesktopLocalAiInstalledLaunch,
  type CodevalancheDesktopLocalAiLaunchQualification,
} from "@/lib/desktop/local-models/index.ts"
import { createCodevalancheDesktopLocalAiErrorMessage } from "../../../../lib/ui/settings/codevalancheDesktopLocalAiErrorPresentation.ts"
import { describeCodevalancheSettingsMessagePlainly } from "./CodevalancheDesktopSettingsAtoms"
import { CodevalancheDesktopLocalAiLibraryRow } from "./CodevalancheDesktopLocalAiLibraryRow"
import {
  resolveCodevalancheLocalAiCatalogRow,
  resolveCodevalancheLocalAiUseKey,
} from "./codevalancheDesktopLocalAiLibraryModel"
import { formatCodevalancheLocalAiTokenCount, formatCodevalancheLocalModelDisplayName } from "@/lib/desktop/local-models/index.ts"
import { createCodevalancheLocalAiEngineInstallerModel } from "./CodevalancheDesktopLocalAiEngineControls"
import {
  formatCodevalancheDesktopLocalAiJobBytes,
  resolveCodevalancheDesktopLocalAiRowRuntimeControls,
  resolveCodevalancheDesktopLocalAiRowSizeLabel,
} from "./codevalancheDesktopLocalAiRowRuntimeControls"
import { humanizeCodevalancheDesktopLocalAiIssue } from "./codevalancheDesktopLocalAiSectionHelpers"
import {
  translateCodevalancheSettings as settingsT,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from "@/lib/ui/settings-layout-styles"

const LOCAL_AI_CARD_BODY_CLASS = "m-0 mt-1 max-w-[60ch] text-platform-caption text-[var(--cv-fg-muted)]"
const technicalMessage = createCodevalancheDesktopLocalAiErrorMessage

type FavoriteShortcut = {
  readonly canAdd: (modelId: string) => boolean
  readonly add: (modelId: string, name: string) => Promise<void>
} | null

export function CodevalancheDesktopLocalAiSectionHeader(input: {
  readonly view: "main" | "discover" | "advanced"
  readonly embedded: boolean
  readonly onBack: () => void
}) {
  if (input.view === "main") {
    if (input.embedded) return null
    return (
      <div className="space-y-2">
        <h2 className={SETTINGS_PAGE_TITLE_CLASS} data-testid="local-ai-title">{settingsT("settings.localModels.title")}</h2>
        <p className="max-w-[70ch] text-platform-caption text-[var(--cv-fg-secondary)]">{settingsT("settings.localModels.library.lead")}</p>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-2">
      <CodevalancheDesktopLocalAiBackButton onBack={input.onBack} />
      <h2 className={input.embedded ? SETTINGS_GROUP_TITLE_CLASS : SETTINGS_PAGE_TITLE_CLASS} data-testid="local-ai-subpage-title">
        {input.view === "discover" ? settingsT(input.embedded ? "settings.aiConnections.downloadModels" : "settings.localModels.library.findModel") : settingsT("settings.localModels.advanced")}
      </h2>
      {input.embedded ? null : <p className="max-w-[70ch] text-platform-caption text-[var(--cv-fg-secondary)]">
        {input.view === "discover" ? settingsT("settings.localModels.library.findModelBody") : settingsT("settings.localModels.library.advancedLead")}
      </p>}
    </div>
  )
}

export function CodevalancheDesktopLocalAiEngineDownBanner(input: {
  readonly isFixingRuntime: boolean
  readonly fixAction: CodevalancheDesktopLocalAiClientAction
  readonly onFix: (action: CodevalancheDesktopLocalAiClientAction) => void
}) {
  return (
    <div className={cn(SETTINGS_CARD_CLASS, "flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-4")} data-testid="local-ai-engine-down">
      <div className="min-w-0">
        <strong className={cn(SETTINGS_ROW_LABEL_CLASS, "block")}>{settingsT("settings.localModels.library.engineDown")}</strong>
        <p className={LOCAL_AI_CARD_BODY_CLASS}>{settingsT("settings.localModels.library.engineDownBody")}</p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-busy={input.isFixingRuntime || undefined}
        data-testid="local-ai-fix-engine"
        onClick={() => {
          if (input.isFixingRuntime) return
          input.onFix(input.fixAction)
        }}
      >
        {input.isFixingRuntime ? <BusyIndicator decorative /> : null}
        {settingsT("settings.localModels.fixIt")}</Button>
    </div>
  )
}

export function CodevalancheDesktopLocalAiInferenceBanner(input: {
  readonly inferenceRuntime: CodevalancheDesktopLocalAiInferenceRuntimeClient | null
  readonly installingInferenceRuntime: boolean
  readonly engineComesWithRecommendedDownload: boolean
  readonly onInstallInferenceRuntime: () => void
}) {
  if (!input.inferenceRuntime || input.inferenceRuntime.status === "ready") return null
  const progress = input.inferenceRuntime.installProgress ?? null
  if (input.installingInferenceRuntime || progress) {
    const percent = progress ? Math.max(0, Math.min(100, Math.round(progress.percent))) : null
    const hasBytes = progress !== null && progress.totalBytes > 0
    return (
      <div className={cn(SETTINGS_CARD_CLASS, "flex min-w-0 items-start gap-3 px-4 py-4")} role="status" data-testid="local-ai-inference-runtime-installing">
        <span className="mt-1 inline-flex shrink-0">
          <BusyIndicator decorative />
        </span>
        <div className="min-w-0 flex-1 space-y-2">
          <strong className={cn(SETTINGS_ROW_LABEL_CLASS, "block")}>{settingsT("settings.localModels.inferenceRuntimeInstallingTitle")}</strong>
          <p className={LOCAL_AI_CARD_BODY_CLASS}>
            {settingsT("settings.localModels.inferenceRuntimeInstallingBody")}</p>
          <div
            className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--cv-border)]"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
            data-testid="local-ai-inference-runtime-progress"
          >
            <div
              className="h-full rounded-full bg-[var(--cv-accent)] transition-[width] duration-200"
              style={{ width: `${percent ?? 8}%` }}
            />
          </div>
          {hasBytes && percent !== null ? (
            <p className="m-0 text-platform-caption text-[var(--cv-fg-muted)]" data-testid="local-ai-inference-runtime-progress-label">
              {settingsT("settings.localModels.inferenceRuntimeInstallingProgress", {
                downloaded: formatCodevalancheDesktopLocalAiJobBytes(progress.completedBytes),
                total: formatCodevalancheDesktopLocalAiJobBytes(progress.totalBytes),
                percent: String(percent),
              })}
            </p>
          ) : null}
        </div>
      </div>
    )
  }
  if (input.engineComesWithRecommendedDownload) return null
  return (
    <div className={cn(SETTINGS_CARD_CLASS, "flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-4")} data-testid="local-ai-inference-runtime-prerequisite">
      <div className="min-w-0">
        <strong className={cn(SETTINGS_ROW_LABEL_CLASS, "block")}>{settingsT("settings.localModels.inferenceRuntimeRequiredTitle")}</strong>
        <p className={LOCAL_AI_CARD_BODY_CLASS}>
          {input.inferenceRuntime.installable
            ? settingsT("settings.localModels.inferenceRuntimeRequiredBody")
            : settingsT("settings.localModels.inferenceRuntimeUnavailableBody")}
        </p>
      </div>
      {input.inferenceRuntime.installable ? (
        <Button
          type="button"
          size="sm"
          onClick={input.onInstallInferenceRuntime}
          data-testid="local-ai-install-inference-runtime"
        >
          {settingsT("settings.localModels.installInferenceRuntime")}
        </Button>
      ) : null}
    </div>
  )
}

export function CodevalancheDesktopLocalAiRecommendationCard(input: {
  readonly model: CodevalancheDesktopLocalAiRuntimeCatalogModel
  readonly action: "pull" | "start_model"
  readonly sizeLabel: string
  readonly pending: boolean
  readonly engineComesWithRecommendedDownload: boolean
  readonly onAction: () => void
}) {
  return (
    <div className={cn(SETTINGS_CARD_CLASS, "flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-4")} data-testid="local-ai-recommendation">
      <div className="min-w-0">
        <p className="m-0 text-platform-caption text-[var(--cv-fg-muted)]">{settingsT("settings.localModels.library.bestForPc")}</p>
        <strong className={cn(SETTINGS_GROUP_TITLE_CLASS, "block")}>{formatCodevalancheLocalModelDisplayName(input.model.label)}</strong>
        <p className={LOCAL_AI_CARD_BODY_CLASS}>
          {input.model.installed
            ? settingsT(resolveCodevalancheLocalAiUseKey(input.model))
            : settingsT(input.engineComesWithRecommendedDownload
              ? "settings.localModels.library.bestWhyDownloadWithEngine"
              : "settings.localModels.library.bestWhyDownload", { size: input.sizeLabel })}
        </p>
      </div>
      <Button
        type="button"
        size="sm"
        aria-busy={input.pending || undefined}
        data-testid="local-ai-recommendation-action"
        onClick={() => {
          if (!input.pending) input.onAction()
        }}
      >
        {input.pending ? <BusyIndicator decorative /> : null}
        {input.action === "pull" ? settingsT("settings.localModels.library.download") : settingsT("settings.localModels.start")}
      </Button>
    </div>
  )
}

export function CodevalancheDesktopLocalAiDownloadDetail(input: {
  readonly job: CodevalancheDesktopLocalAiInstallJobClient | null
  /** COR-L: the × at the end of the line cancels this download. */
  readonly onCancel?: (job: CodevalancheDesktopLocalAiInstallJobClient) => void
  readonly cancelPending?: boolean
}) {
  const job = input.job
  if (!job) return null
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-platform-caption text-[var(--cv-fg-muted)]" data-testid="local-ai-download-detail">
      <span className="h-1 w-[calc(var(--cv-u)*176)] shrink-0 overflow-hidden rounded-[var(--cv-radius-pill)] bg-[var(--cv-surface-raised)]" aria-hidden>
        <span className="block h-full bg-[var(--cv-accent)]" style={{ width: `${Math.max(2, Math.min(100, job.percent ?? 0))}%` }} />
      </span>
      <span className="min-w-0">
        {settingsT(job.resumable ? "settings.localModels.library.downloadDetail" : "settings.localModels.library.downloadDetailShort", {
          model: formatCodevalancheLocalModelDisplayName(job.label),
          done: formatCodevalancheDesktopLocalAiJobBytes(job.completedBytes ?? 0),
          total: formatCodevalancheDesktopLocalAiJobBytes(job.totalBytes ?? 0),
        })}
      </span>
      {input.onCancel ? (
        <CodevalancheDesktopLocalAiCancelDownloadButton
          pending={input.cancelPending}
          onCancel={() => input.onCancel?.(job)}
          data-testid="local-ai-download-detail-cancel"
        />
      ) : null}
    </div>
  )
}

function localAiControlNote(
  controls: ReturnType<typeof resolveCodevalancheDesktopLocalAiRowRuntimeControls>,
  compatibility: CodevalancheDesktopLocalAiCompatibilityClient | null,
) {
  if (controls.status === "busy") return settingsT("settings.localModels.thisModelIsAnsweringARequestRightNow")
  if (controls.runtimeHoldsModel) return null
  if (compatibility?.verdict === "blocked") return settingsT("settings.localModels.incompatibleBuild")
  return controls.primaryControl === "start" && controls.primaryReason
    ? translateCodevalancheSettingsMessage(controls.primaryReason) : null
}

function CodevalancheDesktopLocalAiCatalogRow(input: {
  readonly model: CodevalancheDesktopLocalAiRuntimeCatalogModel
  readonly context: CodevalancheDesktopLocalAiModelContextClient | undefined
  readonly memoryPressure: boolean
  readonly job: CodevalancheDesktopLocalAiInstallJobClient | null
  readonly availabilityEntry: CodevalancheDesktopLocalAiAvailabilityClient | null
  readonly pendingActions: readonly CodevalancheDesktopLocalAiClientAction[]
  readonly engineAvailable: boolean
  readonly engineReachable: boolean
  readonly runtime: CodevalancheDesktopLocalAiRuntimeClient | null
  readonly compatibilityEntry: CodevalancheDesktopLocalAiCompatibilityClient | null
  readonly installedLaunch: readonly CodevalancheDesktopLocalAiInstalledLaunch[] | null
  readonly starterLaunch: { readonly modelId: string; readonly qualification: CodevalancheDesktopLocalAiLaunchQualification } | null
  readonly preparingEngine: boolean
  readonly effectiveAppDefaultModelId: string | null
  readonly localArtifact: CodevalancheDesktopLocalAiLocalArtifactClient | undefined
  readonly favoriteShortcut: FavoriteShortcut
  readonly onRunEngineAction: (action: "restart_engine" | "recover_runtime", model: CodevalancheDesktopLocalAiRuntimeCatalogModel) => void
  readonly onRunRowAction: (action: CodevalancheDesktopLocalAiClientAction, model: CodevalancheDesktopLocalAiRuntimeCatalogModel) => Promise<CodevalancheDesktopLocalAiClientActionResult>
  readonly onChooseDefaultModel: (model: CodevalancheDesktopLocalAiRuntimeCatalogModel) => void
  readonly onRevealInstalledModel: (modelId: string) => void
  readonly describeResult: (result: CodevalancheDesktopLocalAiClientActionResult) => { readonly ok: boolean; readonly error?: string }
}) {
  const { model, job, pendingActions } = input
  const jobActive = job?.status === "queued" || job?.status === "running"
  const downloadBusy = jobActive || pendingActions.some((action) => ["pull", "update", "resume", "retry"].includes(action))
  const modelRuntime = input.runtime?.tag === model.tag ? input.runtime : null
  const controls = resolveCodevalancheDesktopLocalAiRowRuntimeControls({
    installed: model.installed,
    engineAvailable: input.engineAvailable,
    downloadBusy,
    rowPending: pendingActions.length > 0,
    runtime: modelRuntime,
    compatibility: input.compatibilityEntry,
    engineReachable: input.engineReachable,
  })
  const launchWithheld = model.installed
    ? isCodevalancheDesktopLocalAiInstalledLaunchWithheld(input.installedLaunch, { modelId: model.modelId, tag: model.tag })
    : input.starterLaunch?.modelId === model.modelId && !isCodevalancheDesktopLocalAiLaunchOfferable(input.starterLaunch.qualification)
  const visibleJob = job && (job.status === "queued" || job.status === "running" || job.status === "paused" || job.status === "failed")
    ? job : null
  const row = resolveCodevalancheLocalAiCatalogRow({
    installed: model.installed,
    downloadable: model.downloadable && !model.cloudOnly,
    job: visibleJob,
    controls: { ...controls, primaryDisabled: controls.primaryDisabled && !pendingActions.includes("start_model") },
    launchWithheld,
    isDefault: input.effectiveAppDefaultModelId === model.modelId,
    updateAvailable: model.installed && input.localArtifact?.updateAvailable === true,
    pendingActions,
    preparingEngine: input.preparingEngine,
  })
  const runtimeIssue = modelRuntime?.error?.message?.trim() || modelRuntime?.recoveryReason?.trim()
    ? describeCodevalancheSettingsMessagePlainly(
      technicalMessage(modelRuntime?.error ?? modelRuntime?.recoveryReason),
      "settings.localModels.issue.runtime",
    )
    : null
  const planned = input.context?.source === "load_plan" ? input.context.effectiveContextTokens : null
  const context = planned && Number.isSafeInteger(planned) && planned > 0
    ? settingsT("settings.localModels.discover.detailsContext") + " " + formatCodevalancheLocalAiTokenCount(planned)
    : null
  const withheldDownload = !model.installed && launchWithheld && visibleJob !== null
  const failedJobIssue = visibleJob?.status === "failed" ? humanizeCodevalancheDesktopLocalAiIssue(visibleJob.error, null) : null
  const note = input.preparingEngine
    ? settingsT("settings.localModels.preparingLocalAi")
    : withheldDownload
      ? settingsT("settings.localModels.cannotStartHere")
      : model.installed && launchWithheld && controls.primaryControl !== "unload"
        ? settingsT("settings.localModels.cannotStartHereInstalled")
        : visibleJob?.status === "failed" && visibleJob.error
          ? failedJobIssue ?? settingsT("settings.localModels.downloadFailed")
          : runtimeIssue ?? localAiControlNote(controls, input.compatibilityEntry)
  const noteDetail = note && visibleJob?.status === "failed" && visibleJob.error?.trim() && !failedJobIssue && !input.preparingEngine && !launchWithheld
    ? settingsT("settings.localModels.technicalFailure", { error: visibleJob.error.trim() })
    : null
  const sizeLabel = resolveCodevalancheDesktopLocalAiRowSizeLabel(model, input.availabilityEntry)
  const primary = row.primary
  const warnSize = input.memoryPressure && primary?.action === "start_model"
  return (
    <CodevalancheDesktopLocalAiLibraryRow
      testId={`local-ai-model-${model.modelId}`}
      name={formatCodevalancheLocalModelDisplayName(model.label)}
      use={[settingsT(resolveCodevalancheLocalAiUseKey(model)), context].filter(Boolean).join(" · ")}
      size={sizeLabel}
      state={warnSize ? settingsT("settings.localModels.discover.fitTooLarge") : settingsT(row.state.key, row.state.values)}
      tone={warnSize ? "attention" : row.tone}
      note={note}
      noteDetail={noteDetail}
      primary={primary ? {
        label: settingsT(primary.label),
        emphasis: primary.emphasis,
        pending: row.primaryPending,
        testId: `local-ai-${primary.action}-${model.modelId}`,
        onClick: () => {
          if (primary.action === "restart_engine" || primary.action === "recover_runtime") {
            input.onRunEngineAction(primary.action, createCodevalancheLocalAiEngineInstallerModel())
          } else {
            void input.onRunRowAction(primary.action, model)
          }
        },
      } : null}
      menu={[
        ...(row.menu.useForNewConversations ? [{
          id: "default",
          icon: MessageSquarePlus,
          label: settingsT("settings.localModels.useForNewConversations"),
          testId: `local-ai-use-for-new-conversations-${model.modelId}`,
          onSelect: () => input.onChooseDefaultModel(model),
        }] : []),
        ...(model.installed && input.favoriteShortcut?.canAdd(model.modelId) ? [{
          id: "favorite",
          icon: Star,
          label: settingsT("settings.localModels.library.addToFavorites"),
          testId: `local-ai-add-favorite-${model.modelId}`,
          onSelect: () => void input.favoriteShortcut?.add(model.modelId, formatCodevalancheLocalModelDisplayName(model.label)),
        }] : []),
        ...(row.menu.update ? [{
          id: "update",
          icon: Download,
          label: settingsT("settings.localModels.library.update", { size: sizeLabel }),
          testId: `local-ai-update-${model.modelId}`,
          onSelect: () => void input.onRunRowAction("update", model),
        }] : []),
        ...(row.menu.showInFolder ? [{
          id: "folder",
          icon: FolderOpen,
          label: settingsT("settings.localModels.library.showInFolder"),
          testId: `local-ai-reveal-${model.modelId}`,
          onSelect: () => input.onRevealInstalledModel(model.modelId),
        }] : []),
        ...(row.menu.cancelDownload ? [{
          id: "cancel",
          icon: CircleStop,
          label: settingsT("settings.localModels.library.cancelDownload"),
          testId: `local-ai-cancel-${model.modelId}`,
          onSelect: () => void input.onRunRowAction("cancel", model),
        }] : []),
      ]}
      remove={row.menu.remove ? {
        objectName: `${model.label} (${sizeLabel})`,
        onConfirm: async () => input.describeResult(await input.onRunRowAction("remove", model)),
      } : null}
    />
  )
}

function CodevalancheDesktopLocalAiRegistryRow(input: {
  readonly installation: CodevalancheDesktopLocalAiImportedInstallationClient
  readonly use: string
  readonly pendingActions: readonly CodevalancheDesktopLocalAiClientAction[]
  readonly engineAvailable: boolean
  readonly engineReachable: boolean
  readonly runtime: CodevalancheDesktopLocalAiRuntimeClient | null
  readonly compatibilityEntry: CodevalancheDesktopLocalAiCompatibilityClient | null
  readonly installedLaunch: readonly CodevalancheDesktopLocalAiInstalledLaunch[] | null
  readonly favoriteShortcut: FavoriteShortcut
  readonly onRunLifecycleAction: (action: "start_model" | "stop_model", installation: CodevalancheDesktopLocalAiImportedInstallationClient) => void
  readonly onRevealInstalledModel: (modelId: string) => void
  readonly onRemoveInstallation: (installation: CodevalancheDesktopLocalAiImportedInstallationClient) => Promise<{ readonly ok: boolean; readonly error?: string | null }>
}) {
  const { installation, pendingActions } = input
  const modelRuntime = input.runtime?.tag === installation.tag ? input.runtime : null
  const controls = resolveCodevalancheDesktopLocalAiRowRuntimeControls({
    installed: true,
    engineAvailable: input.engineAvailable,
    downloadBusy: false,
    rowPending: pendingActions.length > 0,
    runtime: modelRuntime,
    compatibility: input.compatibilityEntry,
    engineReachable: input.engineReachable,
  })
  const launchWithheld = isCodevalancheDesktopLocalAiInstalledLaunchWithheld(input.installedLaunch, {
    modelId: installation.modelId,
    tag: installation.tag,
  })
  const row = resolveCodevalancheLocalAiCatalogRow({
    installed: true,
    downloadable: false,
    job: null,
    controls: { ...controls, primaryDisabled: controls.primaryDisabled && !pendingActions.includes("start_model") },
    launchWithheld,
    isDefault: true,
    updateAvailable: false,
    pendingActions,
    preparingEngine: false,
  })
  const primary = row.primary
  const lifecycle = primary && (primary.action === "start_model" || primary.action === "stop_model") ? primary.action : null
  const sizeLabel = installation.sizeBytes > 0 ? formatCodevalancheDesktopLocalAiJobBytes(installation.sizeBytes) : null
  return (
    <CodevalancheDesktopLocalAiLibraryRow
      testId={`local-ai-model-${installation.modelId}`}
      name={formatCodevalancheLocalModelDisplayName(installation.label)}
      use={input.use}
      size={sizeLabel}
      state={settingsT(row.state.key, row.state.values)}
      tone={row.tone}
      note={launchWithheld && controls.primaryControl !== "unload"
        ? settingsT("settings.localModels.cannotStartHereInstalled") : localAiControlNote(controls, input.compatibilityEntry)}
      primary={primary && lifecycle ? {
        label: settingsT(primary.label),
        emphasis: primary.emphasis,
        pending: row.primaryPending,
        testId: `local-ai-${lifecycle}-${installation.modelId}`,
        onClick: () => input.onRunLifecycleAction(lifecycle, installation),
      } : null}
      menu={[...(input.favoriteShortcut?.canAdd(installation.modelId) ? [{
        id: "favorite",
        icon: Star,
        label: settingsT("settings.localModels.library.addToFavorites"),
        testId: `local-ai-add-favorite-${installation.modelId}`,
        onSelect: () => void input.favoriteShortcut?.add(installation.modelId, formatCodevalancheLocalModelDisplayName(installation.label)),
      }] : []), {
        id: "folder",
        icon: FolderOpen,
        label: settingsT("settings.localModels.library.showInFolder"),
        testId: `local-ai-reveal-${installation.modelId}`,
        onSelect: () => input.onRevealInstalledModel(installation.modelId),
      }]}
      remove={row.menu.remove ? {
        objectName: sizeLabel ? `${installation.label} (${sizeLabel})` : installation.label,
        onConfirm: () => input.onRemoveInstallation(installation),
      } : null}
    />
  )
}

export function CodevalancheDesktopLocalAiDefaultConfirmDialog(input: {
  readonly model: CodevalancheDesktopLocalAiRuntimeCatalogModel | null
  readonly isPending: boolean
  readonly error: CodevalancheSettingsMessage | null
  readonly onClose: () => void
  readonly onConfirm: (model: CodevalancheDesktopLocalAiRuntimeCatalogModel) => void
}) {
  return (
    <ConfirmDialog
      open={input.model !== null}
      onOpenChange={(open) => {
        if (!open) input.onClose()
      }}
      title={settingsT("settings.localModels.confirmUseForNewConversationsTitle", {
        model: input.model?.label ?? "",
      })}
      objectName={input.model?.label}
      description={settingsT("settings.localModels.confirmUseForNewConversationsDescription")}
      confirmLabel={settingsT("settings.localModels.useThisModel")}
      destructive={false}
      isPending={input.isPending}
      error={input.error ? translateCodevalancheSettingsMessage(input.error) : null}
      onConfirm={() => {
        if (input.model) input.onConfirm(input.model)
      }}
      testId="local-ai-use-for-new-conversations-confirm"
    />
  )
}

/** A row that opens another view of Local Models: a title, one line, a chevron. */
function CodevalancheDesktopLocalAiLinkRow(input: {
  readonly title: string
  readonly body: string
  readonly testId: string
  readonly onClick: () => void
}) {
  return (
    <Button
      type="button"
      variant="native"
      size="unstyled"
      className={cn(SETTINGS_CARD_CLASS, "flex w-full min-w-0 items-center justify-between gap-4 px-4 py-4 text-start ui-hover-surface")}
      onClick={input.onClick}
      data-testid={input.testId}
    >
      <span className="flex min-w-0 flex-col">
        <strong className={SETTINGS_ROW_LABEL_CLASS}>{input.title}</strong>
        <span className="text-platform-caption text-[var(--cv-fg-muted)]">{input.body}</span>
      </span>
      <ChevronRight className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)] rtl:rotate-180" aria-hidden />
    </Button>
  )
}

/** Back from Find a model or Advanced to the Local Models page. */
function CodevalancheDesktopLocalAiBackButton(input: { readonly onBack: () => void }) {
  return (
    <Button type="button" variant="ghost" size="sm" className="-ms-2 self-start" onClick={input.onBack} data-testid="local-ai-back">
      <ChevronLeft className="size-[var(--cv-icon)] rtl:rotate-180" aria-hidden />
      {settingsT("settings.localModels.title")}
    </Button>
  )
}

export function CodevalancheDesktopLocalAiLibraryList(input: {
  readonly rowCount: number
  readonly modelContexts: readonly CodevalancheDesktopLocalAiModelContextClient[]
  readonly memoryPressure: ReadonlySet<string>
  readonly libraryCatalogModels: readonly CodevalancheDesktopLocalAiRuntimeCatalogModel[]
  readonly discoveryInstalls: readonly CodevalancheDesktopLocalAiBrowseInstallClient[]
  readonly importedInstallations: readonly CodevalancheDesktopLocalAiImportedInstallationClient[]
  readonly findJobForModel: (modelId: string) => CodevalancheDesktopLocalAiInstallJobClient | null
  readonly findAvailabilityForModel: (modelId: string) => CodevalancheDesktopLocalAiAvailabilityClient | null
  readonly pendingActionsFor: (modelId: string) => readonly CodevalancheDesktopLocalAiClientAction[]
  readonly engineAvailable: boolean
  readonly engineReachable: boolean
  readonly runtime: CodevalancheDesktopLocalAiRuntimeClient | null
  readonly compatibility: readonly CodevalancheDesktopLocalAiCompatibilityClient[]
  readonly installedLaunch: readonly CodevalancheDesktopLocalAiInstalledLaunch[] | null
  readonly starterLaunch: { readonly modelId: string; readonly qualification: CodevalancheDesktopLocalAiLaunchQualification } | null
  readonly preparingEngineModelIds: readonly string[]
  readonly effectiveAppDefaultModelId: string | null
  readonly localArtifactByModelId: ReadonlyMap<string, CodevalancheDesktopLocalAiLocalArtifactClient>
  readonly favoriteShortcut: FavoriteShortcut
  readonly onRunEngineAction: (action: "restart_engine" | "recover_runtime", model: CodevalancheDesktopLocalAiRuntimeCatalogModel) => void
  readonly onRunRowAction: (action: CodevalancheDesktopLocalAiClientAction, model: CodevalancheDesktopLocalAiRuntimeCatalogModel) => Promise<CodevalancheDesktopLocalAiClientActionResult>
  readonly onChooseDefaultModel: (model: CodevalancheDesktopLocalAiRuntimeCatalogModel) => void
  readonly onRevealInstalledModel: (modelId: string) => void
  readonly describeResult: (result: CodevalancheDesktopLocalAiClientActionResult) => { readonly ok: boolean; readonly error?: string }
  readonly onRunLifecycleAction: (action: "start_model" | "stop_model", installation: CodevalancheDesktopLocalAiImportedInstallationClient) => void
  readonly onRemoveInstallation: (installation: CodevalancheDesktopLocalAiImportedInstallationClient) => Promise<{ readonly ok: boolean; readonly error?: string | null }>
}) {
  return (
    <div className={SETTINGS_CARD_CLASS}>
      {input.rowCount === 0 ? (
        <EmptyState
          variant="inline"
          as="p"
          className="m-0 px-4 py-4 text-platform-caption text-[var(--cv-fg-muted)]"
          testId="local-ai-my-models-empty"
          message={settingsT("settings.localModels.library.noModelsYet")}
        />
      ) : (
        <ul className="m-0 list-none p-0">
          {input.libraryCatalogModels.map((model) => (
            <CodevalancheDesktopLocalAiCatalogRow
              key={model.modelId}
              model={model}
              context={input.modelContexts.find(entry => entry.modelId === model.modelId)}
              memoryPressure={input.memoryPressure.has(model.modelId)}
              job={input.findJobForModel(model.modelId)}
              availabilityEntry={input.findAvailabilityForModel(model.modelId)}
              pendingActions={input.pendingActionsFor(model.modelId)}
              engineAvailable={input.engineAvailable}
              engineReachable={input.engineReachable}
              runtime={input.runtime}
              compatibilityEntry={input.compatibility.find((entry) => entry.modelId === model.modelId) ?? null}
              installedLaunch={input.installedLaunch}
              starterLaunch={input.starterLaunch}
              preparingEngine={input.preparingEngineModelIds.includes(model.modelId)}
              effectiveAppDefaultModelId={input.effectiveAppDefaultModelId}
              localArtifact={input.localArtifactByModelId.get(model.modelId)}
              favoriteShortcut={input.favoriteShortcut}
              onRunEngineAction={input.onRunEngineAction}
              onRunRowAction={input.onRunRowAction}
              onChooseDefaultModel={input.onChooseDefaultModel}
              onRevealInstalledModel={input.onRevealInstalledModel}
              describeResult={input.describeResult}
            />
          ))}
          {input.discoveryInstalls.map((install) => {
            const installation: CodevalancheDesktopLocalAiImportedInstallationClient = {
              tag: install.tag,
              modelId: install.modelId,
              label: install.label,
              sizeBytes: install.sizeBytes,
              architecture: install.architecture,
              importedAt: install.registeredAt,
              source: "discovery",
            }
            return (
              <CodevalancheDesktopLocalAiRegistryRow
                key={installation.modelId}
                installation={installation}
                use={settingsT("settings.localModels.library.fromFindModel")}
                pendingActions={input.pendingActionsFor(installation.modelId)}
                engineAvailable={input.engineAvailable}
                engineReachable={input.engineReachable}
                runtime={input.runtime}
                compatibilityEntry={input.compatibility.find((entry) => entry.modelId === installation.modelId) ?? null}
                installedLaunch={input.installedLaunch}
                favoriteShortcut={input.favoriteShortcut}
                onRunLifecycleAction={input.onRunLifecycleAction}
                onRevealInstalledModel={input.onRevealInstalledModel}
                onRemoveInstallation={input.onRemoveInstallation}
              />
            )
          })}
          {input.importedInstallations.map((installation) => (
            <CodevalancheDesktopLocalAiRegistryRow
              key={installation.modelId}
              installation={installation}
              use={settingsT("settings.localModels.library.importedFile")}
              pendingActions={input.pendingActionsFor(installation.modelId)}
              engineAvailable={input.engineAvailable}
              engineReachable={input.engineReachable}
              runtime={input.runtime}
              compatibilityEntry={input.compatibility.find((entry) => entry.modelId === installation.modelId) ?? null}
              installedLaunch={input.installedLaunch}
              favoriteShortcut={input.favoriteShortcut}
              onRunLifecycleAction={input.onRunLifecycleAction}
              onRevealInstalledModel={input.onRevealInstalledModel}
              onRemoveInstallation={input.onRemoveInstallation}
            />
          ))}
        </ul>
      )}
    </div>
  )
}

export function CodevalancheDesktopLocalAiMoreLinks(input: {
  readonly embedded: boolean
  readonly hasStatus: boolean
  readonly onOpenDiscover: () => void
  readonly onOpenAdvanced: () => void
}) {
  return (
    <section className={SETTINGS_GROUP_CLASS}>
      {input.embedded ? null : <>
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.localModels.library.moreModels")}</h3>
        <CodevalancheDesktopLocalAiLinkRow
          title={settingsT("settings.localModels.library.findModel")}
          body={settingsT("settings.localModels.library.findModelBody")}
          testId="local-ai-open-discover"
          onClick={input.onOpenDiscover}
        />
      </>}
      {input.hasStatus ? (
        <CodevalancheDesktopLocalAiLinkRow
          title={settingsT("settings.localModels.advanced")}
          body={settingsT("settings.localModels.library.advancedBody")}
          testId="local-ai-open-advanced"
          onClick={input.onOpenAdvanced}
        />
      ) : null}
    </section>
  )
}
