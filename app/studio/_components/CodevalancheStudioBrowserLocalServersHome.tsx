"use client"

import { CodevalancheVisualProofOption } from "./CodevalancheVisualProof"

import { Button } from "@/components/ui/button"
import { Card, CardButton, CardTitle, CardDescription } from "@/components/ui/card"
import { AgentStatusDot } from "@/components/ui/status"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useEffect, useMemo, useRef, useState } from "react"
import { RefreshCw } from "@/components/ui/icons"
import type { CodevalancheWorkspacePreviewSession } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import { LoadingState, EmptyState, ErrorState } from "@/components/ui/screen-states"
import { createCodevalancheStudioProjectLocalServerReader, type ProjectLocalServerObservation } from "./codevalancheStudioProjectLocalServers"
import { requestCodevalancheStudioWorkspacePreviewRefresh } from "./codevalancheStudioWorkspacePreviewRefresh"

const LOCAL_SERVERS_REFRESH_MS = 5_000

/** The blank tab can open the project's only verified server. */
export function CodevalancheStudioBrowserLocalServersHome(input: {
  workspaceId?: string
  previewSession: CodevalancheWorkspacePreviewSession | null
  onOpenUrl: (url: string) => void
  onOpenDetectedUrl?: (url: string) => void
  onOpenPreviewTab: () => void
}) {
  const workspaceId = input.workspaceId ?? ""
  const readServers = useMemo(() => createCodevalancheStudioProjectLocalServerReader(workspaceId), [workspaceId])
  const [observation, setObservation] = useState<(ProjectLocalServerObservation & { workspaceId: string }) | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const autoOpened = useRef(false)
  const current = observation?.workspaceId === workspaceId ? observation : null
  const servers = current?.servers ?? []
  const launchServers = current?.launchServers ?? []
  const isLoading = Boolean(workspaceId) && current === null
  const scanFailed = current?.failed === true

  useEffect(() => {
    if (!workspaceId) return
    const controller = new AbortController()
    const cancelPoll = startVisibleCompletionScheduledBrowserPoll(async () => {
      requestCodevalancheStudioWorkspacePreviewRefresh(workspaceId)
      const result = await readServers(controller.signal)
      if (controller.signal.aborted) return
      setObservation((previous) => result.failed && previous?.workspaceId === workspaceId
        && result.servers.length === 0 && result.launchServers.length === 0
        ? { ...previous, failed: true, autoOpenUrl: null }
        : { workspaceId, ...result })
    }, LOCAL_SERVERS_REFRESH_MS)
    return () => {
      controller.abort()
      cancelPoll()
    }
  }, [readServers, refreshKey, workspaceId])

  function retry() {
    setRefreshKey((current) => current + 1)
  }

  const runningPreviewUrl =
    input.previewSession?.workspaceId === workspaceId && input.previewSession.status === "running"
      ? input.previewSession.url
      : null
  const appPorts = new Set(servers.flatMap((server) => server.ports))
  const declaredServers = launchServers.filter((server) => !appPorts.has(server.port))
  const hasRows = Boolean(runningPreviewUrl) || servers.length > 0 || declaredServers.length > 0
  const detectedUrl = runningPreviewUrl ? null : current?.autoOpenUrl
  const onOpenDetectedUrl = input.onOpenDetectedUrl
  useEffect(() => {
    if (!detectedUrl || !onOpenDetectedUrl || autoOpened.current) return
    autoOpened.current = true
    onOpenDetectedUrl(detectedUrl)
  }, [detectedUrl, onOpenDetectedUrl])

  return (
    <div
      data-testid="codevalanche-browser-local-servers-home"
      className="min-h-0 flex-1 overflow-auto px-8 py-8"
    >
      <div className="mx-auto flex min-h-full w-full max-w-[var(--cv-size-dialog-roomy)] flex-col">
        <div className="flex shrink-0 items-center justify-between">
          <div className="text-platform-label font-medium text-[var(--cv-fg-muted)]">{studioT("studio.remaining.local")}</div>
          {!(isLoading) ? <Button variant="native" size="unstyled"
            type="button"
            aria-label={studioT("studio.remaining.refreshLocalServers")}
            title={studioT("studio.remaining.refreshLocalServers")}

            onClick={retry}
            className="grid h-8 w-8 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] transition-colors hover:bg-[var(--codevalanche-neutral-100)] hover:text-[var(--codevalanche-neutral-700)] disabled:text-[var(--codevalanche-neutral-300)] dark:hover:bg-[var(--codevalanche-neutral-800)]"
          >
            <RefreshCw className="size-[var(--cv-icon)]" />
          </Button> : ((isLoading) ? <span role="status" >{studioT("studio.core.loading")}</span> : null)}
        </div>

        {workspaceId ? <CodevalancheVisualProofOption workspaceId={workspaceId} /> : null}

        {scanFailed ? <ErrorState presentation="panel" message={studioT("studio.remaining.localServersScanFailed")} retryLabel={studioT("studio.core.retry")} onRetry={retry} testId="codevalanche-browser-local-servers-scan-failed" /> : null}
        {!hasRows ? (
          <div className="flex min-h-0 flex-1 flex-col justify-center py-8">
            {isLoading ? <LoadingState label={studioT("studio.remaining.scanningLocalServers")} />
              : !scanFailed ? <EmptyState message={studioT("studio.remaining.noLocalServers")} actionLabel={studioT("studio.remaining.refreshLocalServers")} onAction={retry} /> : null}
          </div>
        ) : (
          <div className="mt-4 flex flex-col gap-2 pb-6">
            {runningPreviewUrl ? (
              <LocalServerRow
                key="workspace-preview"
                testId="codevalanche-browser-home-preview-row"
                label={studioT("studio.remaining.workspacePreview")}
                detail={runningPreviewUrl.replace(/^https?:\/\//, "")}
                thumbnailLabel={studioT("studio.remaining.workspacePreview")}
                thumbnailAddress={runningPreviewUrl.replace(/^https?:\/\//, "")}
                onOpen={input.onOpenPreviewTab}
              />
            ) : null}
            {servers.map((server) => (
                <LocalServerRow
                  key={server.id}
                  testId="codevalanche-browser-local-server-row"
                  label={server.label}
                  detail={server.detail}
                  thumbnailLabel={server.label}
                  thumbnailAddress={server.detail}
                  processName={server.processName}
                  onOpen={server.url ? () => input.onOpenUrl(server.url!) : undefined}
                />
            ))}
            {declaredServers.map((server) => (
              <LocalServerRow
                key={server.id}
                testId="codevalanche-browser-launch-server-row"
                label={server.name}
                detail={`${studioT("studio.remaining.browserFromLaunchJson")} · localhost:${server.port}`}
                thumbnailLabel={server.name}
                thumbnailAddress={`localhost:${server.port}`}
                running={server.running}
                processName={server.running ? server.processName : null}
                statusLabel={server.running ? null : studioT("studio.remaining.browserServerNotRunning")}
                onOpen={() => input.onOpenUrl(server.url)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

// A tiny browser-chrome tile (donor pattern): three window dots, the page name
// and its address painted in, so the row reads as a real preview without any
// screenshot or network work.
function LocalServerThumbnail(input: { label: string; address: string }) {
  return (
    <span
      aria-hidden="true"
      data-glyph=""
      className="flex h-12 w-[var(--cv-size-preview-label)] shrink-0 flex-col gap-1 overflow-hidden rounded-md border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] p-2 shadow-sm"
    >
      <span className="flex gap-1">
        <span className="h-[var(--cv-size-status-dot)] w-[var(--cv-size-status-dot)] rounded-full bg-[var(--cv-color-preview-close)]" />
        <span className="h-[var(--cv-size-status-dot)] w-[var(--cv-size-status-dot)] rounded-full bg-[var(--cv-color-preview-minimize)]" />
        <span className="h-[var(--cv-size-status-dot)] w-[var(--cv-size-status-dot)] rounded-full bg-[var(--cv-color-preview-maximize)]" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col justify-center gap-1">
        <span className="truncate text-[length:var(--cv-text-preview-caption)] font-semibold leading-none text-[var(--codevalanche-neutral-800)] dark:text-[var(--codevalanche-neutral-200)]">
          {input.label}
        </span>
        {input.address ? (
          <span className="truncate text-[length:var(--cv-text-preview-microcopy)] font-medium leading-none text-[var(--ui-text-placeholder)]">
            {input.address}
          </span>
        ) : null}
      </span>
    </span>
  )
}

function LocalServerRow(input: {
  testId: string
  label: string
  detail: string
  thumbnailLabel: string
  thumbnailAddress: string
  /** Defaults to running for the managed preview and terminal servers. */
  running?: boolean
  statusLabel?: string | null
  /** The program holding the port (`node.exe`). */
  processName?: string | null
  onOpen?: () => void
}) {
  const Surface = input.onOpen ? CardButton : Card
  return (
    <Surface padding="sm"
      data-testid={input.testId}
      onClick={input.onOpen}
      className="flex w-full items-center gap-4"
    >
      <LocalServerThumbnail label={input.thumbnailLabel} address={input.thumbnailAddress} />
      <span className="min-w-0 flex-1">
        <CardTitle as="span" className="truncate">
          {input.label}
        </CardTitle>
        <CardDescription as="span" className="[overflow-wrap:anywhere]">
          {input.detail}
        </CardDescription>
      </span>
      {input.processName ? (
        <span className="max-w-[40%] shrink-0 truncate font-mono text-platform-caption text-[var(--cv-fg-muted)]" data-testid="codevalanche-browser-local-server-process">{input.processName}</span>
      ) : null}
      {input.statusLabel ? (
        <span className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">{input.statusLabel}</span>
      ) : null}
      <AgentStatusDot state={input.running === false ? "idle" : "done"} size={10} decorative />
    </Surface>
  )
}
