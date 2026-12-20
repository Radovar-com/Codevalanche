"use client"

import { useEffect, useState } from "react"

import { Switch } from "@/components/ui/switch"
import {
  createCodevalancheDesktopUpdateSettings,
  type CodevalancheDesktopUpdateSettings,
} from "@/lib/desktop/updates/codevalancheDesktopUpdateAutoDownload"
import { checkCodevalancheDesktopUpdateInstallsAtQuit } from "@/lib/desktop/codevalancheDesktopStagedInstallClient"
import {
  isCodevalancheDesktopUpdateReadyToInstall,
  isCodevalancheDesktopUpdateSurfaceAvailable,
  readCodevalancheDesktopUpdateState,
} from "@/lib/desktop/codevalancheDesktopUpdateUiContract"
import { getCodevalancheDesktopUpdateStateOwner } from "@/lib/desktop/updates/codevalancheDesktopUpdateStateOwner"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"

/**
 * Linux 1.1.85.2: no automatic delivery exists for the app or for its bundled
 * Codex on Linux, so neither switch may read as on there. Other platforms are
 * unchanged.
 */
function isLinuxDesktop(): boolean {
  return readCodevalancheDesktopModeFromGlobal().platform === "linux"
}

type CodevalancheDesktopUpdateDeliveryAvailability = "checking" | "available" | "unavailable" | "failed"

export function buildCodevalancheDesktopAutomaticUpdatePreference(
  automaticDownload: boolean,
  current?: CodevalancheDesktopUpdateSettings,
): CodevalancheDesktopUpdateSettings {
  // Marked, so the person's own off is never re-flipped by the default-on
  // migration (owner, 10 Oct 2026); every other field of the block is kept.
  return createCodevalancheDesktopUpdateSettings(automaticDownload, current)
}

/**
 * The CLI section's preference (owner, 10 Oct 2026): Codex, Gemini CLI and Kimi
 * move to the version Codevalanche qualified, in the background, while idle.
 * On by default; Claude Code keeps its own updater and is never included.
 */
export function CodevalancheDesktopSettingsCliAutoUpdateSwitch(input: {
  readonly enabled: boolean
  readonly canSave: boolean
  readonly isSaving: boolean
  readonly onChange: (enabled: boolean) => void
}) {
  const { translator } = useCodevalancheLocalization()
  // Linux: the bundled Codex changes only with a Codevalanche release.
  const unavailableHere = isLinuxDesktop()
  const checked = input.enabled && !unavailableHere
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <p className="text-platform-caption font-medium text-[var(--cv-fg)]">
          {translator.t("settings.cli.autoUpdate.label")}
        </p>
        <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]" data-testid="automatic-cli-updates-description">
          {translator.t(unavailableHere ? "settings.cli.autoUpdate.unavailableHere" : "settings.cli.autoUpdate.description")}
        </p>
      </div>
      {/* Linux: nothing to switch, so no control is shown (the reason above says why). */}
      {unavailableHere ? null : (
        <Switch
          data-action="toggle-automatic-cli-updates"
          checked={checked}
          aria-checked={checked}
          aria-label={translator.t("settings.cli.autoUpdate.label")}
          disabled={input.isSaving || !input.canSave}
          onCheckedChange={(enabled) => input.onChange(enabled)}
        />
      )}
    </div>
  )
}

/**
 * About's one preference (owner, 10 Oct 2026): updates download in the
 * background and install when the person quits — never mid-run, never with a
 * relaunch. The switch only writes the preference; it installs nothing.
 */
export function CodevalancheDesktopSettingsUpdatesSection(input: {
  readonly settings: CodevalancheDesktopUpdateSettings
  readonly canSave: boolean
  readonly isSaving: boolean
  readonly disabledReason?: string | null
  readonly deliveryAvailability?: CodevalancheDesktopUpdateDeliveryAvailability
  /** Test seam; the product asks the shell about the update that is ready. */
  readonly installsAtQuit?: boolean
  readonly onChange: (next: CodevalancheDesktopUpdateSettings) => void
}) {
  const { translator } = useCodevalancheLocalization()
  // Residual of 10 Oct 2026: "installs them when you quit" is promised only
  // while the ready update can (no elevation, not already tried once).
  const [measuredInstallsAtQuit, setMeasuredInstallsAtQuit] = useState(true)
  useEffect(() => {
    if (input.installsAtQuit !== undefined || !isCodevalancheDesktopUpdateSurfaceAvailable()) return
    let active = true
    let checked = ""
    const owner = getCodevalancheDesktopUpdateStateOwner(readCodevalancheDesktopUpdateState)
    const apply = (state: { readonly status: string; readonly latestVersion: string }) => {
      const ready = isCodevalancheDesktopUpdateReadyToInstall(state.status) ? state.latestVersion : ""
      if (ready === checked) return
      checked = ready
      if (!ready) {
        setMeasuredInstallsAtQuit(true)
        return
      }
      void checkCodevalancheDesktopUpdateInstallsAtQuit(ready).then((installs) => {
        if (active && checked === ready) setMeasuredInstallsAtQuit(installs)
      })
    }
    const known = owner.snapshot()
    if (known) apply(known.state)
    const unsubscribe = owner.subscribe((snapshot) => apply(snapshot.state))
    return () => {
      active = false
      unsubscribe()
    }
  }, [input.installsAtQuit])
  const installsAtQuit = input.installsAtQuit ?? measuredInstallsAtQuit
  const [measuredAvailability, setMeasuredAvailability] =
    useState<CodevalancheDesktopUpdateDeliveryAvailability>(() =>
      isCodevalancheDesktopUpdateSurfaceAvailable() ? "checking" : "unavailable")

  useEffect(() => {
    if (input.deliveryAvailability) return
    if (!isCodevalancheDesktopUpdateSurfaceAvailable()) {
      setMeasuredAvailability("unavailable")
      return
    }
    // H26 (lot D18): the third reader of one machine fact. It subscribes to the
    // owner instead of opening a read of its own, so this switch can never say
    // "delivery unavailable" while the notice beside it offers an update - and
    // it costs no request at all when anything in the app has already asked.
    let active = true
    const owner = getCodevalancheDesktopUpdateStateOwner(readCodevalancheDesktopUpdateState)
    const apply = (enabled: boolean) => {
      if (active) setMeasuredAvailability(enabled ? "available" : "unavailable")
    }
    const known = owner.snapshot()
    if (known) apply(known.state.enabled)
    else setMeasuredAvailability("checking")
    const unsubscribe = owner.subscribe((snapshot) => apply(snapshot.state.enabled))
    if (!known) {
      void owner.refreshNow().catch(() => {
        if (active) setMeasuredAvailability("failed")
      })
    }
    return () => {
      active = false
      unsubscribe()
    }
  }, [input.deliveryAvailability, input.settings.automaticDownload])

  const availability = input.deliveryAvailability ?? measuredAvailability
  const enablingUnavailable = !input.settings.automaticDownload && availability !== "available"
  // Linux: delivery does not exist in this build, so the switch reads off and
  // cannot be moved; the saved preference itself is left as it is.
  const linuxUnavailable = availability === "unavailable" && isLinuxDesktop()
  const checked = input.settings.automaticDownload && !linuxUnavailable
  const disabled = input.isSaving || !input.canSave || enablingUnavailable || linuxUnavailable

  return (
    <section aria-labelledby="codevalanche-application-updates-title">
      <div className="border-b border-[var(--cv-border-subtle)]">
        {/* #135: the same row rhythm as the Version row above it (py-3). */}
        <div className="flex items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0">
            <h3
              id="codevalanche-application-updates-title"
              className="text-platform-caption font-semibold text-[var(--cv-fg)]"
            >
              {translator.t("settings.updates.automaticDownload.label")}
            </h3>
            <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
              {translator.t(input.settings.automaticDownload && !installsAtQuit
                ? "settings.updates.automaticDownload.descriptionOneClick"
                : "settings.updates.automaticDownload.compactDescription")}
            </p>
            {availability !== "available" ? (
              <p
                role={availability === "failed" ? "alert" : "status"}
                className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]"
              >
                {availability === "unavailable"
                  ? translator.t("settings.updates.delivery.unavailable")
                  : availability === "failed"
                    ? translator.t("settings.updates.delivery.failed")
                    : translator.t("settings.updates.delivery.checking")}
              </p>
            ) : null}
            {input.disabledReason ? (
              <p className="mt-2 text-platform-caption text-[var(--cv-danger)]">{input.disabledReason}</p>
            ) : null}
          </div>
          <Switch
            className="focus-visible:ring-[var(--cv-border-strong)]"
            data-action="toggle-automatic-update-download"
            checked={checked}
            aria-checked={checked}
            aria-label={translator.t("settings.updates.automaticDownload.label")}
            disabled={disabled}
            onCheckedChange={(automaticDownload) => {
              if (automaticDownload && availability !== "available") return
              input.onChange(buildCodevalancheDesktopAutomaticUpdatePreference(automaticDownload, input.settings))
            }}
          />
        </div>
      </div>
    </section>
  )
}

