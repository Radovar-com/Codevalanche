"use client"

import {Button} from "@/components/ui/button"
import {Card} from "@/components/ui/card"
import {Banner} from "@/components/ui/banner"
import {formatCodevalancheVisibleFailureSentence} from "@/lib/agent/codevalancheUserFacingFailure"

import { FullscreenLayer } from "@/components/ui/dialog"

import { PersistentDialogSurface } from "@/components/ui/dialog"

import { lazy, Suspense, useEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import type { CodevalancheStudioShellProps } from "../../studio/_components/codevalancheStudioShellProps.ts"
import type { BrowserRemoteTransport } from "../../../lib/browser-remote/browserRemoteTransportContracts.ts"
import { createBrowserRemoteBootstrap } from "../../../lib/browser-remote/browserRemoteBootstrap.ts"
import { createBrowserRemoteFetch, installBrowserRemoteFetch } from "../../../lib/browser-remote/browserRemoteFetch.ts"
import { createBrowserRemoteNavigation, type BrowserRemoteNavigation } from "../../../lib/browser-remote/browserRemoteNavigation.ts"
import { BrowserRemoteNavigationProvider } from "../../../lib/browser-remote/browserRemoteNextNavigation.tsx"
import { BrowserRemoteSurfaceProvider } from "../../../lib/browser-remote/BrowserRemoteSurfaceContext.tsx"
import { resolveBrowserRemoteOperation } from "../../../lib/browser-remote/browserRemoteOperations.ts"
import { createBrowserRemoteViewerState } from "../../../lib/browser-remote/browserRemoteViewerState.ts"
import { createBrowserRemoteViewerPreferencesStore } from "../../../lib/browser-remote/browserRemoteViewerPreferences.ts"
import { createBrowserRemoteStreams } from "../../../lib/browser-remote/browserRemoteStreams.ts"
import type { BrowserRemoteStudioBootstrapReply } from "../../../lib/browser-remote/browserRemoteBootstrapContracts.ts"
import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization, useCodevalancheLocalization } from "../../../lib/localization/codevalancheLocalizationRuntime.ts"
// Canonical modules include eager preference readers. Load the graph only
// after the scoped fetch/localization boundary has been installed, not merely
// after a wrapper effect has started around a statically imported graph.
const CodevalancheStudioShell = lazy(() => import("../../studio/_components/CodevalancheStudioShell").then(module => ({ default: module.CodevalancheStudioShell })))
const BrowserRemoteSettingsSurface = lazy(() => import("./BrowserRemoteSettingsSurface").then(module => ({ default: module.BrowserRemoteSettingsSurface })))

export type BrowserRemoteStudioProps = {
  transport: BrowserRemoteTransport
  entryPath?: string
  renderSettingsDialog?: CodevalancheStudioShellProps["renderSettingsDialog"]
  connectionPanel?: ReactNode | ((identity: BrowserRemoteStudioBootstrapReply["pcIdentity"] | null) => ReactNode)
  renderNavigationBoundary?: (input: { navigation: BrowserRemoteNavigation; children: ReactNode }) => ReactNode
}

function createRuntime(input: BrowserRemoteStudioProps) {
  let connectionState = input.transport.state
  const connectionListeners = new Set<() => void>()
  const bootstrap = createBrowserRemoteBootstrap(input.transport)
  const navigation = createBrowserRemoteNavigation({ origin: window.location.origin, entryPath: input.entryPath ?? window.location.pathname,
    location: window.location, history: window.history,
    addEventListener: (name, callback) => window.addEventListener(name, callback), removeEventListener: (name, callback) => window.removeEventListener(name, callback) })
  const viewer = createBrowserRemoteViewerPreferencesStore(window.localStorage)
  const localApplicationRequest = createBrowserRemoteViewerState(window.localStorage, () => {
    const identity = bootstrap.state.pcIdentity
    if (!identity || identity.bridgeId !== input.transport.state.bridgeId) return null
    return identity
  })
  const originalFetch = window.fetch.bind(window)
  const remoteFetch = createBrowserRemoteFetch({ transport: input.transport, resolveOperation: resolveBrowserRemoteOperation, origin: window.location.origin,
    localFetch: originalFetch, localApplicationRequest, getBinding: () => JSON.stringify([input.transport.state.bridgeId, input.transport.state.deviceId, bootstrap.state.pcIdentity?.tenantId, bootstrap.state.pcIdentity?.userId]) })
  const restoreFetch = installBrowserRemoteFetch(window, createBrowserRemoteStreams(remoteFetch, { origin: window.location.origin }))
  const restoreHistory = navigation.install()
  const restoreLocalization = installCodevalancheLocalizationSource(async () => {
    const snapshot = viewer.getSnapshot()
    return { settings: snapshot.localization, writable: snapshot.writable }
  })
  const unsubscribeViewer = viewer.subscribe(() => { void refreshCodevalancheLocalization({ invalidate: true }) })
  const unsubscribeNavigation = navigation.subscribe(change => { if (change.reload && connectionState.status === "connected") void bootstrap.load(change.searchParams) })
  const unsubscribeTransport = input.transport.subscribe(state => {
    const sameBinding = state.bridgeId === connectionState.bridgeId && state.deviceId === connectionState.deviceId
    // Legacy per-request notices are not evidence that the shared channel
    // closed. The transport owns request failure/retry; UI keeps the already
    // admitted binding until an actual connection transition or revocation.
    const requestOnly = state.status === "unavailable" && [
      "browser_remote_service_unavailable", "browser_remote_request_failed", "browser_remote_aborted",
    ].includes(state.lastError ?? "")
    if (sameBinding && connectionState.status === "connected" && requestOnly) return
    // Successful reads may publish connected again. Re-reading bootstrap for
    // those notices would make bootstrap's own reply start another bootstrap.
    if (sameBinding && state.status === connectionState.status) return
    connectionState = state
    for (const listener of connectionListeners) listener()
    if (state.status === "connected") void bootstrap.load(navigation.snapshot.searchParams)
    else bootstrap.suspend(`browser_remote_${state.status}`)
  })
  if (input.transport.state.status === "connected") void bootstrap.load(navigation.snapshot.searchParams)
  else bootstrap.suspend(`browser_remote_${input.transport.state.status}`)
  return { bootstrap, navigation, viewer,
    get connectionState() { return connectionState },
    subscribeConnection: (listener: () => void) => { connectionListeners.add(listener); return () => { connectionListeners.delete(listener) } },
    dispose: () => {
    unsubscribeTransport(); unsubscribeNavigation(); unsubscribeViewer()
    connectionListeners.clear()
    bootstrap.suspend("browser_remote_unmounted")
    restoreLocalization(); restoreHistory(); restoreFetch()
  } }
}
type Runtime = ReturnType<typeof createRuntime>

export function BrowserRemoteStudio(input: BrowserRemoteStudioProps) {
  const [runtime, setRuntime] = useState<Runtime | null>(null)
  useEffect(() => {
    const next = createRuntime(input)
    setRuntime(next)
    return () => { next.dispose() }
  }, [input.transport, input.entryPath])
  if (!runtime) return null // The viewer localization source is installed before localized content subscribes.
  return <BrowserRemoteStudioSurface {...input} runtime={runtime} />
}

function BrowserRemoteStudioSurface(input: BrowserRemoteStudioProps & { runtime: Runtime }) {
  const { translator } = useCodevalancheLocalization()
  const t: typeof translator.t = (key, values) => formatCodevalancheVisibleFailureSentence(translator.t(key, values), () => translator.t("common.tryAgain"))
  const { runtime } = input
  const state = useSyncExternalStore(runtime.bootstrap.subscribe, () => runtime.bootstrap.state, () => runtime.bootstrap.state)
  const connectionState = useSyncExternalStore(runtime.subscribeConnection, () => runtime.connectionState, () => runtime.connectionState)
  const admitted = state.status === "ready" && connectionState.status === "connected"
  const [connectionOpen, setConnectionOpen] = useState(false)
  const connectionHidden = admitted && !connectionOpen
  const identity = state.pcIdentity?.bridgeId === connectionState.bridgeId ? state.pcIdentity : null
  const connectionPanel = typeof input.connectionPanel === "function" ? input.connectionPanel(identity) : input.connectionPanel
  const settingsRenderer: NonNullable<CodevalancheStudioShellProps["renderSettingsDialog"]> = props =>
    props.open ? <Suspense fallback={<div role="status">{t("browserRemote.openingSettings")}</div>}><BrowserRemoteSettingsSurface {...props} viewerStore={runtime.viewer} pcName={state.pcIdentity?.displayName ?? null} /></Suspense> : null
  const children = <FullscreenLayer data-studio-viewport="true" data-browser-remote="true"
    className="flex h-screen min-h-0 flex-col overflow-hidden bg-[var(--cv-bg)]" style={{ height: "100dvh", width: "100vw" }}>
    <div className="isolate flex min-h-0 flex-1 flex-col" inert={!admitted} aria-hidden={!admitted || undefined}>
      {state.props ? <Suspense fallback={<div role="status">{t("browserRemote.openingStudio")}</div>}><CodevalancheStudioShell {...state.props} browserRemote panelsRevision={state.loadRevision} panelsScope={state.pcIdentity?.bridgeId} renderSettingsDialog={input.renderSettingsDialog ?? settingsRenderer} /></Suspense> : null}
    </div>
    {admitted && connectionPanel ? <Button variant="secondary" size="sm" type="button" className="absolute end-2 top-1 z-20" onClick={() => setConnectionOpen(true)}>{t("browserRemote.connection")}</Button> : null}
    {/* Its connect signal owns the live channel. Hiding the presentation must
        not run the panel's unmount cleanup and disconnect an admitted PC. */}
    <PersistentDialogSurface open={!connectionHidden} onClose={() => { if (admitted) setConnectionOpen(false) }}><section key="browser-connection-surface" hidden={connectionHidden} inert={connectionHidden} aria-hidden={connectionHidden || undefined} style={{ display: connectionHidden ? "none" : undefined }} className="absolute inset-0 z-30 flex items-center justify-center bg-[var(--cv-bg)]/95 p-6" aria-label={t("browserRemote.browserConnection")} onKeyDown={event => { if (event.key === "Escape" && admitted) { event.preventDefault(); setConnectionOpen(false) } }}>
      <Card className="w-full max-w-xl space-y-4">
        <Banner tone="info" role="status">{admitted ? t("browserRemote.connectedToPc") : state.status === "loading" ? t("browserRemote.readingStudio") : connectionState.status === "revoked" ? t("browserRemote.accessRevoked") : t("browserRemote.pcUnavailable")}</Banner>
        {connectionPanel}
        {admitted ? <Button type="button" onClick={() => setConnectionOpen(false)}>{t("browserRemote.closeConnection")}</Button> : null}
        {connectionState.status === "connected" && state.status === "unavailable" ? <Button type="button" onClick={() => void runtime.bootstrap.load(runtime.navigation.snapshot.searchParams)}>{t("browserRemote.retryPcRead")}</Button> : null}
      </Card>
    </section></PersistentDialogSurface>
  </FullscreenLayer>
  return <BrowserRemoteSurfaceProvider><BrowserRemoteNavigationProvider navigation={runtime.navigation}>
    {input.renderNavigationBoundary ? input.renderNavigationBoundary({ navigation: runtime.navigation, children }) : children}
  </BrowserRemoteNavigationProvider></BrowserRemoteSurfaceProvider>
}
