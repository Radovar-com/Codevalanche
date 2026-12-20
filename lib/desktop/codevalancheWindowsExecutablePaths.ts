import { getEnvironment } from '../config/environment.ts'
import { statSync } from "node:fs"
import path from "node:path"
import { codevalancheDesktopPlatform } from "./codevalancheDesktopPlatform.ts"
import { CODEVALANCHE_WINDOWS_COMMAND_INTERPRETER } from "./platform/terminal.ts"

function environmentValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return Object.entries(env).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1]
}

export function resolveCodevalancheWindowsSystemExecutable(
  name: typeof CODEVALANCHE_WINDOWS_COMMAND_INTERPRETER | "powershell.exe" | "taskkill.exe",
  env: NodeJS.ProcessEnv = getEnvironment(),
): string {
  const root = environmentValue(env, "SystemRoot") || environmentValue(env, "WINDIR")
  if (!root || !path.win32.isAbsolute(root)) throw new Error("windows_system_root_required")
  return name !== "powershell.exe" ? path.win32.join(root, "System32", name)
    : path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", name)
}

/** Resolve installed tools on the caller's PATH, never in a workspace cwd. */
export function resolveCodevalancheAbsoluteExecutableOnPath(
  command: string,
  env: NodeJS.ProcessEnv = getEnvironment(),
  deps: Readonly<{ platform?: NodeJS.Platform; isFile?: (candidate: string) => boolean }> = {},
): string | null {
  const platform = deps.platform ?? process.platform
  const platformPolicy = codevalancheDesktopPlatform(platform)
  const pathApi = platformPolicy.paths
  const isFile = deps.isFile ?? ((candidate: string) => statSync(candidate).isFile())
  // On Windows a bare name such as npm also matches the extensionless POSIX shell script that
  // npm and similar tools ship next to their .cmd shim. CreateProcess cannot run that file, so
  // a command without an extension is only resolved through PATHEXT.
  const suffixes = platformPolicy.commands.searchSuffixes(command, environmentValue(env, "PATHEXT"))
    .filter((suffix) => suffix !== "" || platform !== "win32" || pathApi.extname(command) !== "" || pathApi.isAbsolute(command))
  const directories = pathApi.isAbsolute(command) ? [""]
    : (environmentValue(env, "PATH") || "").split(pathApi.delimiter).map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
  for (const directory of directories) {
    if (!pathApi.isAbsolute(command) && !pathApi.isAbsolute(directory)) continue
    for (const suffix of suffixes) {
      const candidate = directory ? pathApi.join(directory, command + suffix) : command + suffix
      try { if (isFile(candidate)) return candidate } catch { /* Try the next installed candidate. */ }
    }
  }
  return null
}
