"use client"

import { useState } from "react"
import { CodevalancheStudioRollbackNoticeView } from "@/app/studio/_components/CodevalancheStudioSidebarRollbackNotice"
import { CodevalancheStudioUpdateNoticeView } from "@/app/studio/_components/CodevalancheStudioSidebarUpdateNotice"
import { CodevalancheDesktopWhatsNewCard, CodevalancheDesktopWhatsNewDialog } from "@/app/studio/settings/_components/CodevalancheDesktopWhatsNewCard"
import { Card } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import {
  buildCodevalancheDesktopUpdateTransferView,
  EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE,
  type CodevalancheDesktopUpdateCommand,
  type CodevalancheDesktopUpdateState,
} from "@/lib/desktop/codevalancheDesktopUpdateUiContract"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_62 } from "@/lib/desktop/whats-new/v1.1.62"
import { selectCodevalancheDesktopWhatsNewCopy } from "@/lib/desktop/codevalancheDesktopWhatsNew"
import type { CodevalancheDesktopUpdateInstallSnapshot } from "@/lib/desktop/updates/codevalancheDesktopUpdateInstallCoordinator"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { vitrinaLifecycleCopy } from "@/lib/localization/codevalancheVitrinaLifecycleCopy"

const AVAILABLE: CodevalancheDesktopUpdateState = {
  ...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE, enabled: true, status: "available",
  currentVersion: "1.1.74", latestVersion: "1.1.75", totalBytes: 120_000_000,
}
const NO_INSTALL: CodevalancheDesktopUpdateInstallSnapshot = { version: "", phase: "idle", remainingSeconds: 0, error: "" }

function UpdatePreview({ initial, installsOnQuit = false, rail = false }: {
  initial: CodevalancheDesktopUpdateState
  installsOnQuit?: boolean
  rail?: boolean
}) {
  const { t } = useCodevalancheStudioLocalization()
  const [state, setState] = useState(initial)
  const [snapshot, setSnapshot] = useState(NO_INSTALL)

  function send(command: CodevalancheDesktopUpdateCommand) {
    setSnapshot(NO_INSTALL)
    setState(current => {
      switch (command) {
        case "check": return { ...AVAILABLE, status: "checking" }
        case "download":
        case "resume": return { ...current, status: "downloading", bytesDownloaded: 67_200_000 }
        case "pause": return { ...current, status: "paused" }
        case "cancel":
        case "clear":
        case "recover": return AVAILABLE
      }
    })
  }

  return <div className="grid gap-2">
    <CodevalancheStudioUpdateNoticeView state={state} installSnapshot={snapshot} rail={rail} installsOnQuit={installsOnQuit}
      installActive={snapshot.phase === "countdown"}
      send={send}
      deferVersion={() => setSnapshot({ ...NO_INSTALL, phase: "deferred", version: state.latestVersion })}
      onInstall={() => setSnapshot({ ...NO_INSTALL, phase: "countdown", version: state.latestVersion, remainingSeconds: 15 })} />
    {(state !== initial || snapshot !== NO_INSTALL) && <Button variant="ghost" size="sm" className="justify-self-start"
      onClick={() => { setSnapshot(NO_INSTALL); setState(initial) }}>{t("studio.componentCopy.reset")}</Button>}
  </div>
}

function RollbackPreview({ bootFailed }: { bootFailed: boolean }) {
  const { t } = useCodevalancheStudioLocalization()
  const [dismissed, setDismissed] = useState(false)
  return dismissed
    ? <Button size="sm" variant="ghost" onClick={() => setDismissed(false)}>{t("studio.componentCopy.reset")}</Button>
    : <CodevalancheStudioRollbackNoticeView
      view={{ attemptId: "vitrina-update", targetVersion: AVAILABLE.latestVersion, restoredVersion: AVAILABLE.currentVersion, bootFailed }}
      dismiss={() => setDismissed(true)} />
}

function ReleaseNotesPreview() {
  const { translator } = useCodevalancheStudioLocalization()
  const [open, setOpen] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const notes = CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_62
  const copy = selectCodevalancheDesktopWhatsNewCopy(notes, translator.locale)
  const close = () => { setOpen(false); setDismissed(true) }
  return <>
    {dismissed
      ? <Button size="sm" variant="outline" onClick={() => setDismissed(false)}>{settingsT("settings.whatsNew.title")}</Button>
      : <CodevalancheDesktopWhatsNewCard placement="inline" version={notes.version} copy={copy} onOpen={() => setOpen(true)} onDismiss={close} />}
    <CodevalancheDesktopWhatsNewDialog open={open} version={notes.version} dateLabel="" copy={copy}
      onAcknowledge={close} onViewHistory={() => { close(); window.location.hash = "settings-example-about" }} />
  </>
}

export function CodevalancheVitrinaUpdatesGallery() {
  const { t, translator } = useCodevalancheStudioLocalization()
  const copy = vitrinaLifecycleCopy(translator.locale)
  const scenarios = [
    { id: "transfer", state: AVAILABLE },
    { id: "required", state: { ...AVAILABLE, updateRequired: true } },
    { id: "checking", state: { ...AVAILABLE, status: "checking" } },
    { id: "unknown-size", state: { ...AVAILABLE, status: "downloading", totalBytes: null, bytesDownloaded: 20_000_000 } },
    { id: "verifying", state: { ...AVAILABLE, status: "verifying", bytesDownloaded: AVAILABLE.totalBytes ?? 0 } },
    { id: "ready", state: { ...AVAILABLE, status: "ready_to_install" } },
    { id: "install-on-exit", state: { ...AVAILABLE, status: "ready_to_install" }, installsOnQuit: true },
    { id: "installing", state: { ...AVAILABLE, status: "installing" } },
    { id: "download-failed", state: { ...AVAILABLE, status: "failed", failureCode: "update_download_failed", bytesDownloaded: 20_000_000 } },
    { id: "recovery", state: { ...AVAILABLE, status: "recovery-required", failureCode: "update_rollback_failed" } },
  ] satisfies readonly { id: string; state: CodevalancheDesktopUpdateState; installsOnQuit?: boolean }[]

  return <section id="application-updates" aria-labelledby="vitrina-updates-title" className="grid min-w-0 gap-4">
    <h2 id="vitrina-updates-title" className="text-platform-title font-semibold">{copy.updates}</h2>
    <p className="text-platform-body text-[var(--cv-fg-muted)]">{copy.sample}</p>
    <div className="grid min-w-0 gap-3 lg:grid-cols-2">
      {scenarios.map(example => <Card key={example.id} id={`update-${example.id}`} data-vitrina-example
        data-testid={`vitrina-update-${example.id}`} className="min-w-0 scroll-mt-[var(--vitrina-anchor-inset,var(--cv-control-lg))] p-3">
        <h3 data-vitrina-example-title className="sr-only">
          {example.installsOnQuit ? t("studio.update.ready.installsOnQuit") : buildCodevalancheDesktopUpdateTransferView(example.state).statusLabel}
        </h3>
        <UpdatePreview initial={example.state} installsOnQuit={example.installsOnQuit} />
      </Card>)}
      {[false, true].map(bootFailed => <Card key={String(bootFailed)} className="min-w-0 p-3"><RollbackPreview bootFailed={bootFailed} /></Card>)}
      <Card className="min-w-0 p-3"><ReleaseNotesPreview /></Card>
    </div>
  </section>
}
