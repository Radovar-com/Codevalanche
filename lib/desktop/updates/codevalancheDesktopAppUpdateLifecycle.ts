import {
  runCodevalancheDesktopAutomaticUpdateDownload,
  type CodevalancheDesktopAutomaticUpdateDownloadResult,
} from "./codevalancheDesktopUpdateAutoDownload.ts"
import {
  isCodevalancheDesktopUpdateCheckFailure,
  isCodevalancheDesktopUpdateInstalledOnClose,
  isCodevalancheDesktopUpdateReadyToInstall,
  noteCodevalancheDesktopUpdateCheckFailureStreak,
} from "../codevalancheDesktopUpdateUiContract.ts"
import type {
  CodevalancheDesktopUpdateCommandResult,
  CodevalancheDesktopUpdateState,
} from "../codevalancheDesktopUpdateUiContract.ts"

export { createCodevalancheDesktopUpdateInstallCoordinator } from "./codevalancheDesktopUpdateInstallCoordinator.ts"
export { createCodevalancheDesktopUpdateInstallOwner } from "./codevalancheDesktopUpdateInstallOwner.ts"

export const CODEVALANCHE_DESKTOP_AUTOMATIC_UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1_000

/**
 * The bounded fast-retry schedule for a CHECK that failed, in the order the
 * retries fire. Total 3 min 45 s across four attempts, after which the ordinary
 * interval above takes over.
 *
 * Measured 2026-09-04 (report Round 7, D28): the app launched into the window
 * in which a release existed but its assets did not, the feed answered 404, and
 * the notice stayed for the whole session while the feed answered 200 the
 * entire time. A publish takes tens of seconds to a couple of minutes, so a
 * retry window of a few minutes covers it; anything longer is an app polling a
 * feed nobody asked it to poll.
 */
export const CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS: readonly number[] = [
  15_000,
  30_000,
  60_000,
  120_000,
]

/**
 * #137 (12 Oct 2026): how long a ready version that could not install - a run
 * was active, or activity could not be read - waits before it is asked again.
 * The sidebar ticks every 5 s; asking on each tick re-read the settings and
 * the native activity every 5 s for as long as the run lasted. One quiet wait
 * per answer is enough: the install still follows within seconds of the work
 * ending, after its own visible 10 s countdown.
 */
export const CODEVALANCHE_DESKTOP_UPDATE_READY_INSTALL_RETRY_MS = 15_000

/** What the shared install owner answered an automatic request with. */
export type CodevalancheDesktopReadyInstallAnswer = { readonly outcome: "launched" | "deferred" | "blocked" | "cancelled" }

export type CodevalancheDesktopAppUpdateLifecycleResult =
  | CodevalancheDesktopAutomaticUpdateDownloadResult
  | { readonly outcome: "settings_unavailable" }
  | { readonly outcome: "unchanged" }
  /** Automatic download is off; the feed was still checked so a new build is noticed. */
  | { readonly outcome: "checked"; readonly status: string }
  | { readonly outcome: "install_scheduled"; readonly version: string }
  /** That version already asked and is waiting quietly for its next turn. */
  | { readonly outcome: "install_waiting"; readonly version: string }
  /** Wave 6 item 4: the ready version installs when the app is closed. */
  | { readonly outcome: "install_at_close"; readonly version: string }

/**
 * Process-lifetime renderer owner, ticked by the already-mounted sidebar update
 * poller. It caches successful settings reads, coalesces concurrent ticks, and
 * never retries inside a tick. A settings-change event invalidates consent for
 * the next existing lifecycle tick.
 */
export function createCodevalancheDesktopAppUpdateLifecycle(input: {
  readonly readSettings: () => Promise<{ readonly ok: boolean; readonly automaticDownload: boolean }>
  readonly readState: () => Promise<CodevalancheDesktopUpdateState>
  readonly sendCommand: (action: "check" | "download") => Promise<CodevalancheDesktopUpdateCommandResult>
  readonly now?: () => number
  readonly checkIntervalMs?: number
  /**
   * Hands a ready version to the shared install owner. Its answer, when it
   * gives one, decides when the same version is asked again: never after it
   * launched or was put off with Later, after a quiet wait when it was blocked.
   */
  readonly scheduleReadyInstall?: (version: string) => void | Promise<CodevalancheDesktopReadyInstallAnswer | null | undefined | void>
  readonly cancelReadyInstall?: () => void
  readonly readyInstallRetryMs?: number
}) {
  const now = input.now ?? Date.now
  const checkIntervalMs = Math.max(1_000, input.checkIntervalMs ?? CODEVALANCHE_DESKTOP_AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)
  const readyInstallRetryMs = Math.max(1_000, input.readyInstallRetryMs ?? CODEVALANCHE_DESKTOP_UPDATE_READY_INSTALL_RETRY_MS)
  let automaticDownload: boolean | null = null
  let settingsGeneration = 0
  let inFlight: Promise<CodevalancheDesktopAppUpdateLifecycleResult> | null = null
  let lastSettledObservation = ""
  let lastSettledAtMs = Number.NEGATIVE_INFINITY
  let checkFailureStreak = 0
  let nextCheckAtMs = Number.NEGATIVE_INFINITY
  /** An automatic download was started and how it ended was not seen yet. */
  let downloadStarted = false
  let failedDownload: { readonly version: string; readonly mostBytes: number; readonly streak: number; readonly retryAtMs: number } | null = null
  /** The ready version last handed over, and when it may be handed over again. */
  let readyInstall: { readonly version: string; answered: boolean; retryAtMs: number } | null = null

  function scheduleReadyInstall(version: string): void {
    const attempt = { version, answered: false, retryAtMs: Number.POSITIVE_INFINITY }
    readyInstall = attempt
    const settle = (answer: CodevalancheDesktopReadyInstallAnswer | null | undefined | void) => {
      if (readyInstall !== attempt) return
      attempt.answered = true
      const outcome = answer?.outcome
      // Launched: the app is restarting into it. Later: the person said not
      // now, and only a click or a new version re-arms it. Anything else
      // (blocked, cancelled, no answer at all) is asked again after the wait.
      attempt.retryAtMs = outcome === "launched" || outcome === "deferred"
        ? Number.POSITIVE_INFINITY
        : now() + readyInstallRetryMs
    }
    let answer: ReturnType<NonNullable<typeof input.scheduleReadyInstall>>
    try {
      answer = input.scheduleReadyInstall?.(version)
    } catch {
      settle(undefined)
      return
    }
    if (answer && typeof (answer as Promise<unknown>).then === "function") {
      void (answer as Promise<CodevalancheDesktopReadyInstallAnswer | null | undefined | void>).then(settle, () => settle(undefined))
    } else {
      settle(undefined)
    }
  }

  /**
   * Records how a check settled and when the next one may run: a failure takes
   * one step down the bounded backoff, a success puts the ordinary interval
   * back. Both halves of D28 live here - without the retry the notice never
   * clears, and without the backoff a feed that is down is read on every 5 s
   * sidebar poll.
   */
  function noteCheckSettled(failed: boolean): void {
    if (!failed) {
      checkFailureStreak = 0
      noteCodevalancheDesktopUpdateCheckFailureStreak(0)
      nextCheckAtMs = now() + checkIntervalMs
      return
    }
    const delay = CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS[checkFailureStreak] ?? checkIntervalMs
    checkFailureStreak += 1
    noteCodevalancheDesktopUpdateCheckFailureStreak(checkFailureStreak)
    nextCheckAtMs = now() + Math.min(delay, checkIntervalMs)
  }

  /**
   * A failed download resumes on the same bounded backoff as a failed check;
   * getting further than ever with that version starts the schedule over. A
   * server that ignores Range restarts from zero, so the count may drop and
   * rise again without getting anywhere.
   */
  function isWaitingToRetryDownload(state: CodevalancheDesktopUpdateState): boolean {
    if (state.status !== "failed" || isCodevalancheDesktopUpdateCheckFailure(state)) return false
    if (downloadStarted) {
      downloadStarted = false
      const last = failedDownload?.version === state.latestVersion ? failedDownload : null
      const streak = last && state.bytesDownloaded <= last.mostBytes ? last.streak + 1 : 0
      const delay = CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS[streak] ?? checkIntervalMs
      failedDownload = { version: state.latestVersion, mostBytes: Math.max(state.bytesDownloaded, last?.mostBytes ?? 0), streak, retryAtMs: now() + Math.min(delay, checkIntervalMs) }
    }
    return failedDownload !== null && now() < failedDownload.retryAtMs
  }

  function isFailedCheck(result: CodevalancheDesktopUpdateCommandResult): boolean {
    return !result.ok
      || (result.state.status === "failed" && isCodevalancheDesktopUpdateCheckFailure(result.state))
  }

  async function run(observedState?: CodevalancheDesktopUpdateState): Promise<CodevalancheDesktopAppUpdateLifecycleResult> {
    if (automaticDownload === null) {
      const settings = await input.readSettings()
      if (!settings.ok) return { outcome: "settings_unavailable" }
      automaticDownload = settings.automaticDownload
    }
    const runGeneration = settingsGeneration

    const state = observedState ?? await input.readState()
    if (!state.enabled) return { outcome: "unavailable", reason: "update_delivery_not_configured" }
    if (automaticDownload && isCodevalancheDesktopUpdateReadyToInstall(state.status) && state.latestVersion && isCodevalancheDesktopUpdateInstalledOnClose(state)) {
      // Wave 6 item 4 (owner, 16 Oct 2026): the ready update installs when the
      // person closes the app. Nothing restarts it on its own; the notice
      // offers "Restart to update" for anyone who wants it now. While the app
      // stays open, the feed is still read on the ordinary interval (and the
      // failed-check backoff), so a newer release replaces the staged one.
      if (readyInstall) {
        input.cancelReadyInstall?.()
        readyInstall = null
      }
      const due = checkFailureStreak > 0 ? now() >= nextCheckAtMs : now() - lastSettledAtMs >= checkIntervalMs
      if (!due) return { outcome: "install_at_close", version: state.latestVersion }
      lastSettledAtMs = now()
      const checked = await input.sendCommand("check")
      noteCheckSettled(isFailedCheck(checked))
      lastSettledObservation = `${checked.state.status}\u0000${checked.state.currentVersion}\u0000${checked.state.latestVersion}`
      return { outcome: "install_at_close", version: state.latestVersion }
    }
    if (automaticDownload && isCodevalancheDesktopUpdateReadyToInstall(state.status) && state.latestVersion && input.scheduleReadyInstall) {
      // #137: the version that already asked waits - no settings read, no
      // activity probe, nothing published - until its answer allows another turn.
      if (readyInstall?.version === state.latestVersion && (!readyInstall.answered || now() < readyInstall.retryAtMs)) {
        return { outcome: "install_waiting", version: state.latestVersion }
      }
      const fresh = await input.readSettings()
      if (!fresh.ok) return { outcome: "settings_unavailable" }
      automaticDownload = fresh.automaticDownload
      if (!automaticDownload || settingsGeneration !== runGeneration) return { outcome: "consent_revoked", reason: "consent_off" }
      scheduleReadyInstall(state.latestVersion)
      return { outcome: "install_scheduled", version: state.latestVersion }
    }
    // One backoff for both consent modes: while a check is failing, nothing
    // re-reads the feed until the scheduled retry is due.
    if (checkFailureStreak > 0 && now() < nextCheckAtMs) return { outcome: "unchanged" }
    if (!automaticDownload) {
      // Consent covers the DOWNLOAD only. Noticing that a newer build exists
      // costs one feed read and moves no bytes, so it happens on the same
      // cadence whether or not automatic download is on - the owner should
      // never have to press "Check for updates" to learn about one
      // (2026-09-02). Anything past idle/up-to-date is already being shown.
      //
      // Except a FAILED CHECK, which is the one status nothing else can leave:
      // it downloaded nothing, so the only way out of it is another check. Read
      // as "already being shown" it stayed on screen for a whole session (D28)
      // while the feed answered 200 the entire time.
      const retryingFailedCheck = state.status === "failed" && isCodevalancheDesktopUpdateCheckFailure(state)
      if (state.status !== "idle" && state.status !== "up-to-date" && !retryingFailedCheck) return { outcome: "disabled" }
      if (!retryingFailedCheck && now() - lastSettledAtMs < checkIntervalMs) return { outcome: "unchanged" }
      lastSettledAtMs = now()
      const checked = await input.sendCommand("check")
      noteCheckSettled(isFailedCheck(checked))
      lastSettledObservation = `${checked.state.status}\u0000${checked.state.currentVersion}\u0000${checked.state.latestVersion}`
      return { outcome: "checked", status: checked.state.status }
    }
    if (isWaitingToRetryDownload(state)) return { outcome: "unchanged" }
    const observation = `${state.status}\u0000${state.currentVersion}\u0000${state.latestVersion}`
    if (
      observation === lastSettledObservation
      && now() - lastSettledAtMs < checkIntervalMs
    ) {
      return { outcome: "unchanged" }
    }

    let settledState = state
    const result = await runCodevalancheDesktopAutomaticUpdateDownload({
      enabled: true,
      readState: async () => state,
      sendCommand: async (action) => {
        const command = await input.sendCommand(action)
        settledState = command.state
        return command
      },
      authorizeDownload: async () => {
        const currentSettings = await input.readSettings()
        if (!currentSettings.ok) {
          automaticDownload = null
          return { ok: false, reason: "settings_unavailable" }
        }
        automaticDownload = currentSettings.automaticDownload
        if (!automaticDownload) return { ok: false, reason: "consent_off" }
        const currentState = await input.readState()
        if (!currentState.enabled) return { ok: false, reason: "delivery_unavailable" }
        if (settingsGeneration !== runGeneration) return { ok: false, reason: "generation_changed" }
        return { ok: true }
      },
    })
    if (result.outcome === "download_started") downloadStarted = true
    if (result.outcome !== "consent_revoked") {
      // A refusal is the automatic path's failed check (or a download the route
      // would not start). Either way it is not a reason to try again on the
      // next 5 s poll.
      noteCheckSettled(result.outcome === "refused")
    }
    if (result.outcome !== "refused" && result.outcome !== "consent_revoked") {
      lastSettledObservation = `${settledState.status}\u0000${settledState.currentVersion}\u0000${settledState.latestVersion}`
      lastSettledAtMs = now()
    }
    return result
  }

  return {
    tick(observedState?: CodevalancheDesktopUpdateState): Promise<CodevalancheDesktopAppUpdateLifecycleResult> {
      if (inFlight) return inFlight
      const current = run(observedState)
      inFlight = current
      void current.finally(() => {
        if (inFlight === current) inFlight = null
      })
      return current
    },
    invalidateSettings(): void {
      input.cancelReadyInstall?.()
      readyInstall = null
      settingsGeneration += 1
      automaticDownload = null
      lastSettledObservation = ""
      lastSettledAtMs = Number.NEGATIVE_INFINITY
      checkFailureStreak = 0
      nextCheckAtMs = Number.NEGATIVE_INFINITY
      failedDownload = null
    },
  }
}
