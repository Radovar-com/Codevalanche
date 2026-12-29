"use client"
import { Button } from "@/components/ui/button"
import { AnchoredPopover } from "@/components/ui/anchored-popover"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"

import { useCodevalancheDesktopUpdateInstallCoordinator } from "@/app/studio/_components/useCodevalancheDesktopUpdateInstallCoordinator"
import { CodevalancheDesktopUpdateCountdown } from "@/app/studio/_components/CodevalancheDesktopUpdateCountdown"
import { CodevalancheStudioSidebarRollbackNotice } from "@/app/studio/_components/CodevalancheStudioSidebarRollbackNotice"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { Download, ExternalLink, Pause, RefreshCw } from "@/components/ui/icons"

import {
  buildCodevalancheDesktopUpdateNoticeVisibility,
  buildCodevalancheDesktopUpdateTransferView,
  EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE,
  isCodevalancheDesktopUpdateInstalledOnClose,
  isCodevalancheDesktopUpdateReadyToInstall,
  isCodevalancheDesktopUpdateStateActive,
  isCodevalancheDesktopUpdateSurfaceAvailable,
  readCodevalancheDesktopUpdateState,
  sendCodevalancheDesktopUpdateCommand,
  type CodevalancheDesktopUpdateCommand,
  type CodevalancheDesktopUpdateState,
} from "@/lib/desktop/codevalancheDesktopUpdateUiContract"
import {
  checkCodevalancheDesktopUpdateInstallsAtQuit,
} from "@/lib/desktop/codevalancheDesktopStagedInstallClient"
import { describeCodevalancheRestartRefusal } from "@/app/studio/_components/codevalancheStudioRestartGateModel"
import { createCodevalancheDesktopAppUpdateLifecycle } from "@/lib/desktop/updates/codevalancheDesktopAppUpdateLifecycle"
import type { CodevalancheDesktopUpdateInstallSnapshot } from "@/lib/desktop/updates/index.ts"
import { getCodevalancheStudioCliAutoUpdateLifecycle } from "@/app/studio/_components/codevalancheStudioCliAutoUpdate"
import { getCodevalancheDesktopUpdateStateOwner } from "@/lib/desktop/updates/codevalancheDesktopUpdateStateOwner"
import { fetchCodevalancheDesktopSettings } from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import { observeNotificationSettings } from "@/lib/desktop/notifications/notificationSettingsObserver"
import { readNotificationSettings } from "@/lib/desktop/notifications/notificationStateRead"
import { normalizeCodevalancheDesktopUpdateSettings } from "@/lib/desktop/updates/codevalancheDesktopUpdateAutoDownload"
import { runAfterCodevalancheStudioBootAdmission } from "@/lib/ui/codevalancheStudioBackgroundReads"

export function CodevalancheStudioSidebarUpdateNotice({ placement = "sidebar" }: {
  placement?: "sidebar" | "compact-rail"
} = {}) {
  const rail = placement !== "sidebar"
  const [demo, setDemo] = useState(false)
  const [mounted, setMounted] = useState(false)
  const [backgroundReadsAdmitted, setBackgroundReadsAdmitted] = useState(false)
  const [state, setState] = useState<CodevalancheDesktopUpdateState>(EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE)
  const [busy, setBusy] = useState(false)
  const [handoffError, setHandoffError] = useState("")
  // Owner, 10 Oct 2026: with automatic updates on, a ready update installs at quit.
  const [automaticInstallOnQuit, setInstallsOnQuit] = useState(false)
  // Residual of 10 Oct 2026: ...but only a version the shell says can (no
  // elevation, not already tried once); otherwise the one-click wording.
  const [installableAtQuitVersion, setInstallableAtQuitVersion] = useState("")
  const readyVersion = isCodevalancheDesktopUpdateReadyToInstall(state.status) ? state.latestVersion : ""
  const installCoordinator = useCodevalancheDesktopUpdateInstallCoordinator(state)
  useEffect(() => {
    if (!readyVersion) return
    let current = true
    void checkCodevalancheDesktopUpdateInstallsAtQuit(readyVersion).then((installs) => {
      if (current) setInstallableAtQuitVersion(installs ? readyVersion : "")
    })
    return () => {
      current = false
    }
  }, [readyVersion])
  // Wave 6 item 4: a ready update installs when the app is closed, without
  // waiting for the idle countdown (which only a remote switch-off restores).
  const installsOnQuit = automaticInstallOnQuit && Boolean(readyVersion) && installableAtQuitVersion === readyVersion
    && (isCodevalancheDesktopUpdateInstalledOnClose(state) || installCoordinator.owner.hasCompletedCountdown(readyVersion))
  const lifecycleRef = useRef<ReturnType<typeof createCodevalancheDesktopAppUpdateLifecycle> | null>(null)
  if (!lifecycleRef.current) {
    lifecycleRef.current = createCodevalancheDesktopAppUpdateLifecycle({
      readSettings: async () => {
        const result = await readNotificationSettings(() => fetchCodevalancheDesktopSettings())
        const automaticDownload = normalizeCodevalancheDesktopUpdateSettings(result.settings.updates).automaticDownload
        setInstallsOnQuit(result.ok && automaticDownload)
        return { ok: result.ok, automaticDownload }
      },
      readState: readCodevalancheDesktopUpdateState,
      sendCommand: (action) => sendCodevalancheDesktopUpdateCommand(action, undefined, true),
      // The answer paces the next automatic ask (#137): blocked waits quietly.
      scheduleReadyInstall: version => installCoordinator.request(version, "install", true),
      cancelReadyInstall: () => installCoordinator.owner.cancelAutomatic(),
    })
  }

  useEffect(() => {
    if (process.env.NODE_ENV === "development" && rail && window.location.hostname === "127.0.0.1"
      && document.querySelector('script[src="/__showcase/desktop-shim.js"]')
      && new URLSearchParams(window.location.search).get("updateDemo") === "available") {
      setDemo(true)
      setState({
        ...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE,
        enabled: true, status: "available", currentVersion: "1.1.72", latestVersion: "1.2.0", totalBytes: 120_000_000,
      })
      return
    }
    const controller = new AbortController()
    void runAfterCodevalancheStudioBootAdmission(async () => {
      setBackgroundReadsAdmitted(true)
    }, controller.signal).catch(() => undefined)
    return () => controller.abort()
  }, [rail])

  useEffect(() => {
    setMounted(true)
    if (!backgroundReadsAdmitted) return
    // H26: the notice does not poll. ONE owner holds the update state for every
    // surface (lib/desktop/updates/codevalancheDesktopUpdateStateOwner.ts); this one
    // declares the cadence it needs and consumes the snapshots. The cadence is
    // 500 ms while bytes move, 5 s while visible and 60 s while hidden/idle.
    // It is still the
    // sidebar's tick that drives the update lifecycle, because the sidebar is
    // the surface that is always mounted.
    let active = true
    // Automatic CLI updates ride the same poll: not due is free, and the
    // lifecycle runs once shortly after launch, then on the update cadence.
    const cliAutoUpdate = getCodevalancheStudioCliAutoUpdateLifecycle()
    const owner = getCodevalancheDesktopUpdateStateOwner(readCodevalancheDesktopUpdateState)
    const cadenceFor = (next: CodevalancheDesktopUpdateState) =>
      (isCodevalancheDesktopUpdateStateActive(next) ? 500 : document.visibilityState === "hidden" ? 60_000 : 5000)

    const known = owner.snapshot()
    if (known) setState(known.state)
    const interest = owner.observe({ intervalMs: cadenceFor(known?.state ?? EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE) })
    const unsubscribe = owner.subscribe((snapshot) => {
      if (!active) return
      setState(snapshot.state)
      interest.setIntervalMs(cadenceFor(snapshot.state))
      // A command's answer is not an observation of the feed: the lifecycle is
      // ticked by what the poll saw, exactly as it was before.
      if (snapshot.source === "read") {
        void lifecycleRef.current?.tick(snapshot.state)
        void cliAutoUpdate.tick()
      }
    })
    // A surface that mounts asks at once unless the owner's answer is younger
    // than this surface's own cadence - in which case asking again would be the
    // second read of one machine fact this whole case exists to remove.
    if (!known || Date.now() - known.observedAtMs >= cadenceFor(known.state)) void owner.refreshNow()

    const visibilityChanged = () => {
      interest.setIntervalMs(cadenceFor(owner.snapshot()?.state ?? EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE))
      if (document.visibilityState === "visible") void owner.refreshNow()
    }
    document.addEventListener("visibilitychange", visibilityChanged)
    const settingsChanged = () => {
      lifecycleRef.current?.invalidateSettings()
      cliAutoUpdate.invalidateSettings()
    }
    window.addEventListener("codevalanche-desktop-settings-changed", settingsChanged)
    const announceSettingsObservation = () => {
      window.dispatchEvent(new Event('codevalanche-desktop-settings-changed'))
      void owner.refreshNow().catch(() => {})
    }
    const stopSettingsNotifications = observeNotificationSettings(announceSettingsObservation, { load: () => fetchCodevalancheDesktopSettings() })
    return () => {
      active = false
      stopSettingsNotifications()
      unsubscribe()
      interest.release()
      document.removeEventListener("visibilitychange", visibilityChanged)
      window.removeEventListener("codevalanche-desktop-settings-changed", settingsChanged)
    }
  }, [backgroundReadsAdmitted])

  if (!mounted || (!demo && !isCodevalancheDesktopUpdateSurfaceAvailable())) return null

  // Rollback phase 2: "the update did not install, restored to ..." shows above
  // the notice whether or not an update is pending; both returns keep it first
  // in a fragment so it is never remounted when the notice comes and goes.
  const rollback = !demo && <CodevalancheStudioSidebarRollbackNotice rail={rail} />

  async function send(action: CodevalancheDesktopUpdateCommand) {
    if (busy) return
    if (demo) {
      setState(current => action === "cancel" ? { ...current, status: "available", bytesDownloaded: 0 }
        : action === "pause" ? { ...current, status: "paused" }
          : { ...current, status: "downloading", bytesDownloaded: 67_200_000 })
      return
    }
    setBusy(true)
    try {
      const result = await sendCodevalancheDesktopUpdateCommand(action)
      // The newest thing known about this machine, published where every
      // surface sees it - and ranked above any read still on its way back.
      getCodevalancheDesktopUpdateStateOwner(readCodevalancheDesktopUpdateState)
        .publishCommandResult(result.state)
    } finally {
      setBusy(false)
    }
  }

  async function requestInstall(action: "install" | "open-installer") {
    if (busy || installCoordinator.active) return
    setBusy(true)
    try {
      const result = await installCoordinator.request(state.latestVersion, action)
      setHandoffError(result.outcome === "blocked" ? result.error || "update_activity_unavailable" : "")
    } finally { setBusy(false) }
  }
  function deferVersion() {
    const { canDefer } = buildCodevalancheDesktopUpdateNoticeVisibility({ state, busy, deferredVersion: "" })
    if (!canDefer && !installCoordinator.active) return
    installCoordinator.defer(state.latestVersion)
  }

  return <>{installCoordinator.dialog}<CodevalancheStudioUpdateNoticeView
    state={state}
    rail={rail}
    busy={busy}
    installsOnQuit={installsOnQuit}
    installActive={installCoordinator.active}
    installSnapshot={installCoordinator.snapshot}
    handoffError={handoffError}
    rollback={rollback}
    send={send}
    deferVersion={deferVersion}
    onInstall={requestInstall}
  /></>
}

export function CodevalancheStudioUpdateNoticeView({
  state, rail = false, busy = false, installsOnQuit = false, installActive = false,
  installSnapshot, handoffError, rollback, send, deferVersion, onInstall,
}: {
  state: CodevalancheDesktopUpdateState
  rail?: boolean
  busy?: boolean
  installsOnQuit?: boolean
  installActive?: boolean
  installSnapshot: CodevalancheDesktopUpdateInstallSnapshot
  handoffError?: string
  rollback?: ReactNode
  send: (action: CodevalancheDesktopUpdateCommand) => void | Promise<void>
  deferVersion: () => void
  onInstall: (action: "install" | "open-installer") => void | Promise<void>
}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const view = buildCodevalancheDesktopUpdateTransferView(state, { installsOnQuit })
  const deferredVersion = installSnapshot.phase === "deferred" ? installSnapshot.version : ""
  const { visible, canDefer } = buildCodevalancheDesktopUpdateNoticeVisibility({ state, busy, deferredVersion })
  if (!visible) return rollback || null

  const primaryCommand: Partial<Record<typeof view.primaryAction, CodevalancheDesktopUpdateCommand>> = {
    check: "check", download: "download", resume: "resume", retry: "resume", clear: "clear",
  }
  const command = primaryCommand[view.primaryAction]
  const secondaryActions = view.secondaryActions
  // The notice used to paint its whole surface and every line of text in the
  // tone colour, and its primary button in `bg-current` with the surface
  // colour as text - on the dark theme that read as a wall of blue/green
  // text with a blank dark button (owner, 2026-09-02). Keep the surface and
  // text neutral and use the tone on the icon, progress and primary action.
  const accentColor = view.tone === "danger"
    ? "var(--cv-danger)"
    : view.tone === "success"
      ? "var(--cv-success)"
      : view.tone === "info"
        ? "var(--cv-info)"
        : "var(--cv-border-strong)"
  const toneClass = "border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] text-[var(--cv-fg)]"
  const primaryButtonClass = "inline-flex h-[var(--cv-control-sm)] items-center gap-1 rounded-md px-2 text-platform-caption font-semibold text-white transition hover:brightness-110 disabled:cursor-default disabled:opacity-60"
  const secondaryButtonClass = "inline-flex h-[var(--cv-control-sm)] items-center rounded-md border border-[var(--cv-border-strong)] px-2 text-platform-caption font-medium text-[var(--cv-fg)] transition ui-hover-surface disabled:cursor-default disabled:opacity-60"
  // Owner, 10 Oct 2026: "Restart to update" is the optional way to install now
  // (the update otherwise installs at quit), so it is a discreet grey control.
  const quietButtonClass = `inline-flex items-center gap-1 ${secondaryButtonClass}`
  // The version pair is already in the headline; the rollout stage adds a
  // third line of identifiers the sidebar has no room for.
  const showRollout = view.tone === "danger" && Boolean(view.rolloutLabel)

  const notice = (
    <section
      data-testid="codevalanche-sidebar-update-notice"
      data-update-status={state.status}
      aria-live="polite"
      className={`mx-1 mb-1 grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 rounded-xl border px-2 py-2 shadow-sm ${toneClass}`}
    >
      <span aria-hidden className="flex h-[1lh] items-center text-platform-label" style={{ color: accentColor }}>
        <UpdateNoticeIcon status={state.status} busy={busy || view.primaryActionBusy} />
      </span>
      <div className="min-w-0">
        <p className="truncate text-platform-label font-semibold">{view.statusLabel}</p>
        {view.detail ? <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">{view.detail}</p> : null}
        {handoffError ? (
          // A sentence, never the refusal code (L2-E round 2).
          <p role="alert" className="mt-1 text-platform-caption font-medium">
            {(() => { const copy = describeCodevalancheRestartRefusal(handoffError, "install"); return studioT(copy.key, copy.values) })()}
          </p>
        ) : null}
        {showRollout ? <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">{view.rolloutLabel}</p> : null}
        {view.rollbackGuidance ? <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">{view.rollbackGuidance}</p> : null}

        {view.showProgress ? (
          <div className="mt-2">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-black/10 dark:bg-white/10">
              <div
                className={`h-full rounded-full transition-[width] ${view.percentKnown ? "" : "w-1/3 animate-pulse"}`}
                style={{ backgroundColor: accentColor, ...(view.percentKnown ? { width: `${view.percent}%` } : {}) }}
                role="progressbar"
                aria-valuenow={view.percentKnown ? view.percent : undefined}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={studioT("studio.core.installerDownloadProgress")}
              />
            </div>
            {view.progressLabel ? <p className="mt-1 text-platform-caption opacity-90">{view.progressLabel}</p> : null}
          </div>
        ) : null}

        <CodevalancheDesktopUpdateCountdown snapshot={installSnapshot} onLater={deferVersion} />

        {canDefer || secondaryActions.length > 0 || view.primaryAction === "open-installer" || view.primaryAction === "install-restart" || command ? (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {secondaryActions.map((action) =>
              action === "open-installer" ? (
                <Button variant="native" size="unstyled"
                  key={action}
                  type="button"
                  onClick={() => void onInstall("open-installer")}
                  disabled={busy || installActive}
                  className={secondaryButtonClass}
                >
                  {studioT("studio.core.installAndRestart")}
                </Button>
              ) : (
                <Button variant="native" size="unstyled"
                  key={action}
                  type="button"
                  onClick={() => void send(action)}
                  disabled={busy || installActive}
                  className={secondaryButtonClass}
                >
                  {action === "pause" ? studioT("studio.update.pauseDownload") : studioT("studio.core.cancel")}
                </Button>
              ),
            )}
            {canDefer && !installActive ? (
              <Button variant="native" size="unstyled"
                type="button"
                onClick={deferVersion}
                disabled={busy}
                title={studioT("studio.core.hideThisVersionUntilANewerUpdateIsAvailable")}
                className={secondaryButtonClass}
              >
                {studioT("studio.core.later")}
              </Button>
            ) : null}
            {view.primaryAction === "install-restart" ? (
              <Button variant="native" size="unstyled"
                type="button"
                aria-label={studioT("studio.core.installAndRestart")}
                onClick={() => void onInstall("install")}
                disabled={busy || installActive}
                className={quietButtonClass}
              >
                <Download className="size-[var(--cv-icon)]" aria-hidden />
                {view.primaryActionLabel}
              </Button>
            ) : view.primaryAction === "open-installer" ? (
              <Button variant="native" size="unstyled"
                type="button"
                aria-label={studioT("studio.core.installAndRestart")}
                onClick={() => void onInstall("open-installer")}
                disabled={busy || installActive}
                className={primaryButtonClass}
                style={{ backgroundColor: accentColor }}
              >
                <ExternalLink className="size-[var(--cv-icon)]" aria-hidden />
                {studioT("studio.update.ready.action")}
              </Button>
            ) : command ? (
              <Button variant="native" size="unstyled"
                type="button"
                onClick={() => void send(command)}
                disabled={busy || installActive || view.primaryActionBusy}
                className={primaryButtonClass}
                style={{ backgroundColor: accentColor }}
              >
                {view.primaryActionLabel}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  )

  if (!rail) return <>{rollback}{notice}</>
  const roundButton = (label: string, onClick?: () => void) => <Button variant="default" size="icon-composer"
    type="button" data-testid="studio-navigation-update"
    title={label} aria-label={label} aria-busy={busy || undefined} onClick={onClick}>
    <UpdateNoticeIcon status={state.status} busy={busy || view.primaryActionBusy} />
  </Button>

  return <div className="cv-studio-navigation-updates">
    {rollback}
    {command === "download"
      ? roundButton(view.primaryActionLabel, () => void send("download"))
      : <AnchoredPopover label={view.statusLabel} content={notice} openOnHover={false} side="right" align="end">
        {roundButton(view.statusLabel)}
      </AnchoredPopover>}
  </div>
}

function UpdateNoticeIcon(input: { status: CodevalancheDesktopUpdateState["status"]; busy: boolean }) {
  if (isCodevalancheDesktopUpdateReadyToInstall(input.status)) return <ExternalLink className="size-[var(--cv-icon)] shrink-0" aria-hidden />
  if (input.status === "paused") return <Pause className="size-[var(--cv-icon)] shrink-0" aria-hidden />
  if (input.busy) return <RefreshCw className="size-[var(--cv-icon)] shrink-0 animate-spin" aria-hidden />
  return <Download className="size-[var(--cv-icon)] shrink-0" aria-hidden />
}
