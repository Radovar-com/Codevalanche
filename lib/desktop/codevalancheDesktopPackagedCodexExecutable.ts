import { existsSync } from "node:fs"
import path from "node:path"
import process from "node:process"

/**
 * `<resources>/runtime/codex-cli/bin/codex.exe`, or null outside a packaged app.
 *
 * The SAME `resources/runtime/<name>/` layout every other shipped host binary
 * uses, so there is one anchor and one answer. `resourcesPath` is passed in by
 * the caller where it has one and otherwise read from the environment the shell
 * projects into the sidecar — never re-derived from `process.execPath`, which
 * points at Node inside the packaged app and not at the shell.
 */
export function resolveCodevalancheDesktopPackagedCodexExecutable(
  resourcesPath?: string,
): string | null {
  const root = (resourcesPath ?? process.env.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH ?? "").trim()
  if (!root || !path.isAbsolute(root)) return null
  const candidate = path.join(/* turbopackIgnore: true */ root, "runtime", "codex-cli", "bin", "codex.exe")
  return existsSync(/* turbopackIgnore: true */ candidate) ? candidate : null
}

