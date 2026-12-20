/**
 * Owner, 10 Oct 2026: a downloaded, verified update installs WHEN THE PERSON
 * QUITS — never during a run, with no relaunch and no elevation prompt.
 *
 * This is the renderer's half, and it can only ARM. The quit gate
 * (`app/studio/_components/codevalancheStudioQuitGateModel.ts`) calls it once
 * the close question is answered; it asks the shell to install the version
 * that is staged and ready, and only while the person's one switch
 * (`updates.automaticDownload`) is on. Everything that decides whether an
 * installer actually runs is native and re-checked at exit
 * (`desktop/src-tauri/src/commands/authorities/update.rs`,
 * `launch_install_on_quit_at`): the staged record, the bytes, the activity,
 * whether Windows would ask for elevation, and that the shell's own teardown
 * finished. A refusal here leaves the update staged for the next quit or the
 * "Restart to update" control. Nothing in this module throws.
 *
 * Live bug #38 (10 Oct 2026): the four requests ran one after another inside
 * the preference save's 2 s bound, so a slow answer meant nothing installed
 * and nothing said why. The two reads now start together when the close is
 * requested (`prepare...`), the arm has its own bound in the quit gate, and
 * every reason it armed nothing - except "no update is ready" - is reported to
 * the shell, which writes it to main.log (`reportSkipped`).
 */
import { normalizeCodevalancheDesktopUpdateSettings } from "./codevalancheDesktopUpdateAutoDownload.ts"
import { isCodevalancheDesktopUpdateInstalledOnClose, isCodevalancheDesktopUpdateReadyToInstall } from "../codevalancheDesktopUpdateUiContract.ts"
import { getCodevalancheDesktopUpdateInstallOwner } from "./codevalancheDesktopUpdateInstallOwner.ts"

export type CodevalancheDesktopUpdateInstallOnQuitSkipReason =
  | "not_ready" | "state_unavailable" | "automatic_off" | "settings_unavailable" | "countdown_incomplete"

export type CodevalancheDesktopUpdateInstallOnQuitArmOutcome =
  | { readonly outcome: "armed"; readonly version: string }
  | { readonly outcome: "skipped"; readonly reason: CodevalancheDesktopUpdateInstallOnQuitSkipReason }
  | { readonly outcome: "refused"; readonly reason: string }

export type CodevalancheDesktopUpdateInstallOnQuitPrepared =
  | {
    readonly ready: true
    readonly version: string
    /**
     * Wave 6 item 4: the update installs when the app is closed, so closing
     * arms it without the idle countdown having run first. Absent/false keeps
     * the previous rule (only after a completed countdown), which is what a
     * remote switch-off of `installOnClose` restores.
     */
    readonly installOnClose?: boolean
  }
  | { readonly ready: false; readonly reason: CodevalancheDesktopUpdateInstallOnQuitSkipReason }

/** The two reads, together; started as soon as the close is requested. */
export async function prepareCodevalancheDesktopUpdateInstallOnQuit(input: {
  readonly readState: () => Promise<{ readonly status: string; readonly latestVersion: string; readonly restartPolicy?: string }>
  readonly readSettings: () => Promise<{ readonly ok: boolean; readonly settings?: { readonly updates?: unknown } | null }>
}): Promise<CodevalancheDesktopUpdateInstallOnQuitPrepared> {
  const settled = (read: () => Promise<unknown>) => Promise.resolve().then(read).then(
    (value) => ({ ok: true as const, value }),
    () => ({ ok: false as const }),
  )
  const [state, settings] = await Promise.all([settled(input.readState), settled(input.readSettings)])
  if (!state.ok) return { ready: false, reason: "state_unavailable" }
  const { status, latestVersion, restartPolicy } = state.value as { readonly status: string; readonly latestVersion: string; readonly restartPolicy?: string }
  const version = String(latestVersion ?? "").trim()
  if (!isCodevalancheDesktopUpdateReadyToInstall(status) || !version) return { ready: false, reason: "not_ready" }
  const read = settings.ok ? settings.value as { readonly ok?: boolean; readonly settings?: { readonly updates?: unknown } | null } : null
  if (!read?.ok) return { ready: false, reason: "settings_unavailable" }
  if (!normalizeCodevalancheDesktopUpdateSettings(read.settings?.updates).automaticDownload) {
    return { ready: false, reason: "automatic_off" }
  }
  return { ready: true, version, installOnClose: isCodevalancheDesktopUpdateInstalledOnClose({ restartPolicy: restartPolicy === "when-idle" ? "when-idle" : undefined }) }
}

/** After the close question was answered: publish the activity, then arm. */
export async function commitCodevalancheDesktopUpdateInstallOnQuit(
  prepared: Promise<CodevalancheDesktopUpdateInstallOnQuitPrepared>,
  input: {
    /** The person chose Quit over running work; the shell stops it before installing. */
    readonly quitConfirmed: boolean
    readonly hasCompletedCountdown?: (version: string) => boolean
    /** The shell judges "nothing running" from a snapshot published now, not an old one. */
    readonly publishActivity: () => Promise<unknown>
    readonly arm: (version: string, quitConfirmed: boolean) => Promise<{ readonly ok: boolean; readonly error?: string }>
    /** Why nothing was armed, for main.log. Not called for "no update is ready". */
    readonly reportSkipped?: (reason: string) => Promise<void>
  },
): Promise<CodevalancheDesktopUpdateInstallOnQuitArmOutcome> {
  let ready: CodevalancheDesktopUpdateInstallOnQuitPrepared
  try {
    ready = await prepared
  } catch {
    ready = { ready: false, reason: "state_unavailable" }
  }
  if (!ready.ready) {
    if (ready.reason !== "not_ready") await Promise.resolve(input.reportSkipped?.(ready.reason)).catch(() => undefined)
    return { outcome: "skipped", reason: ready.reason }
  }
  const countdownCompleted = input.hasCompletedCountdown ?? ((version) => getCodevalancheDesktopUpdateInstallOwner()?.hasCompletedCountdown(version) === true)
  // Wave 6 item 4: closing the app IS the moment to install; the native gate
  // still re-checks the staged bytes, the activity and elevation at exit.
  const hasCompletedCountdown = ready.installOnClose === true ? () => true : countdownCompleted
  if (!hasCompletedCountdown(ready.version)) {
    getCodevalancheDesktopUpdateInstallOwner()?.cancel()
    return { outcome: "skipped", reason: "countdown_incomplete" }
  }
  try {
    try {
      if (await input.publishActivity() !== true) return { outcome: "refused", reason: "update_install_on_quit_failed" }
    } catch { return { outcome: "refused", reason: "update_install_on_quit_failed" } }
    // A refusal is written to main.log by the shell itself.
    if (!hasCompletedCountdown(ready.version)) return { outcome: "skipped", reason: "countdown_incomplete" }
    const armed = await input.arm(ready.version, false)
    return armed.ok
      ? { outcome: "armed", version: ready.version }
      : { outcome: "refused", reason: armed.error || "update_install_on_quit_failed" }
  } catch {
    return { outcome: "refused", reason: "update_install_on_quit_failed" }
  }
}

export async function armCodevalancheDesktopUpdateInstallOnQuitWhenReady(input: {
  readonly quitConfirmed: boolean
  readonly hasCompletedCountdown?: (version: string) => boolean
  readonly readState: () => Promise<{ readonly status: string; readonly latestVersion: string }>
  readonly readSettings: () => Promise<{ readonly ok: boolean; readonly settings?: { readonly updates?: unknown } | null }>
  readonly publishActivity: () => Promise<unknown>
  readonly arm: (version: string, quitConfirmed: boolean) => Promise<{ readonly ok: boolean; readonly error?: string }>
  readonly reportSkipped?: (reason: string) => Promise<void>
}): Promise<CodevalancheDesktopUpdateInstallOnQuitArmOutcome> {
  return await commitCodevalancheDesktopUpdateInstallOnQuit(prepareCodevalancheDesktopUpdateInstallOnQuit(input), input)
}
