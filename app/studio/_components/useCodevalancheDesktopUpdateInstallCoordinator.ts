"use client"

import { useEffect, useSyncExternalStore } from "react"
import { getCodevalancheDesktopUpdateInstallOwner } from "@/lib/desktop/updates/codevalancheDesktopUpdateInstallOwner"
import { installCodevalancheDesktopUpdateAndRestart, observeCodevalancheDesktopUpdateRestart, openCodevalancheDesktopStagedInstaller } from "@/lib/desktop/codevalancheDesktopStagedInstallClient"
import { isCodevalancheDesktopUpdateReadyToInstall, readCodevalancheDesktopUpdateState, type CodevalancheDesktopUpdateState } from "@/lib/desktop/codevalancheDesktopUpdateUiContract"
import { getCodevalancheDesktopUpdateStateOwner } from "@/lib/desktop/updates/codevalancheDesktopUpdateStateOwner"
import { publishCodevalancheDesktopPowerActivitySnapshotNow } from "./useCodevalancheDesktopPowerActivity"
import { guardMixWork, useCodevalancheStudioMixUpdateGuard } from "./useCodevalancheStudioMixUpdateGuard"
import { readRenamedWebStorageValue, resolveCodevalancheWindowWebStorage } from "@/lib/ui/codevalancheRenamedWebStorage.ts"
import { announceCodevalancheDurableRendererPreference } from "@/lib/ui/codevalancheDurableRendererPreferenceEvents.ts"

export const CODEVALANCHE_DESKTOP_UPDATE_DEFERRED_VERSION_KEY = "codevalanche-studio:update-notice-dismissed"
const SERVER_SNAPSHOT = Object.freeze({ version: "", phase: "idle" as const, remainingSeconds: 0, error: "" })

function getOwner() {
  return getCodevalancheDesktopUpdateInstallOwner() ?? getCodevalancheDesktopUpdateInstallOwner(guardMixWork({
    publishActivity: publishCodevalancheDesktopPowerActivitySnapshotNow,
    observeRestart: version => observeCodevalancheDesktopUpdateRestart(version, false),
    launchInstall: version => installCodevalancheDesktopUpdateAndRestart(version),
    launchOpen: version => openCodevalancheDesktopStagedInstaller(version),
    deferredVersion: readRenamedWebStorageValue({ storage: resolveCodevalancheWindowWebStorage(), key: CODEVALANCHE_DESKTOP_UPDATE_DEFERRED_VERSION_KEY, validate: raw => raw.trim() ? raw : null }) ?? "",
  }))
}

export function useCodevalancheDesktopUpdateInstallCoordinator(state: CodevalancheDesktopUpdateState) {
  const owner = getOwner()
  const mix = useCodevalancheStudioMixUpdateGuard()
  const snapshot = useSyncExternalStore(owner.subscribe, owner.snapshot, () => SERVER_SNAPSHOT)
  useEffect(() => owner.retainSurface(), [owner])
  useEffect(() => {
    const stateOwner = getCodevalancheDesktopUpdateStateOwner(readCodevalancheDesktopUpdateState)
    const updateVersion = (next: CodevalancheDesktopUpdateState) => owner.observeVersion(next.enabled && isCodevalancheDesktopUpdateReadyToInstall(next.status) ? next.latestVersion : null)
    const known = stateOwner.snapshot()
    if (known) updateVersion(known.state)
    return stateOwner.subscribe(next => updateVersion(next.state))
  }, [owner])
  useEffect(() => {
    const changed = () => owner.cancelAutomatic()
    window.addEventListener("codevalanche-desktop-settings-changed", changed)
    return () => window.removeEventListener("codevalanche-desktop-settings-changed", changed)
  }, [owner])
  return {
    owner, snapshot,
    dialog: mix.dialog,
    active: snapshot.version === state.latestVersion && ["checking", "countdown", "launching"].includes(snapshot.phase),
    async request(version: string, action: "install" | "open-installer", automatic = false) {
      if (!automatic) {
        if (!await mix.ask()) return { outcome: "cancelled" as const }
        const storage = resolveCodevalancheWindowWebStorage()
        if (readRenamedWebStorageValue({ storage, key: CODEVALANCHE_DESKTOP_UPDATE_DEFERRED_VERSION_KEY, validate: raw => raw }) === version) {
          try {
            storage?.setItem(CODEVALANCHE_DESKTOP_UPDATE_DEFERRED_VERSION_KEY, "")
            announceCodevalancheDurableRendererPreference(CODEVALANCHE_DESKTOP_UPDATE_DEFERRED_VERSION_KEY, "")
          } catch { /* The shared in-memory intent still overrides Later. */ }
        }
      }
      const result = await owner.request(version, action, automatic)
      if (!automatic && result.outcome !== "launched") mix.forget()
      return result
    },
    defer(version: string) {
      owner.defer(version)
      try { resolveCodevalancheWindowWebStorage()?.setItem(CODEVALANCHE_DESKTOP_UPDATE_DEFERRED_VERSION_KEY, version) } catch { /* Current shared owner still defers. */ }
      announceCodevalancheDurableRendererPreference(CODEVALANCHE_DESKTOP_UPDATE_DEFERRED_VERSION_KEY, version)
    },
  }
}
