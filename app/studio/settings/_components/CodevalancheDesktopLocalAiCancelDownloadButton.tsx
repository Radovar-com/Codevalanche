"use client"

import { Spinner } from "@/app/_components/Spinner"
import { Button } from "@/components/ui/button"
import { X } from "@/components/ui/icons"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import type {
  CodevalancheDesktopLocalAiRuntimeCatalogModel,
  CodevalancheDesktopLocalAiStatus,
} from "@/lib/desktop/local-models"
import type {
  CodevalancheDesktopLocalAiBrowseInstallClient,
  CodevalancheDesktopLocalAiClientAction,
  CodevalancheDesktopLocalAiClientActionResult,
  CodevalancheDesktopLocalAiInstallJobClient,
} from "@/lib/ui/settings/codevalancheDesktopLocalAiSectionContracts"

/**
 * The × beside a running local model download (COR-L, owner 5 Dec 2026): on
 * the Hugging Face option row and on the progress line above the list. One
 * press cancels, with no question first, the way Codex and Claude do it; the
 * engine stops the transfer and removes the partial file. Its name says what
 * it does to a screen reader and in the hover hint.
 */
export function CodevalancheDesktopLocalAiCancelDownloadButton(input: {
  readonly onCancel: () => void
  readonly pending?: boolean
  readonly "data-testid"?: string
}) {
  const label = settingsT("settings.localModels.library.cancelDownload")
  return (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost"
      aria-label={label}
      title={label}
      aria-busy={input.pending || undefined}
      data-testid={input["data-testid"]}
      onClick={() => {
        if (!input.pending) input.onCancel()
      }}
    >
      {input.pending ? <Spinner className="size-[var(--cv-icon)]" /> : <X aria-hidden />}
    </Button>
  )
}

export function buildCodevalancheDesktopLocalAiDiscoveryDownloads(input: {
  readonly status: CodevalancheDesktopLocalAiStatus | null
  readonly browseInstalls: readonly CodevalancheDesktopLocalAiBrowseInstallClient[]
  readonly catalogModels: readonly CodevalancheDesktopLocalAiRuntimeCatalogModel[]
  readonly jobs: readonly CodevalancheDesktopLocalAiInstallJobClient[]
  readonly cancelingDownloadIds: readonly string[]
  readonly pendingActionsFor: (modelId: string) => readonly CodevalancheDesktopLocalAiClientAction[]
  readonly runLocalAiAction: (
    action: "resume" | "retry",
    install: CodevalancheDesktopLocalAiBrowseInstallClient,
  ) => Promise<CodevalancheDesktopLocalAiClientActionResult>
  readonly cancelDownloadJob: (job: CodevalancheDesktopLocalAiInstallJobClient) => Promise<void>
}) {
  const { status, browseInstalls, catalogModels, jobs } = input
  const { cancelingDownloadIds, pendingActionsFor, runLocalAiAction, cancelDownloadJob } = input

  // Discovery installs are listed as soon as the engine reports their tag.
  const installedTagSet = new Set((status?.installedModels ?? []).map((model) => model.name))
  const discoveryInstalls = browseInstalls.filter((install) => installedTagSet.has(install.tag))
  const interruptedDiscovery = browseInstalls.flatMap(install => {
    if (installedTagSet.has(install.tag) || catalogModels.some(model => model.modelId === install.modelId)) return []
    const job = jobs.find(candidate => candidate.modelId === install.modelId)
    return job && (job.status === "paused" || job.status === "failed") ? [{ install, job }] : []
  })
  const downloadDetailJob = jobs.find(job => (job.status === "queued" || job.status === "running")
    && job.completedBytes !== null && job.totalBytes !== null && job.totalBytes > 0) ?? null

  const renderInterruptedDownloads = () => interruptedDiscovery.map(({ install, job }) => {
    const paused = job.status === "paused"
    const action = paused ? "resume" : "retry"
    const pending = cancelingDownloadIds.includes(job.modelId) || pendingActionsFor(job.modelId).length > 0
    return (
      <div key={job.modelId} className="flex min-w-0 flex-wrap items-center gap-2 py-2"
        data-testid={`local-ai-discovery-interrupted-${job.modelId}`}>
        <span className="min-w-0 flex-1 break-words">{install.label}</span>
        <span className="text-platform-caption text-[var(--cv-fg-secondary)]">
          {paused ? settingsT("settings.localModels.library.paused", { percent: job.percent ?? 0 })
            : settingsT("settings.localModels.library.failed")}
          {!paused && job.percent != null ? ` · ${job.percent}%` : null}
        </span>
        <Button type="button" size="sm" variant="outline" disabled={pending}
          data-testid={`local-ai-discovery-${action}`}
          onClick={() => void runLocalAiAction(action, install)}>
          {settingsT(paused ? "settings.common.resume" : "common.retry")}
        </Button>
        <CodevalancheDesktopLocalAiCancelDownloadButton pending={pending}
          onCancel={() => void cancelDownloadJob(job)} data-testid="local-ai-discovery-cancel" />
      </div>
    )
  })

  return {
    discoveryInstalls,
    interruptedCount: interruptedDiscovery.length,
    renderInterruptedDownloads,
    downloadDetail: {
      job: downloadDetailJob,
      onCancel: (job: CodevalancheDesktopLocalAiInstallJobClient) => { void cancelDownloadJob(job) },
      cancelPending: downloadDetailJob ? cancelingDownloadIds.includes(downloadDetailJob.modelId) : false,
    },
  }
}
