"use client"

import { CodevalancheVisualProofOption } from "./CodevalancheVisualProof"

import { Button } from "@/components/ui/button"
import { Card, CardButton, CardTitle, CardDescription } from "@/components/ui/card"
import { AgentStatusDot, type AgentState } from "@/components/ui/status"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { RefreshCw } from "@/components/ui/icons"
import type { CodevalancheWorkspacePreviewSession } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import { LoadingState, EmptyState, ErrorState } from "@/components/ui/screen-states"
import { createCodevalancheStudioProjectLocalServerReader, type ProjectLocalServerLaunchRow, type ProjectLocalServerObservation } from "./codevalancheStudioProjectLocalServers"
import { resolveCodevalancheDesktopPtyBridge } from "@/lib/desktop/codevalancheDesktopPtyClient"
import {
  observeCodevalancheStudioLaunchServers,
  readCodevalancheStudioLaunchServer,
  readCodevalancheStudioLaunchServersVersion,
  startCodevalancheStudioLaunchServer,
  stopCodevalancheStudioLaunchServer,
  subscribeCodevalancheStudioLaunchServers,
} from "./codevalancheStudioLaunchServers"
import { requestCodevalancheStudioWorkspacePreviewRefresh } from "./codevalancheStudioWorkspacePreviewRefresh"

const LOCAL_SERVERS_REFRESH_MS = 5_000
/** While a server the person started is not answering yet. */
const LOCAL_SERVERS_STARTING_REFRESH_MS = 1_000

/** The blank tab can open the project's only verified server. */
export function CodevalancheStudioBrowserLocalServersHome(input: {
  workspaceId?: string
  /** The project's folder and the conversation on screen: a server started here is a shell of that conversation. */
  workspaceRoot?: string
  conversationId?: string | null
  previewSession: CodevalancheWorkspacePreviewSession | null
  onOpenUrl: (url: string) => void
  onOpenDetectedUrl?: (url: string) => void
  onOpenPreviewTab: () => void
}) {
  const workspaceId = input.workspaceId ?? ""
  const readServers = useMemo(() => createCodevalancheStudioProjectLocalServerReader(workspaceId), [workspaceId])
  const [observation, setObservation] = useState<(ProjectLocalServerObservation & { workspaceId: string; retained?: boolean }) | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const refreshButton = useRef<HTMLButtonElement>(null)
  const autoOpened = useRef(false)
  const current = observation?.workspaceId === workspaceId ? observation : null
  const launchServers = current?.launchServers ?? []
  const isLoading = Boolean(workspaceId) && current === null
  const scanFailed = current?.failed === true
  useSyncExternalStore(subscribeCodevalancheStudioLaunchServers, readCodevalancheStudioLaunchServersVersion, readCodevalancheStudioLaunchServersVersion)
  const startedRun = (port: number) => readCodevalancheStudioLaunchServer(workspaceId, port)
  const isStarting = launchServers.some((server) => startedRun(server.port)?.status === "starting")
  /** The server whose card was clicked last: its page opens here once it answers. */
  const openWhenReady = useRef<number | null>(null)

  useEffect(() => {
    if (!workspaceId) return
    const controller = new AbortController()
    const cancelPoll = startVisibleCompletionScheduledBrowserPoll(async () => {
      requestCodevalancheStudioWorkspacePreviewRefresh(workspaceId)
      const result = await readServers(controller.signal)
      const bridge = resolveCodevalancheDesktopPtyBridge()
      if (bridge && !controller.signal.aborted) {
        const runningPorts = new Set(result.launchServers.filter((row) => row.running).map((row) => row.port))
        await observeCodevalancheStudioLaunchServers({ bridge, workspaceId, runningPorts })
      }
      if (controller.signal.aborted) return
      setObservation((previous) => result.failed && previous?.workspaceId === workspaceId
        && result.servers.length === 0 && result.launchServers.length === 0
        ? { ...previous, failed: true, retained: true, autoOpenUrl: null }
        : { workspaceId, ...result })
    }, isStarting ? LOCAL_SERVERS_STARTING_REFRESH_MS : LOCAL_SERVERS_REFRESH_MS)
    return () => {
      controller.abort()
      cancelPoll()
    }
  }, [isStarting, readServers, refreshKey, workspaceId])

  function retry() {
    setRefreshKey((current) => current + 1)
  }

  function retryFromMessage() {
    // The message can disappear on success. Keep focus in the panel without moving it on a late response.
    refreshButton.current?.focus()
    retry()
  }

  const runningPreviewUrl =
    input.previewSession?.workspaceId === workspaceId && input.previewSession.status === "running"
      ? input.previewSession.url
      : null
  // A server started from its card keeps that card, with its name and Stop.
  const startedPorts = new Set(launchServers.filter((server) => startedRun(server.port)).map((server) => server.port))
  const servers = (current?.servers ?? []).filter((server) => !server.ports.some((port) => startedPorts.has(port)))
  const appPorts = new Set(servers.flatMap((server) => server.ports))
  const declaredServers = launchServers.filter((server) => !appPorts.has(server.port))
  const hasRows = Boolean(runningPreviewUrl) || servers.length > 0 || declaredServers.length > 0
  const showEmpty = !hasRows && !scanFailed && !isLoading
  const detectedUrl = runningPreviewUrl ? null : current?.autoOpenUrl
  const onOpenDetectedUrl = input.onOpenDetectedUrl
  useEffect(() => {
    if (!detectedUrl || !onOpenDetectedUrl || autoOpened.current) return
    autoOpened.current = true
    onOpenDetectedUrl(detectedUrl)
  }, [detectedUrl, onOpenDetectedUrl])

  const onOpenUrl = input.onOpenUrl
  const readyUrl = launchServers.find((server) => server.running && server.port === openWhenReady.current)?.url
  useEffect(() => {
    if (!readyUrl) return
    openWhenReady.current = null
    onOpenUrl(readyUrl)
  }, [readyUrl, onOpenUrl])

  function openLaunchServer(server: ProjectLocalServerLaunchRow) {
    const bridge = resolveCodevalancheDesktopPtyBridge()
    if (server.running || server.command === undefined || !bridge || !input.workspaceRoot) {
      input.onOpenUrl(server.url)
      return
    }
    autoOpened.current = true
    openWhenReady.current = server.port
    void startCodevalancheStudioLaunchServer({
      bridge, workspaceId, workspaceRoot: input.workspaceRoot, conversationId: input.conversationId ?? null,
      port: server.port, command: server.command,
    })
  }

  async function stopLaunchServer(port: number) {
    if (openWhenReady.current === port) openWhenReady.current = null
    const bridge = resolveCodevalancheDesktopPtyBridge()
    if (!bridge) return
    await stopCodevalancheStudioLaunchServer(bridge, workspaceId, port)
    retry()
  }

  return (
    <div
      data-testid="codevalanche-browser-local-servers-home"
      className="@container min-h-0 flex-1 overflow-auto"
    >
      <div className="mx-auto flex min-h-full w-full max-w-[var(--cv-size-local-servers-home-max-w)] flex-col px-3 py-4 @[26rem]:p-8">
        <div className={showEmpty ? "contents" : "flex shrink-0 flex-wrap items-center justify-between gap-2"}>
          <div className="flex min-h-8 items-center text-platform-label font-medium text-[var(--cv-fg-muted)]">{studioT("studio.remaining.local")}</div>
          <div className={showEmpty ? "order-last flex flex-1 flex-col items-center justify-center gap-2 py-8" : "contents"}>
            {showEmpty ? <EmptyState variant="inline" className="text-center text-platform-caption text-[var(--cv-fg-muted)]" message={studioT("studio.remaining.noLocalServers")} /> : null}
            {!isLoading ? (
              <Button
                variant={showEmpty ? "outline" : "native"}
                size={showEmpty ? "sm" : "unstyled"}
                ref={refreshButton}
                type="button"
                aria-label={studioT("studio.remaining.refreshLocalServers")}
                title={studioT("studio.remaining.refreshLocalServers")}
                onClick={retry}
                className={showEmpty
                  ? "h-auto min-h-8 max-w-full whitespace-normal [overflow-wrap:anywhere]"
                  : "inline-flex h-8 w-8 items-center justify-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] transition-colors hover:bg-[var(--codevalanche-neutral-100)] hover:text-[var(--codevalanche-neutral-700)] dark:hover:bg-[var(--codevalanche-neutral-800)]"}
              >
                <RefreshCw className="size-[var(--cv-icon)]" />
                {showEmpty ? studioT("studio.remaining.refreshLocalServers") : null}
              </Button>
            ) : <span aria-hidden={!hasRows} role={hasRows ? "status" : undefined}>{studioT("studio.core.loading")}</span>}
          </div>
        </div>

        {workspaceId ? <CodevalancheVisualProofOption workspaceId={workspaceId} /> : null}

        {scanFailed ? <ErrorState presentation="panel" message={studioT("studio.remaining.localServersScanFailed")} retryLabel={studioT("studio.core.retry")} onRetry={retryFromMessage} testId="codevalanche-browser-local-servers-scan-failed" /> : null}
        {!hasRows ? (
          isLoading ? <div className="flex min-h-0 flex-1 flex-col justify-center py-8">
            <LoadingState label={studioT("studio.remaining.scanningLocalServers")} />
          </div> : null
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
                  state={current?.retained ? null : "done"}
                  processName={server.processName}
                  onOpen={server.url ? () => input.onOpenUrl(server.url!) : undefined}
                />
            ))}
            {declaredServers.map((server) => {
              const run = startedRun(server.port)
              const starting = run?.status === "starting" && !server.running
              const command = server.running ? null : server.command?.display
              return (
                <LocalServerRow
                  key={server.id}
                  testId="codevalanche-browser-launch-server-row"
                  label={server.name}
                  detail={`${command || studioT("studio.remaining.browserFromLaunchJson")} · localhost:${server.port}`}
                  thumbnailLabel={server.name}
                  thumbnailAddress={`localhost:${server.port}`}
                  state={server.running ? (current?.retained ? null : "done") : starting ? "working" : run?.status === "failed" ? "error" : "idle"}
                  processName={server.running ? server.processName : null}
                  statusLabel={server.running ? null : studioT(starting ? "studio.remaining.browserServerStarting" : "studio.remaining.browserServerNotRunning")}
                  failure={run?.failure && !server.running ? [studioT(run.failure.key), run.failure.detail].filter(Boolean).join(" ") : null}
                  onOpen={() => openLaunchServer(server)}
                  onStop={run?.sessionId ? () => void stopLaunchServer(server.port) : undefined}
                />
              )
            })}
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
      className="hidden @[21rem]:flex h-12 w-[var(--cv-size-preview-label)] shrink-0 flex-col gap-1 overflow-hidden rounded-md border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] p-2 shadow-sm"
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
  state?: AgentState | null
  statusLabel?: string | null
  /** The program holding the port (`node.exe`). */
  processName?: string | null
  /** Why the last start did not end in a page. */
  failure?: string | null
  onOpen?: () => void
  /** Only for a server started from this list. */
  onStop?: () => void
}) {
  const Surface = input.onOpen ? CardButton : Card
  const row = (
    <Surface padding="sm"
      data-testid={input.testId}
      onClick={input.onOpen}
      className="@container flex w-full items-center gap-2"
    >
      <LocalServerThumbnail label={input.thumbnailLabel} address={input.thumbnailAddress} />
      <span className="min-w-0 flex-1">
        <CardTitle as="span" className="[overflow-wrap:anywhere]">
          {input.label}
        </CardTitle>
        <CardDescription as="span" className="[overflow-wrap:anywhere]">
          {input.detail}
        </CardDescription>
        {input.failure ? (
          <span role="alert" data-testid="codevalanche-browser-launch-server-failure" className="mt-1 block text-platform-caption text-[var(--cv-danger)] [overflow-wrap:anywhere]">{input.failure}</span>
        ) : null}
      </span>
      {input.processName ? (
        <span className="max-w-[40%] shrink-0 truncate font-mono text-platform-caption text-[var(--cv-fg-muted)]" data-testid="codevalanche-browser-local-server-process">{input.processName}</span>
      ) : null}
      {input.statusLabel ? (
        <span className="max-w-[var(--cv-size-local-server-label-max-w)] shrink-0 text-platform-caption text-[var(--cv-fg-muted)] [overflow-wrap:anywhere]">{input.statusLabel}</span>
      ) : null}
      {input.state !== null ? <AgentStatusDot state={input.state ?? "done"} size={10} decorative /> : null}
    </Surface>
  )
  if (!input.onStop) return row
  return (
    <div className="flex items-center gap-2">
      <div className="min-w-0 flex-1">{row}</div>
      <Button variant="outline" size="sm" type="button" onClick={input.onStop}
        aria-label={`${studioT("studio.core.runningStop")} ${input.label}`} data-testid="codevalanche-browser-launch-server-stop">
        {studioT("studio.core.runningStop")}
      </Button>
    </div>
  )
}
