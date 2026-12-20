"use client"

import { useState, useSyncExternalStore } from "react"
import type { CodevalancheStudioSettingsDialogProps } from "../../studio/_components/CodevalancheStudioSettingsDialog"
import { BrowserRemoteSettingsDialog } from "./BrowserRemoteSettingsDialog"
import { BrowserRemoteError } from "../../../lib/browser-remote/browserRemoteErrors.mjs"
import type { createBrowserRemoteViewerPreferencesStore } from "../../../lib/browser-remote/browserRemoteViewerPreferences.ts"
import { useCodevalancheLocalization } from "../../../lib/localization/codevalancheLocalizationRuntime.ts"

type ViewerStore = ReturnType<typeof createBrowserRemoteViewerPreferencesStore>
/** No PC settings writes are registered yet, so those controls stay unavailable. */
export function BrowserRemoteSettingsSurface(input: CodevalancheStudioSettingsDialogProps & { viewerStore: ViewerStore; pcName: string | null }) {
  const { translator } = useCodevalancheLocalization()
  const viewer = useSyncExternalStore(input.viewerStore.subscribe, input.viewerStore.getSnapshot, input.viewerStore.getSnapshot)
  const [error, setError] = useState<"browserRemote.pcSettingUnavailable" | null>(null)
  const unavailable = () => { setError("browserRemote.pcSettingUnavailable") }
  const unavailableSave = async () => { unavailable(); throw new BrowserRemoteError("browser_remote_setting_unavailable") }
  return <BrowserRemoteSettingsDialog open={input.open} onOpenChange={input.onOpenChange} returnFocusRef={input.returnFocusRef}
    initialSection={input.initialSection} policy={{ platform: "browser", pcSections: [] }} pcName={input.pcName}
    viewer={{ ...viewer, onLocalizationChange: input.viewerStore.saveLocalization }}
    panelProps={{ workspaceId: input.selectedWorkspace?.id ?? null, workspaceName: input.selectedWorkspace?.name ?? null,
      workspaceRoot: input.selectedWorkspace?.rootDir ?? null, projectId: input.projectId, boundProjectId: input.boundProjectId,
      result: null, isLoading: false, isSaving: false, error: error ? translator.t(error) : null, notice: null,
      onProviderSave: unavailableSave, onProviderOrderChange: unavailableSave, onProviderConnect: unavailable, onRetrySettings: unavailable,
      onNotificationsChange: unavailable, onComposerChange: unavailable, onLocalizationChange: input.viewerStore.saveLocalization,
      onPowerChange: unavailable, onComputerUseChange: unavailable, onBrowserChange: unavailable, onCompanionChange: unavailable,
      onProfileChange: unavailable, onSettingsRestore: unavailable, onArchiveChange: () => { unavailable(); return false }, onUpdatesChange: unavailable,
    }} />
}
