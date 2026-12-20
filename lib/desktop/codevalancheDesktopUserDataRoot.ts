import path from "node:path"
// Path policy only: the full platform facade would load every policy at readiness.
import { CODEVALANCHE_DESKTOP_POSIX_USER_DATA_ROOT_NAME, codevalancheDesktopPathPolicy } from "./platform/paths.ts"

export { CODEVALANCHE_DESKTOP_MACOS_USER_DATA_ROOT_NAME, CODEVALANCHE_DESKTOP_POSIX_USER_DATA_ROOT_NAME } from "./platform/paths.ts"

/**
 * The one place Codevalanche decides where user state lives when nothing in the
 * environment named a root.
 *
 * Every persistence surface already honours an explicit locator first
 * (`CODEVALANCHE_DESKTOP_USER_DATA_DIR`, or its own path override) and then the
 * Windows `APPDATA` / `LOCALAPPDATA` variables. That precedence is unchanged and
 * stays at each call site, because the surfaces do not agree on it and forcing
 * them to would move data. What they must agree on is the LAST resort: before
 * this module each one wrote its own literal, and every literal was a Windows
 * shape, so a macOS run built `~/AppData/Roaming/Codevalanche Desktop` — a directory
 * that means nothing on this platform — or dropped state into a dot-directory
 * while its neighbour used a different one.
 *
 * Windows keeps exactly the path it shipped: the win32 arm delegates to the
 * caller's own historical expression, so this module cannot relocate an
 * installed user's data.
 */

/**
 * macOS keeps user state where the platform says it belongs. This name matches
 * `productName` in electron-builder.yml, so the packaged app's own
 * `app.getPath('userData')` and this default are the SAME directory — a process
 * that reaches the default finds the real store instead of a private junk tree.
 * That is deliberate: a default which deliberately disagrees with the product is
 * how state gets orphaned. It also means a test or dev process that forgets its
 * isolation locator now writes somewhere that matters, which is exactly what
 * `tests/codevalanche-desktop-test-isolation-sandbox-pin.test.mts` exists to catch.
 */

/**
 * Every other non-Windows host uses the dot-directory.
 *
 * For settings, Codex threads, Claude threads and Studio approvals that is the
 * directory they already shipped. For the engine, voice and usage roots it is a
 * CHANGE: those four shipped a Windows literal on every platform, so on Linux
 * they used to land in `~/AppData/...`. The resolver returns the platform root.
 * A developer with a legacy Linux tree can migrate it explicitly.
 */

/**
 * A platform, and a home directory the caller resolved with its own precedence.
 * Both are injectable so the platform matrix can be asserted from any host
 * without touching a real home directory.
 */
export type CodevalancheDesktopUserDataRootDeps = {
  readonly platform?: NodeJS.Platform
  readonly homedir?: () => string
}

/**
 * The three Windows last-resort roots this codebase actually shipped. They are
 * functions rather than constants so a call site names the one it already used,
 * which is what makes "Windows is unchanged" reviewable line by line.
 *
 * Two directory-name conventions coexist on a real Windows install — engine and
 * voice state under `Codevalanche Desktop`, the state files under `CodevalancheDesktop`.
 * Unifying them here would silently orphan whichever half lost, so both stay.
 */
export function codevalancheDesktopWindowsRoamingAppRoot(home: string): string {
  return path.join(home, "AppData", "Roaming", "Codevalanche Desktop")
}

export function codevalancheDesktopWindowsLocalAppRoot(home: string): string {
  return path.join(home, "AppData", "Local", "CodevalancheDesktop")
}

export function codevalancheDesktopWindowsDotRoot(home: string): string {
  return path.join(home, CODEVALANCHE_DESKTOP_POSIX_USER_DATA_ROOT_NAME)
}

/**
 * The platform default, reached only when no environment variable named a root.
 */
export function resolveCodevalancheDesktopPlatformUserDataRoot(input: {
  readonly home: string
  readonly platform: NodeJS.Platform
  readonly windowsHomeRoot: (home: string) => string
}): string {
  return codevalancheDesktopPathPolicy(input.platform).userDataRoot(input)
}
