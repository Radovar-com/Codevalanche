import { CODEVALANCHE_DESKTOP_USER_DATA_DIR_ENV } from "../codevalancheDesktopSidecarLaunchEnvironment.ts"

const DISCOVERY_ENV_KEYS = [
  "PATH", "Path", "path", "PATHEXT", "PathExt", "APPDATA", "LOCALAPPDATA", "SHELL",
  CODEVALANCHE_DESKTOP_USER_DATA_DIR_ENV,
  "SystemRoot", "WINDIR", "ComSpec", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE",
] as const

const CONFIGURED_PATH_ENV_KEYS = new Set<string>([
  "CODEVALANCHE_CLAUDE_CLI_PATH", "CODEVALANCHE_GEMINI_CLI_PATH", "CODEVALANCHE_KIMI_CLI_PATH",
])

/** OS facts only. Native Rust remains the sole discovery/probe authority. */
export const codevalancheDesktopCliDiscoveryPolicy = {
  projectEnvironment(env: NodeJS.ProcessEnv, configuredPathEnvVars: readonly string[]): Record<string, string> {
    for (const key of configuredPathEnvVars) {
      if (!CONFIGURED_PATH_ENV_KEYS.has(key)) throw new Error("codevalanche_rust_cli_discovery_unknown_path_setting")
    }
    const projected: Record<string, string> = {}
    for (const key of new Set<string>([...DISCOVERY_ENV_KEYS, ...configuredPathEnvVars])) {
      const value = env[key]
      if (typeof value === "string" && value.length > 0) projected[key] = value
    }
    return projected
  },
}
