export type CodevalancheDesktopSettingsLoadSource = "file" | "default"

/**
 * Why a Settings load produced its value. `source` intentionally stays the
 * coarse persistence truth (`file` vs `default`); this state distinguishes a
 * legitimate fresh install from corruption and filesystem failures.
 */
export type CodevalancheDesktopSettingsLoadState =
  | "file"
  | "defaults_unprobed"
  | "missing_file"
  | "invalid_file"
  | "read_failed"

export type CodevalancheDesktopSettingsAuthorityState = {
  /** True only when the Desktop sidecar explicitly declared its settings path. */
  readonly declared: boolean
  /** False means no readiness or model claim may be derived from fallback defaults. */
  readonly ready: boolean
  /**
   * `first_run_defaults` is safe only for the canonical settings.json derived
   * from Electron userData: local providers keep their shipped defaults while
   * every remote/subscription provider remains disabled.
   */
  readonly state:
    | "settings_file"
    | "first_run_defaults"
    | "undeclared_defaults"
    | "unavailable"
  /** Sanitized public code; never the raw loader error or filesystem path. */
  readonly error: "settings_unavailable" | null
}
