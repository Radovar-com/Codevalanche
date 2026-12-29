"use client"
import { NotificationSounds } from "./NotificationSounds"
import { silenceDesktopSounds } from "@/lib/desktop/notifications/desktopSounds"
import { codevalancheNotificationChoicePatch, readCodevalancheNotificationChoice, type CodevalancheNotificationChoice } from "@/lib/desktop/codevalancheNotificationChoice"
import { ProgressBar } from "@/components/ui/progress"
import { CARD_SURFACE_CLASS } from "@/lib/ui/surface-styles"
import { CodevalancheSettingsCannotSaveBanner } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsAtoms"

import { CodevalancheSettingsRow } from "@/app/studio/settings/_components/CodevalancheSettingsRow"

import { useCodevalancheDesktopUpdateInstallCoordinator } from "@/app/studio/_components/useCodevalancheDesktopUpdateInstallCoordinator"
import { CodevalancheDesktopUpdateCountdown } from "@/app/studio/_components/CodevalancheDesktopUpdateCountdown"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { useEffect, useRef, useState } from "react"
import { describeCodevalancheRestartRefusal } from "@/app/studio/_components/codevalancheStudioRestartGateModel"

import { Button } from "@/components/ui/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import type {
  CodevalancheNotificationFrequency,
  CodevalancheNotificationSettings,
} from "@/lib/desktop/codevalancheDesktopSettings"
import {
  buildCodevalancheDesktopUpdateTransferView,
  presentCodevalancheDesktopUpdateCheckQuietly,
  readCodevalancheDesktopUpdateCheckFailureStreak,
  EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE,
  isCodevalancheDesktopUpdateStateActive,
  isCodevalancheDesktopUpdateSurfaceAvailable,
  readCodevalancheDesktopUpdateState,
  sendCodevalancheDesktopUpdateCommand,
  type CodevalancheDesktopUpdateCommand,
  type CodevalancheDesktopUpdateState,
} from "@/lib/desktop/codevalancheDesktopUpdateUiContract"
import { planCodevalancheDesktopPoll } from "@/lib/desktop/codevalancheDesktopBackgroundActivityPolicy.ts"
import {
  getCodevalancheDesktopUpdateStateOwner,
  type CodevalancheDesktopUpdateObservation,
} from "@/lib/desktop/updates/codevalancheDesktopUpdateStateOwner"
import { decideCodevalancheDesktopSettingsObservation } from "./codevalancheDesktopSettingsObservationPolicy"
import { useCodevalancheDesktopSettingsSectionActive } from "./codevalancheDesktopSettingsSectionActivity"
import { readCodevalancheDesktopPowerStatus } from "@/lib/desktop/codevalancheDesktopPowerClient"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import type { CodevalancheSettingsTranslationKey } from "@/lib/localization/codevalancheSettingsLocaleKeys"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
} from "@/lib/ui/settings-layout-styles"
import { InlineError } from "@/components/ui/screen-states"

// Installer download lifecycle (check → download → pause/resume → verify → ready).
// Backed by the desktop sidecar route, because that is where Codevalanche's outbound
// artifact_download authority lives. Shows real byte counts, and a percent only
// when the release actually published a size.
export function CodevalancheDesktopUpdateDownloadCard(input: { readonly inline?: boolean } = {}) {
  const [mounted, setMounted] = useState(false)
  const [state, setState] = useState<CodevalancheDesktopUpdateState>(EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE)
  const [busy, setBusy] = useState(false)
  const [checkAsked, setCheckAsked] = useState(false)
  const [handoffError, setHandoffError] = useState("")
  const installCoordinator = useCodevalancheDesktopUpdateInstallCoordinator(state)

  /**
   * Mount-only work: the client gate. Separated from the poll below so
   * re-evaluating VISIBILITY does not re-run it. There is no "revert to the
   * previous version" (owner, 11 Oct 2026: no revert anywhere), so nothing
   * about an earlier install is read.
   */
  useEffect(() => {
    setMounted(true)
  }, [])

  /**
   * The transfer observation, gated by 4D.1 and by the rule P2 measured into
   * existence.
   *
   * BEFORE: this loop was armed inside the mount effect above, with `[]`
   * dependencies. Nothing could ever re-evaluate it, so one visit to the
   * Updates tab left a 5 s re-read of the update state running for the whole
   * life of the dialog — on every other tab, and with nothing on screen
   * consuming it. P2's long session counted the requests.
   *
   * NOW the decision is `decideCodevalancheDesktopSettingsObservation`, and its
   * precedence is the point: **a moving download keeps polling even with the tab
   * hidden**, because the user is watching a progress bar and the transfer
   * belongs to the sidecar's download service rather than to this card. Only an
   * observation with NO consumer stops. The state the decision reads lives in a
   * ref so a byte count arriving does not tear the loop down and re-arm it.
   *
   * H26 (lot D18): the card no longer owns a loop. It holds an INTEREST in the
   * one owner of the update state, at the cadence this policy computes, and it
   * releases that interest the moment the policy says nothing consumes it. The
   * decision, its precedence and the cadence are byte for byte the ones above;
   * what changed is that the sidebar and this card now read one answer instead
   * of each asking the machine on its own timer.
   */
  const sectionActive = useCodevalancheDesktopSettingsSectionActive()
  const stateRef = useRef(state)
  stateRef.current = state
  useEffect(() => {
    let active = true
    let interest: CodevalancheDesktopUpdateObservation | null = null
    const owner = getCodevalancheDesktopUpdateStateOwner(readCodevalancheDesktopUpdateState)

    const shouldObserve = (next: CodevalancheDesktopUpdateState) =>
      decideCodevalancheDesktopSettingsObservation({
        sectionActive,
        workInFlight: isCodevalancheDesktopUpdateStateActive(next),
      }).observe

    const stopObserving = () => {
      interest?.release()
      interest = null
    }

    // Fast while bytes are moving, slow otherwise: the download must never make
    // the rest of Codevalanche feel busy.
    //
    // A moving download is a CRITICAL contract — the user is watching a
    // progress bar, and a bar that updates every eight seconds is a broken
    // one — so it keeps its exact cadence. The idle check is noncritical and
    // adapts to the machine's measured state (idle, locked, low battery),
    // which is why there is no "Background activity" setting to pick.
    const applyPolicy = async (next: CodevalancheDesktopUpdateState) => {
      if (!active) return
      // Re-decided on the answer just received, not only on the way in: a
      // download that FINISHED while the tab was hidden must let the interest
      // go, and one that STARTED must take one.
      if (!shouldObserve(next)) {
        stopObserving()
        return
      }
      const downloading = isCodevalancheDesktopUpdateStateActive(next)
      const machineState = downloading
        ? "active"
        : (await readCodevalancheDesktopPowerStatus().then(
            (status) => (status.ok ? status.activityState : "active"),
          ))
      if (!active || !shouldObserve(stateRef.current)) {
        if (!interest) return
        stopObserving()
        return
      }
      const plan = planCodevalancheDesktopPoll({
        baseIntervalMs: downloading ? 500 : 5000,
        critical: downloading,
        state: machineState,
      })
      if (interest) interest.setIntervalMs(plan.intervalMs)
      else interest = owner.observe({ intervalMs: plan.intervalMs })
    }

    const unsubscribe = owner.subscribe((snapshot) => {
      if (!active) return
      setState(snapshot.state)
      void applyPolicy(snapshot.state)
    })
    const known = owner.snapshot()
    if (known) setState(known.state)
    void applyPolicy(known?.state ?? stateRef.current)
    // Only when the owner's answer is older than this card's own cadence — the
    // sidebar is normally mounted and asking, so opening this tab usually costs
    // no request at all.
    const stale = !known || Date.now() - known.observedAtMs >= 5000
    if (stale && shouldObserve(known?.state ?? stateRef.current)) void owner.refreshNow()
    return () => {
      active = false
      unsubscribe()
      stopObserving()
    }
  }, [sectionActive])

  // Desktop-only: the lifecycle is driven by the sidecar, which does not exist on
  // the web. Without this gate the card would render (and poll) in the browser.
  if (!mounted || !isCodevalancheDesktopUpdateSurfaceAvailable()) return null

  // A failed check stays quiet here until its retries failed too, unless the person pressed Check.
  const view = buildCodevalancheDesktopUpdateTransferView(presentCodevalancheDesktopUpdateCheckQuietly(state,
    { streak: readCodevalancheDesktopUpdateCheckFailureStreak(), askedByPerson: checkAsked }))

  async function send(action: CodevalancheDesktopUpdateCommand) {
    if (busy) return
    if (action === "check") setCheckAsked(true)
    setBusy(true)
    try {
      const result = await sendCodevalancheDesktopUpdateCommand(action)
      // Published to the owner, not kept here: the sidebar must not go on
      // showing the state from before the command until its own next tick.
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
  async function openInstaller() { await requestInstall("open-installer") }
  async function installAndRestart() { await requestInstall("install") }

  const primaryCommand: CodevalancheDesktopUpdateCommand | null =
    view.primaryAction === "check"
      ? "check"
      : view.primaryAction === "download"
        ? "download"
        : view.primaryAction === "resume" || view.primaryAction === "retry"
          ? "resume"
          : view.primaryAction === "clear"
            ? "clear"
            : null
  // Settings ▸ About prints the version beside the inline control, so inline it
  // says only what the version does not: progress, a result, an error.
  const statusShown = !input.inline || state.status !== "idle"
  const detailShown = Boolean(view.detail) && (!input.inline || view.tone === "danger")
  // Checking is the quiet, grey control; downloading and restarting stay primary.
  const primaryVariant = input.inline && (primaryCommand === "check" || primaryCommand === "clear") ? "secondary" : undefined

  return (
    <div data-update-presentation={input.inline ? "inline" : "card"}
      className={input.inline ? "min-w-0 [&_button]:focus-visible:ring-[var(--cv-border-strong)]" : `cv-card ${CARD_SURFACE_CLASS} p-4`}>
      {installCoordinator.dialog}
      <div className={input.inline ? "flex min-w-0 flex-wrap items-center gap-3" : "flex min-w-0 items-start justify-between gap-4"}>
        <div className="min-w-0">
          {!input.inline ? <div className="text-platform-body font-semibold text-[var(--cv-fg)]">
            {settingsT("settings.surface.updateDownload")}</div> : null}
          {statusShown ? <p className={input.inline ? "text-platform-caption text-[var(--cv-fg-muted)]" : "mt-2 max-w-xl text-platform-caption text-[var(--cv-fg-muted)]"}>
            {view.statusLabel}
          </p> : null}
          {detailShown ? (
            <p
              className={`mt-1 text-platform-caption ${
                view.tone === "danger" ? "text-[var(--cv-danger)]" : "text-[var(--cv-fg-muted)]"
              }`}
            >
              {view.detail}
            </p>
          ) : null}
          {view.resumedNotice ? (
            <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">{view.resumedNotice}</p>
          ) : null}
          {handoffError ? (
            <InlineError className="mt-1">
              {(() => { const copy = describeCodevalancheRestartRefusal(handoffError, "install"); return studioT(copy.key, copy.values) })()}
            </InlineError>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {view.secondaryActions.map((action) =>
            action === "open-installer" ? (
              <Button key={action} type="button" variant="secondary" onClick={() => void openInstaller()} disabled={busy || installCoordinator.active}>
                {studioT("studio.update.ready.action")}</Button>
            ) : (
              <Button
                key={action}
                type="button"
                variant="secondary"
                onClick={() => void send(action)}
                disabled={busy || installCoordinator.active}
              >
                {action === "pause" ? settingsT("settings.common.pause") : settingsT("common.cancel")}
              </Button>
            ),
          )}
          {view.primaryAction === "install-restart" ? (
            <Button type="button" onClick={() => void installAndRestart()} disabled={busy || installCoordinator.active}>
              {view.primaryActionLabel}
            </Button>
          ) : view.primaryAction === "open-installer" ? (
            <Button type="button" onClick={() => void openInstaller()} disabled={busy || installCoordinator.active}>
              {studioT("studio.update.ready.action")}
            </Button>
          ) : primaryCommand ? (
            <Button
              type="button"
              variant={primaryVariant}
              onClick={() => void send(primaryCommand)}
              disabled={busy || installCoordinator.active || view.primaryActionBusy}
            >
              {view.primaryActionLabel}
            </Button>
          ) : null}
        </div>
      </div>
      {view.showProgress ? (
        <div className="mt-4">
          <ProgressBar
            // No percentage when the total is unknown: an indeterminate bar
            // must not claim a percentage it cannot know.
            value={view.percentKnown ? view.percent / 100 : null}
            label={settingsT("settings.surface.installerDownloadProgress")}
          />
          {view.progressLabel ? (
            <p className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]">{view.progressLabel}</p>
          ) : null}
        </div>
      ) : null}
      <CodevalancheDesktopUpdateCountdown snapshot={installCoordinator.snapshot} onLater={() => installCoordinator.defer(state.latestVersion)} />
    </div>
  )
}

const NOTIFICATION_SELECT_CLASS = "min-w-48 max-w-md shrink-0"

const CODEVALANCHE_NOTIFICATION_FREQUENCY_OPTIONS: Array<{
  value: CodevalancheNotificationFrequency
  labelKey: CodevalancheSettingsTranslationKey
}> = [
  { value: "always", labelKey: "settings.surface.always" },
  { value: "unfocused", labelKey: "settings.surface.onlyWhenUnfocused" },
  { value: "never", labelKey: "settings.surface.never" },
]

export function CodevalancheDesktopSettingsNotificationsSection(input: {
  settings: CodevalancheNotificationSettings
  isSaving: boolean
  canSave: boolean
  disabledReason?: string | null
  onRetry?: () => void
  onChange: (next: CodevalancheNotificationSettings) => void
  /** The phone companion preview flag; `false` hides the phone row (the saved value is kept). */
  phoneCompanionEnabled?: boolean
}) {
  const disabled = input.isSaving || !input.canSave
  const rulesDisabled = disabled || !input.settings.enabled
  function patch(partial: Partial<CodevalancheNotificationSettings>) {
    input.onChange({ ...input.settings, ...partial })
  }
  return (
    <section className={SETTINGS_GROUP_CLASS}>
      <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.common.notifications")}</h3>
      {!input.canSave && input.disabledReason ? (
        <CodevalancheSettingsCannotSaveBanner reason={input.disabledReason} onRetry={input.onRetry} />
      ) : null}
      <div className={SETTINGS_CARD_CLASS}>
        <CodevalancheDesktopSettingsNotificationToggleRow
          title={settingsT("settings.surface.enableNotifications")}
          checked={input.settings.enabled}
          disabled={disabled}
          onCheckedChange={(enabled) => { if (!enabled) silenceDesktopSounds(); patch({ enabled }) }}
        />
        {input.settings.enabled ? <CodevalancheSettingsRow title={settingsT("settings.surface.notifyWhen")}>
          <Select value={readCodevalancheNotificationChoice(input.settings)} disabled={disabled}
            onValueChange={(value) => patch(codevalancheNotificationChoicePatch(value as CodevalancheNotificationChoice))}>
            <SelectTrigger presentation="caption" size="default" data-testid="notification-choice"
              aria-label={settingsT("settings.surface.notifyWhen")} className={NOTIFICATION_SELECT_CLASS}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="needed">{settingsT("settings.surface.notifyNeeded")}</SelectItem>
              <SelectItem value="final">{settingsT("settings.surface.notifyFinal")}</SelectItem>
              <SelectItem value="none">{settingsT("settings.surface.notifyNoSystem")}</SelectItem>
              {readCodevalancheNotificationChoice(input.settings) === "custom" ? <SelectItem value="custom">{settingsT("settings.surface.notifyCustom")}</SelectItem> : null}
            </SelectContent>
          </Select>
        </CodevalancheSettingsRow> : null}
        <CodevalancheDesktopSettingsNotificationFrequencyRow
          title={settingsT("settings.surface.needsMyApproval")}
          value={input.settings.approvalRequests}
          disabled={rulesDisabled}
          onChange={(approvalRequests) => patch({ approvalRequests })}
        />
        <CodevalancheDesktopSettingsNotificationFrequencyRow
          title={settingsT("settings.surface.agentFinished")}
          value={input.settings.agentFinished}
          disabled={rulesDisabled}
          onChange={(agentFinished) => patch({ agentFinished })}
        />
        <CodevalancheDesktopSettingsNotificationFrequencyRow
          title={settingsT("settings.surface.somethingFailed")}
          value={input.settings.failures}
          disabled={rulesDisabled}
          onChange={(failures) => patch({ failures })}
        />
        <CodevalancheDesktopSettingsNotificationToggleRow
          title={settingsT("settings.surface.systemNotifications")}
          checked={input.settings.systemNotifications}
          disabled={rulesDisabled}
          onCheckedChange={(systemNotifications) => patch({ systemNotifications })}
        />
        {input.phoneCompanionEnabled !== false ? (
          <CodevalancheDesktopSettingsNotificationToggleRow
            title={settingsT("settings.surface.phoneNotifications")}
            checked={input.settings.phoneNotifications}
            disabled={rulesDisabled}
            onCheckedChange={(phoneNotifications) => patch({ phoneNotifications })}
          />
        ) : null}
        <CodevalancheDesktopSettingsNotificationToggleRow
          title={settingsT("settings.surface.sound")}
          checked={input.settings.sound}
          disabled={rulesDisabled}
          onCheckedChange={(sound) => { if (!sound) silenceDesktopSounds(); patch({ sound }) }}
        />
        {input.settings.enabled && input.settings.sound && (
          <NotificationSounds settings={input.settings} disabled={rulesDisabled} patch={patch} />
        )}
        <CodevalancheDesktopSettingsNotificationToggleRow
          title={settingsT("settings.surface.hideSensitiveDetails")}
          checked={input.settings.hideSensitiveDetails}
          disabled={rulesDisabled}
          onCheckedChange={(hideSensitiveDetails) => patch({ hideSensitiveDetails })}
        />
      </div>
    </section>
  )
}

function CodevalancheDesktopSettingsNotificationToggleRow(input: {
  title: string
  checked: boolean
  disabled: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <CodevalancheSettingsRow title={input.title}>
      <Switch
        checked={input.checked}
        disabled={input.disabled}
        aria-label={input.title}
        onCheckedChange={input.onCheckedChange}
      />
    </CodevalancheSettingsRow>
  )
}

function CodevalancheDesktopSettingsNotificationFrequencyRow(input: {
  title: string
  value: CodevalancheNotificationFrequency
  disabled: boolean
  onChange: (value: CodevalancheNotificationFrequency) => void
}) {
  return (
    <CodevalancheSettingsRow title={input.title}>
      <Select
        value={input.value}
        disabled={input.disabled}
        onValueChange={(value) => input.onChange(value as CodevalancheNotificationFrequency)}
      >
        <SelectTrigger presentation="caption" size="default"
          aria-label={input.title}
          className={NOTIFICATION_SELECT_CLASS}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {CODEVALANCHE_NOTIFICATION_FREQUENCY_OPTIONS.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {settingsT(option.labelKey)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </CodevalancheSettingsRow>
  )
}
