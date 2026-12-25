import type { CodevalancheDesktopUpdateState } from "../codevalancheDesktopUpdateUiContract.ts"

/**
 * The single persisted application-update preference.
 *
 * Owner, 10 Oct 2026: updates are automatic and ON by default. Automatic means
 * the verified installer is downloaded in the background and installed when
 * the person quits — never during a run, with no relaunch and no elevation
 * prompt. The existing update route owns feed authorization, rollout
 * admission, signer pins, checksums and byte verification; the install at quit
 * is the shell's, armed by the quit gate (`codevalancheDesktopUpdateInstallOnQuit.ts`)
 * and re-verified natively. This module is still deliberately unable to install,
 * restart, open an installer, roll back, or clear staged bytes.
 */
export type CodevalancheDesktopUpdateSettings = {
  readonly automaticDownload: boolean
  /**
   * The one-time default-on migration has been applied to this profile, so
   * `automaticDownload` is the person's own choice and is read as written.
   */
  readonly automaticDownloadMigration: typeof CODEVALANCHE_DESKTOP_UPDATE_AUTOMATIC_DOWNLOAD_MIGRATION
  /**
   * Automatic CLI updates (Codex, Gemini CLI, Kimi) are ON unless the person
   * turned them off (owner, 10 Oct 2026), so only the opt-out is stored: an
   * absent key is the default, and an older build that drops it loses nothing.
   */
  readonly automaticCliUpdates?: false
}

/**
 * Owner, 10 Oct 2026: every existing profile had `automaticDownload: false`
 * only because false was the default, so a profile without this marker is
 * flipped to on — once. The normalized block always carries the marker and the
 * next save of any setting writes it to settings.json; from then on an explicit
 * off is honoured. Persisted data: never change the literal, or every profile
 * that turned updates off is flipped back on.
 */
export const CODEVALANCHE_DESKTOP_UPDATE_AUTOMATIC_DOWNLOAD_MIGRATION = "default-on-2026-10-10" as const

/**
 * The only constructor writers use, so a person's choice always carries the
 * marker. A writer passes the block it is replacing as `current`: every other
 * field in it (another lane's preference) is kept as it was.
 */
export function createCodevalancheDesktopUpdateSettings(
  automaticDownload: boolean,
  current?: unknown,
): CodevalancheDesktopUpdateSettings {
  const kept = current && typeof current === "object" && !Array.isArray(current)
    ? current as Record<string, unknown>
    : {}
  return {
    ...kept,
    automaticDownload,
    automaticDownloadMigration: CODEVALANCHE_DESKTOP_UPDATE_AUTOMATIC_DOWNLOAD_MIGRATION,
  } as CodevalancheDesktopUpdateSettings
}

export function createDefaultCodevalancheDesktopUpdateSettings(): CodevalancheDesktopUpdateSettings {
  return createCodevalancheDesktopUpdateSettings(true)
}

export function normalizeCodevalancheDesktopUpdateSettings(input: unknown): CodevalancheDesktopUpdateSettings {
  const record = (input && typeof input === "object" && !Array.isArray(input) ? input : {}) as Record<string, unknown>
  // Unmarked: written before 10 Oct 2026, when off was merely the default.
  const chosen = record.automaticDownloadMigration === CODEVALANCHE_DESKTOP_UPDATE_AUTOMATIC_DOWNLOAD_MIGRATION
  // Normalizing is a whitelist: the app-update choice plus the CLI opt-out.
  // `cliRevertedFrom`, written by builds that had a CLI revert (10-11 Oct 2026),
  // is read past and dropped: there is no revert, so no version is held back,
  // and the next save of any setting removes it from settings.json.
  return createCodevalancheDesktopUpdateSettings(chosen ? record.automaticDownload === true : true, {
    ...(record.automaticCliUpdates === false ? { automaticCliUpdates: false as const } : {}),
  })
}

export function isCodevalancheDesktopAutomaticCliUpdateEnabled(input: unknown): boolean {
  return normalizeCodevalancheDesktopUpdateSettings(input).automaticCliUpdates !== false
}

/** The two toggles share `updates`; each write keeps the other's value. */
export function withCodevalancheDesktopAutomaticDownload(current: unknown, automaticDownload: boolean): CodevalancheDesktopUpdateSettings {
  return { ...normalizeCodevalancheDesktopUpdateSettings(current), automaticDownload }
}

export function withCodevalancheDesktopAutomaticCliUpdates(current: unknown, enabled: boolean): CodevalancheDesktopUpdateSettings {
  const { automaticCliUpdates: _previous, ...rest } = normalizeCodevalancheDesktopUpdateSettings(current)
  return enabled ? rest : { ...rest, automaticCliUpdates: false }
}

type AutomaticDownloadReading = Pick<CodevalancheDesktopUpdateState,
  "enabled" | "latestVersion" | "downloadInterrupted" | "downloadCancelled"> & { readonly status: string }

type CodevalancheDesktopAutomaticUpdateCommandResult = {
  readonly ok: boolean
  readonly error?: string
  readonly state: AutomaticDownloadReading
}

export type CodevalancheDesktopAutomaticUpdateDownloadResult =
  | { readonly outcome: "disabled" }
  | { readonly outcome: "unavailable"; readonly reason: string }
  | { readonly outcome: "already_handled"; readonly status: string }
  | { readonly outcome: "no_update" }
  | { readonly outcome: "refused"; readonly reason: string }
  | {
      readonly outcome: "consent_revoked"
      readonly reason: "consent_off" | "settings_unavailable" | "delivery_unavailable" | "generation_changed"
    }
  | { readonly outcome: "download_started"; readonly version: string }

const ALREADY_HANDLED_STATUSES = new Set([
  "checking",
  "downloading",
  "paused",
  "verifying",
  "downloaded",
  "ready_to_install",
  "installing",
  "recovery-required",
])

/**
 * An offered version, or one whose download was interrupted (the app closed,
 * the connection dropped): its kept bytes read "paused" although nobody paused
 * it, and "download" continues them. Any other pause stays, and a version the
 * person cancelled waits for them or for a newer one.
 */
function canDownloadAutomatically(state: AutomaticDownloadReading): boolean {
  return state.latestVersion.trim() !== ""
    && ((state.status === "available" && state.downloadCancelled !== true) || (state.status === "paused" && state.downloadInterrupted === true))
}

/**
 * Runs through the existing authorized update route and no other door.
 * `sendCommand` is narrowed to `check | download`, so an automatic caller
 * cannot install, restart, clear, cancel, or otherwise mutate staged/user data.
 */
export async function runCodevalancheDesktopAutomaticUpdateDownload(input: {
  readonly enabled: boolean
  readonly readState: () => Promise<AutomaticDownloadReading>
  readonly sendCommand: (
    action: "check" | "download",
  ) => Promise<CodevalancheDesktopAutomaticUpdateCommandResult>
  readonly authorizeDownload?: () => Promise<
    | { readonly ok: true }
    | {
        readonly ok: false
        readonly reason: "consent_off" | "settings_unavailable" | "delivery_unavailable" | "generation_changed"
      }
  >
}): Promise<CodevalancheDesktopAutomaticUpdateDownloadResult> {
  if (!input.enabled) return { outcome: "disabled" }

  const initial = await input.readState()
  if (!initial.enabled) {
    return { outcome: "unavailable", reason: "update_delivery_not_configured" }
  }
  if (ALREADY_HANDLED_STATUSES.has(initial.status) && !canDownloadAutomatically(initial)) {
    return { outcome: "already_handled", status: initial.status }
  }

  const checked = canDownloadAutomatically(initial)
    ? { ok: true, state: initial }
    : await input.sendCommand("check")
  if (!checked.ok) {
    return { outcome: "refused", reason: checked.error || "update_check_failed" }
  }
  if (!checked.state.enabled) {
    return { outcome: "unavailable", reason: "update_delivery_not_configured" }
  }
  if (!canDownloadAutomatically(checked.state)) {
    return { outcome: "no_update" }
  }

  const authorization = await input.authorizeDownload?.()
  if (authorization && !authorization.ok) {
    return { outcome: "consent_revoked", reason: authorization.reason }
  }

  const downloaded = await input.sendCommand("download")
  if (!downloaded.ok) {
    return { outcome: "refused", reason: downloaded.error || "update_download_failed" }
  }
  return { outcome: "download_started", version: checked.state.latestVersion }
}
