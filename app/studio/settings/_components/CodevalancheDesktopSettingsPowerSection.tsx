"use client"
import { CARD_INSET_CLASS } from "@/lib/ui/surface-styles"
import { CodevalancheSettingsCannotSaveBanner } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsAtoms"

import { useEffect, useState } from "react"

import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import {
  isCodevalancheDesktopPowerSurfaceAvailable,
  openCodevalancheDesktopWindowsPowerSettings,
  readCodevalancheDesktopPowerStatus,
  type CodevalancheDesktopPowerStatusResult,
} from "@/lib/desktop/codevalancheDesktopPowerClient"
import { projectCodevalancheDesktopLidPolicyDisplayKey } from "@/lib/desktop/codevalancheDesktopWindowsPowerContract"
import { useCodevalancheDesktopSleepInterruption } from "@/app/studio/_components/useCodevalancheDesktopSleepInterruption"
import type { CodevalancheDesktopPowerSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { SETTINGS_CARD_CLASS, SETTINGS_PAGE_CLASS, SETTINGS_PAGE_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"

export const CODEVALANCHE_POWER_SETTINGS_TEST_ID = "codevalanche-power-settings"

/**
 * Performance & Power.
 *
 * ONE setting, off by default. The switch buys the user exactly one thing:
 * while a task runs, Windows will not start its idle sleep timer, and its one
 * line says that. The caveat paragraphs and the Info tooltip that repeated them
 * are gone (owner, 12 Oct 2026: no explainer paragraphs, no hidden text).
 *
 * The lid-close line is read from the machine and rendered as exactly one of
 * three sentences, including "Could not be read" — a policy this app cannot see
 * is reported as unseen, never guessed at. The button beside it opens the
 * Windows page where that policy lives, and nothing else: there is no path in
 * this component, the bridge, or Electron main that writes a power plan.
 */
export function CodevalancheDesktopSettingsPowerSection(input: {
  settings: CodevalancheDesktopPowerSettings
  isSaving: boolean
  canSave: boolean
  disabledReason?: string | null
  onRetry?: () => void
  onChange: (next: CodevalancheDesktopPowerSettings) => void
}) {
  const [mounted, setMounted] = useState(false)
  const [status, setStatus] = useState<CodevalancheDesktopPowerStatusResult | null>(null)
  const [openError, setOpenError] = useState<string | null>(null)
  const sleepInterruption = useCodevalancheDesktopSleepInterruption()

  useEffect(() => {
    setMounted(true)
    let active = true
    // getStatus reconciles the saved preference with current work. Re-read
    // after a confirmed change instead of waiting for the next heartbeat.
    void readCodevalancheDesktopPowerStatus().then((next) => {
      if (active) setStatus(next)
    })
    return () => {
      active = false
    }
  }, [input.settings.keepAwakeDuringActiveTasks])

  const bridgeAvailable = mounted && isCodevalancheDesktopPowerSurfaceAvailable()
  // "Available" means the native authority answered, not that a binary is
  // somewhere on disk. A screen that cannot get an answer says so.
  const authorityAvailable = status?.ok === true && status.authorityAvailable === true
    && status.status?.capabilities?.systemRequiredRequest === true
  // A refused status cannot authorize a new request. Revoking a saved
  // preference must remain possible even if the power service is down.
  const canEnable = bridgeAvailable && authorityAvailable
  const disabled = input.isSaving || !input.canSave || (!input.settings.keepAwakeDuringActiveTasks && !canEnable)
  const lidAction = status?.ok === true ? status.status?.lidCloseAction ?? "unreadable" : "unreadable"
  const lidPolicyKey = projectCodevalancheDesktopLidPolicyDisplayKey(lidAction)

  async function openWindowsPowerSettings() {
    const result = await openCodevalancheDesktopWindowsPowerSettings()
    setOpenError(result.ok ? null : result.error ?? "open_failed")
  }

  return (
    <section className={SETTINGS_PAGE_CLASS} data-testid={CODEVALANCHE_POWER_SETTINGS_TEST_ID}>
      <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("power.section.title")}</h2>

      {!input.canSave && input.disabledReason ? (
        <CodevalancheSettingsCannotSaveBanner reason={input.disabledReason} onRetry={input.onRetry} />
      ) : null}

      {/*
        The honest report of a sleep that happened anyway. It states plainly that
        nothing ran while the PC was asleep and that the run was reconciled after
        wake — the one thing this feature must never imply is continuous
        execution through a suspend.
      */}
      {sleepInterruption ? (
        <div
          role="status"
          data-testid="codevalanche-power-sleep-interruption"
          className={`px-4 py-3 ${CARD_INSET_CLASS}`}
        >
          <div className="text-platform-caption font-semibold text-[var(--cv-fg)]">
            {settingsT("power.interruption.title")}
          </div>
          <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
            {settingsT("power.interruption.body", {
              count: sleepInterruption.activeTaskCountAtSuspend,
            })}
          </p>
        </div>
      ) : null}

      <div className={SETTINGS_CARD_CLASS}>
        <CodevalancheKeepAwakeSettingRow
          checked={input.settings.keepAwakeDuringActiveTasks}
          disabled={disabled}
          authorityUnavailable={status !== null && bridgeAvailable && !authorityAvailable && !input.settings.keepAwakeDuringActiveTasks}
          platformUnsupported={mounted && !bridgeAvailable}
          onCheckedChange={keepAwakeDuringActiveTasks => {
            if (disabled || (keepAwakeDuringActiveTasks && !canEnable)) return
            input.onChange({ ...input.settings, keepAwakeDuringActiveTasks })
          }}
        />

        {/* The lid policy is a Windows setting, so the button that opens it sits on the same row. */}
        <div className="min-w-0 border-b border-[var(--cv-border-subtle)] px-4 py-2 last:border-b-0">
          <div className="flex min-w-0 items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-platform-caption font-semibold text-[var(--cv-fg)]">
                {settingsT("power.lid.label")}
              </div>
              <span
                data-testid="codevalanche-power-lid-policy"
                data-lid-action={lidAction}
                className="mt-1 block text-platform-caption text-[var(--cv-fg-muted)]"
              >
                {settingsT(lidPolicyKey)}
              </span>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={!bridgeAvailable}
              onClick={() => void openWindowsPowerSettings()}
            >
              {settingsT("power.openSettings.action")}
            </Button>
          </div>
          {openError ? (
            <p role="alert" className="mt-1 text-platform-caption text-[var(--cv-danger)]">
              {`${settingsT("settings.power.windowsPowerSettingsCouldNotBeOpenedOpenerror")} ${studioT("studio.failure.retryHint")}`}
            </p>
          ) : null}
        </div>
      </div>
    </section>
  )
}

export function CodevalancheKeepAwakeSettingRow(input: {
  checked: boolean
  disabled?: boolean
  authorityUnavailable?: boolean
  platformUnsupported?: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <div className="min-w-0 border-b border-[var(--cv-border-subtle)] px-4 py-2 last:border-b-0">
      <div className="flex min-w-0 items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="text-platform-caption font-semibold text-[var(--cv-fg)]">
            {settingsT("power.keepAwake.label")}
          </div>
          <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
            {settingsT("power.keepAwake.helper")}
          </p>
          {input.authorityUnavailable ? (
            <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
              {settingsT("power.keepAwake.unavailable")}
            </p>
          ) : null}
          {input.platformUnsupported ? (
            <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
              {settingsT("power.keepAwake.unsupportedPlatform")}
            </p>
          ) : null}
        </div>
        <Switch
          checked={input.checked}
          disabled={input.disabled}
          aria-label={settingsT("power.keepAwake.label")}
          onCheckedChange={input.onCheckedChange}
        />
      </div>
    </div>
  )
}
