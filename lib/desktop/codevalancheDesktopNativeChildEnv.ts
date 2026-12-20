/**
 * Minimal environment for native helper executables.
 *
 * These helpers are launched by an absolute path and receive their operation
 * inputs over argv/stdin, so they do not need the parent process's PATH,
 * proxies, provider credentials, or Codevalanche control-plane secrets.
 */

import { codevalancheDesktopPlatform } from "./codevalancheDesktopPlatform.ts"

/**
 * Builds a replacement environment; callers must pass the result as `env`.
 *
 * On Windows variable names are case-insensitive. The key spelling and value
 * from the source are retained so a launcher started by cmd, PowerShell, or
 * Git Bash sees the exact OS values it supplied.
 */
export function buildCodevalancheDesktopNativeChildEnv(
  source: Readonly<Record<string, string | undefined>>,
  explicit: Readonly<Record<string, string | undefined>> = {},
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  return codevalancheDesktopPlatform(platform).environment.nativeChildEnvironment(source, explicit)
}
