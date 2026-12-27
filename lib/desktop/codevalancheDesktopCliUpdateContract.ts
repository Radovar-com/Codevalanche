const CLI_VERSION = /^\d+\.\d+(?:\.\d+){0,2}(?:[-+][0-9A-Za-z.-]+)?$/u

/**
 * What a failed CLI install or update means for the person looking at
 * Settings, in the few shapes that call for a different next step. The raw
 * code is never the sentence: it stays in a details disclosure and in
 * `main.log`.
 */
export type CodevalancheDesktopCliUpdateFailureClass =
  /** The install step failed after the previous installation was preserved; it was put back. */
  | "rolled_back"
  /** Nothing reached the installation: the download failed, stalled or did not verify. */
  | "nothing_changed"
  /** The new version was too slow to answer its trial start; the one in use was kept. */
  | "check_timed_out"
  /** There is no newer qualified version to install, so the current one was kept. */
  | "no_newer_version"
  /** The install failed AND the previous installation could not be put back. */
  | "restore_failed"
  /** The CLI on disk is not an installation this app may safely change. */
  | "untrusted_install"
  /** Codevalanche's native updater could not run. */
  | "updater_unavailable"
  /**
   * A running copy of the CLI, or another program holding its files, is the
   * known cause: the only class whose sentence says to close terminals (#138).
   */
  | "in_use"
  /** Anything else: the cause is not known, so the sentence names none (#138). */
  | "try_again"

/**
 * Every refusal `codevalanche-cli-update-host` prints, spelled exactly as the
 * host spells it (desktop/native/rust/codevalanche-cli-update/src/main.rs).
 * A test reads the host source and fails when a code is added there without
 * being classified here.
 */
export const CODEVALANCHE_DESKTOP_CLI_UPDATE_HOST_FAILURE_CLASSES = {
  // The trusted-key list compiled into the host does not parse. Only a broken
  // build can do that, and no manifest can be checked without it.
  cli_update_busy: "try_again",
  cli_update_cli_in_use: "in_use",
  cli_update_lease_invalid: "try_again",
  cli_update_previous_unavailable: "try_again",
  cli_update_command_failed: "rolled_back",
  cli_update_command_timeout: "nothing_changed",
  cli_update_download_failed: "nothing_changed",
  cli_update_package_tarball_unavailable: "nothing_changed",
  cli_update_package_digest_mismatch: "nothing_changed",
  cli_update_version_probe_timeout: "nothing_changed",
  cli_update_version_unchanged: "no_newer_version",
  cli_update_package_not_qualified: "no_newer_version",
  cli_update_restore_failed: "restore_failed",
  cli_update_executable_invalid: "untrusted_install",
  cli_update_executable_unavailable: "untrusted_install",
  cli_update_executable_untrusted: "untrusted_install",
  cli_update_file_identity_unavailable: "untrusted_install",
  cli_update_file_identity_untrusted: "untrusted_install",
  cli_update_home_unavailable: "updater_unavailable",
  cli_update_host_job_assignment_failed: "updater_unavailable",
  cli_update_host_job_create_failed: "updater_unavailable",
  cli_update_identity_handle_cap_exceeded: "updater_unavailable",
  cli_update_pin_manifest_invalid: "updater_unavailable",
  cli_update_process_containment_failed: "updater_unavailable",
  cli_update_request_invalid: "updater_unavailable",
  cli_update_request_read_failed: "updater_unavailable",
  cli_update_spawn_failed: "updater_unavailable",
  cli_update_unsupported_platform: "updater_unavailable",
  // The locked files changed between verification and use: another program
  // (a running copy, its own updater) wrote them while the update ran.
  cli_update_file_identity_changed: "in_use",
  cli_update_package_preservation_failed: "try_again",
  cli_update_version_probe_failed: "try_again",
} as const satisfies Readonly<Record<string, CodevalancheDesktopCliUpdateFailureClass>>

/**
 * Refusals the desktop shell adds on top of the host's: the Tauri authority
 * (desktop/src-tauri/src/commands/authorities/cli_update.rs and its adapter)
 * and the Settings bridge client itself.
 */
// Historical notices in an upgraded profile still receive useful advice.
// These codes cannot be emitted by, or admitted as replies from, the native host.
const LEGACY_CLI_UPDATE_FAILURE_CLASSES = {
  harness_manifest_high_water_invalid: "updater_unavailable",
  harness_manifest_trusted_keys_invalid: "updater_unavailable",
  harness_manifest_revision_rollback: "updater_unavailable",
  harness_manifest_revision_conflict: "updater_unavailable",
  cli_update_app_too_old: "no_newer_version",
  cli_update_manifest_package_ignored: "try_again",
  cli_update_package_canary_failed: "rolled_back",
  cli_update_pending_recovery_required: "try_again",
  cli_update_pending_recovery_unsupported_platform: "updater_unavailable",
  cli_update_pin_manifest_expired: "no_newer_version",
  cli_update_previous_invalid: "restore_failed",
  cli_update_recheck_failed: "try_again",
  cli_update_native_package_mismatch: "rolled_back",
  cli_update_package_bin_invalid: "untrusted_install",
  cli_update_package_manifest_invalid: "untrusted_install",
  cli_update_package_ownership_escape: "untrusted_install",
  cli_update_package_prefix_unavailable: "untrusted_install",
  cli_update_package_prefix_untrusted: "untrusted_install",
  cli_update_package_unavailable: "untrusted_install",
  cli_update_package_untrusted: "untrusted_install",
  cli_update_self_check_failed: "updater_unavailable",
  cli_update_self_check_scratch_unavailable: "updater_unavailable",
} as const satisfies Readonly<Record<string, CodevalancheDesktopCliUpdateFailureClass>>

export const CODEVALANCHE_DESKTOP_CLI_UPDATE_SHELL_FAILURE_CLASSES = {
  cli_update_cli_state_unavailable: "try_again",
  cli_update_lease_release_failed: "try_again",
  cli_update_not_runnable: "no_newer_version",
  cli_update_host_timeout: "nothing_changed",
  cli_update_host_unavailable: "updater_unavailable",
  cli_update_host_spawn_failed: "updater_unavailable",
  cli_update_host_write_failed: "updater_unavailable",
  cli_update_host_response_invalid: "updater_unavailable",
  cli_update_frame_invalid: "updater_unavailable",
  cli_update_response_invalid: "updater_unavailable",
  cli_update_bridge_unavailable: "updater_unavailable",
  cli_update_route_unavailable: "untrusted_install",
  cli_install_bridge_unavailable: "updater_unavailable",
  codevalanche_update_failed: "updater_unavailable",
  cli_update_recheck_route_changed: "try_again",
  cli_update_recheck_version_stale: "try_again",
  cli_update_failed: "try_again",
  cli_install_failed: "try_again",
} as const satisfies Readonly<Record<string, CodevalancheDesktopCliUpdateFailureClass>>

/**
 * Codex CLI updates install a signed runtime pack (`/api/codevalanche-desktop/runtime-packs`),
 * so its refusals are `CodevalancheRuntimePackActivationRefusal` codes
 * (lib/ai/runtimePackActivation.ts). Everything but the pointer swap runs
 * before the active pack changes, so a refused download or verification left
 * the CLI as it was. Unclassified, a DNS refusal read "close any terminal".
 */
export const CODEVALANCHE_DESKTOP_CLI_UPDATE_RUNTIME_PACK_FAILURE_CLASSES = {
  download_failed: "nothing_changed",
  archive_invalid: "nothing_changed",
  extraction_failed: "nothing_changed",
  payload_invalid: "nothing_changed",
  signature_invalid: "updater_unavailable",
  descriptor_invalid: "updater_unavailable",
  publisher_invalid: "updater_unavailable",
  rollback_refused: "no_newer_version",
  canary_failed: "rolled_back",
  canary_timed_out: "check_timed_out",
  // A Codex run started while the pack downloaded; the verified pack waits.
  runtime_pack_busy: "in_use",
} as const satisfies Readonly<Record<string, CodevalancheDesktopCliUpdateFailureClass>>

const FAILURE_CLASSES: Readonly<Record<string, CodevalancheDesktopCliUpdateFailureClass>> = {
  ...LEGACY_CLI_UPDATE_FAILURE_CLASSES,
  ...CODEVALANCHE_DESKTOP_CLI_UPDATE_HOST_FAILURE_CLASSES,
  ...CODEVALANCHE_DESKTOP_CLI_UPDATE_SHELL_FAILURE_CLASSES,
  ...CODEVALANCHE_DESKTOP_CLI_UPDATE_RUNTIME_PACK_FAILURE_CLASSES,
}

/**
 * The class of a failure code. A code nobody classified is `try_again`, never
 * an invented reassurance and never an invented cause: until 12 Oct 2026
 * (#138) its sentence told the person to close every terminal, which is the
 * `in_use` class's advice, whatever had actually failed. A host self-check code carries its failure variant
 * after a colon (`cli_update_self_check_failed:Timeout`); the variant is detail.
 */
export function classifyCodevalancheDesktopCliUpdateFailure(
  code: string | null | undefined,
): CodevalancheDesktopCliUpdateFailureClass {
  if (typeof code !== "string" || code.length === 0) return "try_again"
  const base = code.split(":", 1)[0] ?? ""
  return Object.prototype.hasOwnProperty.call(FAILURE_CLASSES, base)
    ? FAILURE_CLASSES[base]!
    : "try_again"
}

const ERROR_CODES: ReadonlySet<string> = new Set(Object.keys(CODEVALANCHE_DESKTOP_CLI_UPDATE_HOST_FAILURE_CLASSES))
const DIAGNOSTIC_STEPS = new Set(["fetch", "install", "update"])
/** The host's own bound on a stderr tail, in characters. */
const MAX_DIAGNOSTIC_TAIL_CHARS = 1000

/**
 * Which host step failed, how it exited, and the last few sanitized stderr
 * lines. The host sends it with a refusal only when a spawned step failed.
 */
export type CodevalancheDesktopCliUpdateStepDiagnostic = {
  readonly step: "fetch" | "install" | "update"
  readonly exitCode: number | null
  readonly stderrTail: string
}

export type CodevalancheDesktopCliUpdateHostEnvelope =
  | { readonly ok: true; readonly beforeVersion: string; readonly afterVersion: string }
  | {
      readonly ok: false
      readonly code: string
      readonly diagnostic?: CodevalancheDesktopCliUpdateStepDiagnostic
    }

export function readCodevalancheDesktopCliUpdateHostEnvelope(
  value: unknown,
): CodevalancheDesktopCliUpdateHostEnvelope | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.ok === true) {
    if (!hasExactKeys(record, ["afterVersion", "beforeVersion", "ok"])) return null
    if (typeof record.beforeVersion !== "string" || !CLI_VERSION.test(record.beforeVersion)
      || typeof record.afterVersion !== "string" || !CLI_VERSION.test(record.afterVersion)
      || record.beforeVersion === record.afterVersion) return null
    return { ok: true, beforeVersion: record.beforeVersion, afterVersion: record.afterVersion }
  }
  if (record.ok === false) {
    const withDiagnostic = "diagnostic" in record
    if (!hasExactKeys(record, withDiagnostic ? ["code", "diagnostic", "ok"] : ["code", "ok"])
      || typeof record.code !== "string"
      || !ERROR_CODES.has(record.code)) return null
    if (!withDiagnostic) return { ok: false, code: record.code }
    const diagnostic = readStepDiagnostic(record.diagnostic)
    return diagnostic ? { ok: false, code: record.code, diagnostic } : null
  }
  return null
}

function readStepDiagnostic(value: unknown): CodevalancheDesktopCliUpdateStepDiagnostic | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (!hasExactKeys(record, ["exitCode", "stderrTail", "step"])) return null
  if (typeof record.step !== "string" || !DIAGNOSTIC_STEPS.has(record.step)) return null
  if (record.exitCode !== null
    && !(typeof record.exitCode === "number" && Number.isInteger(record.exitCode)
      && record.exitCode >= -(2 ** 31) && record.exitCode < 2 ** 31)) return null
  if (typeof record.stderrTail !== "string"
    || [...record.stderrTail].length > MAX_DIAGNOSTIC_TAIL_CHARS) return null
  return {
    step: record.step as CodevalancheDesktopCliUpdateStepDiagnostic["step"],
    exitCode: record.exitCode as number | null,
    stderrTail: record.stderrTail,
  }
}

function hasExactKeys(record: Record<string, unknown>, expected: string[]): boolean {
  const keys = Object.keys(record).sort()
  return keys.length === expected.length && keys.every((key, index) => key === expected[index])
}
