/**
 * Standard npm forwarding shims resolve to their absolute executable or Node
 * script target. Direct argv preserves quotes, shell characters and UNC cwd.
 * Existing wrappers with unknown setup fail with a typed launcher error.
 * Real executables and non-Windows invocations preserve their native argv.
 */
import path from "node:path"
import { readFileSync, statSync } from "node:fs"
import { resolveCodevalancheAbsoluteExecutableOnPath, resolveCodevalancheWindowsSystemExecutable } from "../../../../../lib/desktop/codevalancheWindowsExecutablePaths.ts"
import { codevalancheDesktopPlatform } from "../../../../../lib/desktop/codevalancheDesktopPlatform.ts"
import { CODEVALANCHE_WINDOWS_COMMAND_INTERPRETER } from "../../../../../lib/desktop/platform/terminal.ts"

export { isCodevalancheWindowsBatchExecutable } from "../../../../../lib/desktop/platform/commands.ts"

/**
 * The argv actually handed to `child_process.spawn`.
 *
 * On win32, a `.cmd`/`.bat` target becomes `ComSpec /d /c <target> <args...>`;
 * everything else is returned unchanged, so a non-Windows platform and a real
 * executable both keep the exact invocation the caller built.
 */
export function buildCodevalancheWindowsCliLauncherInvocation(input: {
  readonly command: string
  readonly args: readonly string[]
  readonly platform?: NodeJS.Platform
  readonly comspec?: string | undefined
}): { command: string; args: string[] } {
  const platform = input.platform || process.platform
  if (codevalancheDesktopPlatform(platform).commands.usesWindowsBatchLauncher(input.command)) {
    const direct = resolveCodevalancheWindowsCliShimTarget(input.command)
    if (direct) return { command: direct.command, args: [...direct.args, ...input.args] }
    let existingWrapper: boolean
    try { existingWrapper = statSync(input.command).isFile() } catch { existingWrapper = false }
    if (existingWrapper) throw Object.assign(new Error("windows_cli_shim_unsupported: The installed CLI wrapper is not a supported npm forwarding shim."), { code: "windows_cli_shim_unsupported" })
    return {
      command: input.comspec && path.win32.isAbsolute(input.comspec)
        ? input.comspec : resolveCodevalancheWindowsSystemExecutable(CODEVALANCHE_WINDOWS_COMMAND_INTERPRETER),
      args: ["/d", "/c", input.command, ...input.args],
    }
  }
  return { command: input.command, args: [...input.args] }
}

/** Standard npm shims carry no CLI semantics beyond selecting Node and argv. */
function resolveCodevalancheWindowsCliShimTarget(shim: string): { command: string; args: string[] } | null {
  if (!path.win32.isAbsolute(shim)) return null
  let source: string
  try {
    if (statSync(shim).size > 64 * 1024) return null
    source = readFileSync(shim, "utf8").replace(/^\uFEFF/, "")
  } catch { return null }
  const directory = path.win32.dirname(shim)
  const npmTarget = /"%_prog%"\s+"%dp0%[\\/]([^"\r\n]+\.(?:c?js|mjs))"\s+%\*/i.exec(source)
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const nativeTarget = /"%dp0%[\\/]([^"\r\n]+\.exe)"\s+%\*/i.exec(source)
  const setupLines = [
    /^@?echo\s+off$/i, /^goto start$/i, /^:find_dp0$/i, /^set dp0=%~dp0$/i,
    /^exit \/b$/i, /^:start$/i, /^setlocal$/i, /^call :find_dp0$/i,
    /^endlocal & (?:goto #_undefined_# 2>nul \|\| title %comspec% & )?"%dp0%[\\/][^"\r\n]+\.exe"\s+%\*$/i,
    /^"%dp0%[\\/][^"\r\n]+\.exe"\s+%\*$/i,
  ]
  if (nativeTarget && /SET\s+dp0=%~dp0/i.test(source)
    && lines.every((line) => setupLines.some((pattern) => pattern.test(line)))) {
    const executable = path.win32.resolve(directory, nativeTarget[1])
    try { return statSync(executable).isFile() ? { command: executable, args: [] } : null } catch { return null }
  }
  const npmLines = [
    /^@?echo\s+off$/i, /^goto start$/i, /^:find_dp0$/i, /^set dp0=%~dp0$/i,
    /^exit \/b$/i, /^:start$/i, /^setlocal$/i, /^call :find_dp0$/i,
    /^if exist "%dp0%[\\/]node\.exe" \($/i, /^set "_prog=%dp0%[\\/]node\.exe"$/i,
    /^\) else \($/i, /^set "_prog=node"$/i, /^set pathext=%pathext:;\.js;=;%$/i, /^\)$/,
    /^endlocal & (?:goto #_undefined_# 2>nul \|\| title %comspec% & )?"%_prog%"\s+"%dp0%[\\/][^"\r\n]+\.(?:c?js|mjs)"\s+%\*$/i,
  ]
  if (npmTarget && lines.every((line) => npmLines.some((pattern) => pattern.test(line)))
    && /SET\s+dp0=%~dp0/i.test(source) && /SET\s+"_prog=node"/i.test(source)) {
    const adjacent = path.win32.join(directory, "node.exe")
    let node: string | null
    try { node = statSync(adjacent).isFile() ? adjacent : null } catch { node = null }
    node ??= resolveCodevalancheAbsoluteExecutableOnPath("node.exe")
    const script = path.win32.resolve(directory, npmTarget[1])
    if (!node) return null
    try { return statSync(script).isFile() ? { command: node, args: [script] } : null } catch { return null }
  }
  // A two-line forwarding wrapper has no environment/setup work to preserve.
  if (lines.length !== 2 || !/^@?echo\s+off$/i.test(lines[0])) return null
  const direct = /^"([^"\r\n]+\.exe)"\s+"([^"\r\n]+\.(?:c?js|mjs))"\s+%\*$/i.exec(lines[1])
  if (!direct || !path.win32.isAbsolute(direct[1]) || !path.win32.isAbsolute(direct[2])) return null
  try {
    return statSync(direct[1]).isFile() && statSync(direct[2]).isFile() ? { command: direct[1], args: [direct[2]] } : null
  } catch { return null }
}
