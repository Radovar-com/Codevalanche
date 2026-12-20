import { CODEVALANCHE_DESKTOP_USER_DATA_DIR_ENV } from "../codevalancheDesktopSidecarLaunchEnvironment.ts"

const WINDOWS_PREREQUISITES = new Set(["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP"])
const POSIX_PREREQUISITES = new Set(["HOME", "TMPDIR", "LANG", "LC_ALL"])
const EXPLICIT_NATIVE_CHILD_ENVIRONMENT_NAMES = new Set([
  CODEVALANCHE_DESKTOP_USER_DATA_DIR_ENV, "CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE",
])

/** Existing minimal helper environment; this is never the model/harness environment. */
export function codevalancheDesktopNativeEnvironmentPolicy(platform: NodeJS.Platform) {
  return {
    nativeChildEnvironment(
      source: Readonly<Record<string, string | undefined>>,
      explicit: Readonly<Record<string, string | undefined>> = {},
    ): Record<string, string> {
      const allowed = platform === "win32" ? WINDOWS_PREREQUISITES : POSIX_PREREQUISITES
      const result: Record<string, string> = {}
      const seen = new Set<string>()
      for (const [name, value] of Object.entries(source)) {
        if (typeof value !== "string") continue
        const normalized = name.toUpperCase()
        if (!allowed.has(normalized) || seen.has(normalized)) continue
        result[name] = value
        seen.add(normalized)
      }
      for (const [name, value] of Object.entries(explicit)) {
        if (typeof value !== "string" || !EXPLICIT_NATIVE_CHILD_ENVIRONMENT_NAMES.has(name)) continue
        result[name] = value
      }
      return result
    },
  }
}
