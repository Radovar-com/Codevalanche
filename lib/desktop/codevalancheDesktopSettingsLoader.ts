import path from "node:path"
import { parseCodevalancheJsonText } from "../jsonText.ts"
import { hasUnsupportedSettingsSchema, UNSUPPORTED_SETTINGS_SCHEMA } from "./codevalancheDesktopSettingsFileState.ts"
import { parseCodevalancheInstallerLocale } from "./localization/codevalancheInstallerLocale.ts"
import os from "node:os"
import type { CodevalancheDesktopProviderSettingsWarning } from "./settings/index.ts"

import {
  createDefaultCodevalancheDesktopSettings,
  decodeCodevalancheDesktopSettingsBackup,
  redactCodevalancheDesktopSettings,
  type CodevalancheDesktopSettings,
} from "./codevalancheDesktopSettings.ts"
import {
  codevalancheDesktopWindowsDotRoot,
  resolveCodevalancheDesktopPlatformUserDataRoot,
  type CodevalancheDesktopUserDataRootDeps,
} from "./codevalancheDesktopUserDataRoot.ts"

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

export type CodevalancheDesktopSettingsLoaderEnv = {
  CODEVALANCHE_DESKTOP_SETTINGS_PATH?: string
  CODEVALANCHE_DESKTOP_USER_DATA_DIR?: string
  LOCALAPPDATA?: string
  APPDATA?: string
  HOME?: string
  USERPROFILE?: string
} & Record<string, string | undefined>

export type CodevalancheDesktopSettingsLoadResult = {
  readonly settings: CodevalancheDesktopSettings
  readonly source: CodevalancheDesktopSettingsLoadSource
  readonly state: CodevalancheDesktopSettingsLoadState
  readonly settingsPath: string | null
  readonly error: string | null
  /** Recoverable field diagnostics contain no model bytes or credential refs. */
  readonly warnings?: readonly CodevalancheDesktopProviderSettingsWarning[]
}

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

export type CodevalancheDesktopSettingsLoaderInput = {
  readonly env?: CodevalancheDesktopSettingsLoaderEnv
  readonly readText?: (filePath: string) => Promise<string>
}

export function resolveCodevalancheDesktopSettingsPath(
  env: CodevalancheDesktopSettingsLoaderEnv = {},
  deps: CodevalancheDesktopUserDataRootDeps = {},
): string | null {
  const explicitPath = normalizeAbsolutePath(env.CODEVALANCHE_DESKTOP_SETTINGS_PATH)
  if (explicitPath) return explicitPath

  const userDataDir = normalizeAbsolutePath(env.CODEVALANCHE_DESKTOP_USER_DATA_DIR)
  if (userDataDir) return path.join(userDataDir, "settings.json")

  return path.join(resolveCodevalancheDesktopPlatformDataDir(env, deps), "settings.json")
}

export async function loadCodevalancheDesktopSettings(
  input: CodevalancheDesktopSettingsLoaderInput = {},
): Promise<CodevalancheDesktopSettingsLoadResult> {
  const settingsPath = resolveCodevalancheDesktopSettingsPath(input.env)
  if (!settingsPath || !input.readText) {
    return buildDefaultCodevalancheDesktopSettingsLoadResult(settingsPath, "defaults_unprobed", null)
  }

  try {
    const raw = await input.readText(settingsPath)
    // Same byte budget as the native Settings reader. An input we cannot
    // inspect is not evidence that the file needs to be restored.
    if (Buffer.byteLength(raw, "utf8") > 32 * 1024 * 1024) {
      return buildDefaultCodevalancheDesktopSettingsLoadResult(settingsPath, "read_failed", "settings_document_invalid")
    }
    let saved: unknown
    try {
      saved = parseCodevalancheJsonText(raw)
    } catch {
      return buildDefaultCodevalancheDesktopSettingsLoadResult(settingsPath, "invalid_file", "Failed to parse JSON")
    }
    if (hasUnsupportedSettingsSchema(saved)) {
      return buildDefaultCodevalancheDesktopSettingsLoadResult(settingsPath, "read_failed", UNSUPPORTED_SETTINGS_SCHEMA)
    }
    const parsed = decodeCodevalancheDesktopSettingsBackup(saved)
    if (!parsed.ok || !parsed.settings) {
      return buildDefaultCodevalancheDesktopSettingsLoadResult(
        settingsPath,
        "invalid_file",
        parsed.error || "invalid_settings_file",
      )
    }

    const localization = (saved as { localization?: { uiLocale?: unknown } }).localization
    const settings = redactCodevalancheDesktopSettings(parsed.settings)
    const hasPreference = localization && Object.prototype.hasOwnProperty.call(localization, "uiLocale")
    return {
      settings: hasPreference ? settings : await withInstallerLocale(settings, input),
      source: "file",
      state: "file",
      settingsPath,
      error: null,
      ...(parsed.warnings?.length ? { warnings: parsed.warnings } : {}),
    }
  } catch (error) {
    if (isCodevalancheDesktopSettingsFileMissingError(error)) {
      const loaded = buildDefaultCodevalancheDesktopSettingsLoadResult(
        settingsPath,
        "missing_file",
        "settings_file_missing",
      )
      return { ...loaded, settings: await withInstallerLocale(loaded.settings, input) }
    }
    return buildDefaultCodevalancheDesktopSettingsLoadResult(
      settingsPath,
      "read_failed",
      "settings_file_read_failed",
    )
  }
}

async function withInstallerLocale(
  settings: CodevalancheDesktopSettings,
  input: CodevalancheDesktopSettingsLoaderInput,
): Promise<CodevalancheDesktopSettings> {
  const resources = normalizeAbsolutePath(input.env?.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH)
  if (resources && input.readText) {
    try {
      const locale = parseCodevalancheInstallerLocale(await input.readText(path.join(resources, "installer-language.txt")))
      if (locale) return { ...settings, localization: { ...settings.localization!, uiLocale: locale } }
    } catch { /* Metadata is optional; OS language remains the default. */ }
  }
  return settings
}

export function resolveCodevalancheDesktopSettingsAuthority(input: {
  readonly env?: CodevalancheDesktopSettingsLoaderEnv
  readonly loaded: CodevalancheDesktopSettingsLoadResult
}): CodevalancheDesktopSettingsAuthorityState {
  const declared = Boolean(
    input.env?.CODEVALANCHE_DESKTOP_SETTINGS_PATH?.trim()
    || input.env?.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim(),
  )

  // Browser/legacy composition roots never declared Desktop settings as an
  // authority. Preserve their compatibility behavior instead of treating a
  // platform-default path as an enforced Desktop configuration.
  if (!declared) {
    return {
      declared: false,
      ready: true,
      state: input.loaded.state === "file" ? "settings_file" : "undeclared_defaults",
      error: null,
    }
  }

  if (input.loaded.state === "file" && input.loaded.error === null) {
    return { declared: true, ready: true, state: "settings_file", error: null }
  }

  if (
    input.loaded.state === "missing_file"
    && isCodevalancheDesktopCanonicalFirstRunLocation(input.env)
  ) {
    return { declared: true, ready: true, state: "first_run_defaults", error: null }
  }

  return {
    declared: true,
    ready: false,
    state: "unavailable",
    error: "settings_unavailable",
  }
}

/** Shared by synchronous invocation-time readers that cannot call the async
 * loader but must apply the exact same first-run distinction. */
export function isCodevalancheDesktopFirstRunSettingsMissing(input: {
  readonly env?: CodevalancheDesktopSettingsLoaderEnv
  readonly error: unknown
}): boolean {
  return isCodevalancheDesktopCanonicalFirstRunLocation(input.env)
    && isCodevalancheDesktopSettingsFileMissingError(input.error)
}

export function isCodevalancheDesktopSettingsFileMissingError(error: unknown): boolean {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code
    // Defect 4 (3 Dec 2026): a real code decides. Access denied or a busy file
    // whose path or sentence holds the words is not "no settings yet".
    if (typeof code === "string" && code) return code.toUpperCase() === "ENOENT"
  }
  // Only an error with no code at all is still read by its sentence.
  return error instanceof Error && /\benoent\b|no such file or directory/i.test(error.message)
}

function buildDefaultCodevalancheDesktopSettingsLoadResult(
  settingsPath: string | null,
  state: Exclude<CodevalancheDesktopSettingsLoadState, "file">,
  error: string | null,
): CodevalancheDesktopSettingsLoadResult {
  return {
    settings: createDefaultCodevalancheDesktopSettings(),
    source: "default",
    state,
    settingsPath,
    error,
  }
}

/**
 * A missing file is a first run only inside the declared profile: the
 * profile's own `settings.json`, whether or not the path is also spelled out
 * (test mode names both, 23 Nov 2026). A lone explicit path elsewhere that is
 * missing may be an unmounted disk, so it stays refused. Same rule as the Rust
 * settings store (`names_profile_settings_file`).
 */
function isCodevalancheDesktopCanonicalFirstRunLocation(
  env: CodevalancheDesktopSettingsLoaderEnv | undefined,
): boolean {
  const profile = normalizeAbsolutePath(env?.CODEVALANCHE_DESKTOP_USER_DATA_DIR)
  if (profile === null) return false
  if (!env?.CODEVALANCHE_DESKTOP_SETTINGS_PATH?.trim()) return true
  const explicit = normalizeAbsolutePath(env.CODEVALANCHE_DESKTOP_SETTINGS_PATH)
  if (explicit === null) return false
  const same = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
  return same(explicit, path.join(profile, "settings.json"))
}

function resolveCodevalancheDesktopPlatformDataDir(
  env: CodevalancheDesktopSettingsLoaderEnv,
  deps: CodevalancheDesktopUserDataRootDeps = {},
): string {
  const localAppData = normalizeAbsolutePath(env.LOCALAPPDATA)
  if (localAppData) return path.join(localAppData, "CodevalancheDesktop")
  const appData = normalizeAbsolutePath(env.APPDATA)
  if (appData) return path.join(appData, "CodevalancheDesktop")
  const home = normalizeAbsolutePath(env.HOME)
    || normalizeAbsolutePath(env.USERPROFILE)
    || (deps.homedir ?? os.homedir)()
  return resolveCodevalancheDesktopPlatformUserDataRoot({
    home,
    platform: deps.platform ?? process.platform,
    windowsHomeRoot: codevalancheDesktopWindowsDotRoot,
  })
}

function normalizeAbsolutePath(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed || !path.isAbsolute(trimmed)) return null
  return path.resolve(trimmed)
}
