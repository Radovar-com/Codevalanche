/**
 * `apply_patch` delivery for the official Codex CLI on Windows.
 *
 * WHAT BREAKS WITHOUT THIS
 *
 * Codex CLI 0.154.0 (re-verified on 0.155.1, 0.156.0 and 0.156.1, 2026-09-22/23/24: same two names, same
 * `%~dp0`-relative `.bat` body) writes its own PATH aliases at process startup, one
 * directory per CLI process, under a deterministic parent:
 *
 *   <CODEX_HOME>\tmp\arg0\codex-arg0<random>\apply_patch.bat
 *   <CODEX_HOME>\tmp\arg0\codex-arg0<random>\applypatch.bat
 *
 * and prepends that directory to the PATH of every command the shell tool
 * runs. Each `.bat` is
 *
 *   @echo off
 *   "<...>\codex.exe" --codex-run-as-apply-patch %*
 *
 * The model calls the tool as the shell command `["apply_patch", "<patch>"]`,
 * and on Windows that argv is rendered into a PowerShell command line. A patch
 * is multi-line by construction, and invoking a `.bat` crosses cmd.exe: cmd
 * breaks the command line at the first embedded newline before `%*` is ever
 * expanded, so `codex.exe` receives one 15-character argument,
 * `*** Begin Patch`, and answers
 *
 *   Invalid patch: The last line of the patch must be '*** End Patch'
 *
 * Nothing in the patch text is recoverable inside the batch file: the loss
 * happens in cmd's own command-line parsing, before the body runs.
 *
 * WHY A SHIM AND NOT A CONFIG FLAG
 *
 * Codex 0.154.0 has no configuration that exposes `apply_patch` as a native
 * tool instead of the shell alias. `include_apply_patch_tool`,
 * `apply_patch_tool_type`, `use_apply_patch_tool`, `experimental_apply_patch`,
 * `tools.apply_patch` and `tools.apply_patch_tool` are all rejected by
 * `--strict-config` as unknown configuration fields; `apply_patch_tool_type`
 * exists only as a per-model property of the built-in model catalog, and the
 * `apply_patch_freeform` feature flag is at stage `removed`, so
 * `-c features.apply_patch_freeform=true` changes nothing. A local (non
 * catalog) model therefore always gets the shell alias.
 *
 * WHY THE SHIM MUST BE COLOCATED
 *
 * Codex prepends its own alias directory to the child PATH, ahead of every
 * inherited entry, so a product shim directory added to the PATH we hand
 * `codex.exe` always loses. Within ONE directory the decision is PowerShell's
 * command resolution, which prefers `.ps1` over `.bat` (`.PS1` is not even in
 * PATHEXT; PowerShell adds it ahead of the PATHEXT list). A `.ps1` written
 * beside the generated `.bat` therefore wins, and a PowerShell script receives
 * the multi-line argument intact because no cmd.exe is involved.
 *
 * This module writes only into Codex's own per-process scratch directory
 * (`<CODEX_HOME>\tmp\arg0\...`, which Codex creates and removes itself). It
 * never reads or writes `config.toml` or anything else under CODEX_HOME.
 */

import { mkdirSync, readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { writeScratchFileSync } from "../../desktop/bridge/durable-file-io.mjs"

/** Both alias names Codex 0.154.0 generates for the same entry point. */
export const CODEVALANCHE_DESKTOP_CODEX_APPLY_PATCH_COMMAND_NAMES = [
  "apply_patch",
  "applypatch",
] as const

/** The per-process alias directories Codex creates under `<CODEX_HOME>/tmp/arg0`. */
export const CODEVALANCHE_DESKTOP_CODEX_APPLY_PATCH_ARG0_PREFIX = "codex-arg0"

/** The flag `codex.exe` answers to when it acts as the patch applier. */
export const CODEVALANCHE_DESKTOP_CODEX_APPLY_PATCH_FLAG = "--codex-run-as-apply-patch"

export type CodevalancheDesktopCodexApplyPatchShimDeps = {
  readonly listDirectory: (directory: string) => readonly string[]
  readonly isDirectory: (entryPath: string) => boolean
  readonly fileExists: (filePath: string) => boolean
  readonly readTextFile: (filePath: string) => string | null
  readonly writeShim: (filePath: string, contents: string) => void
  readonly ensureDirectory: (directory: string) => void
}

const defaultDeps: CodevalancheDesktopCodexApplyPatchShimDeps = {
  listDirectory: (directory) => {
    try {
      return readdirSync(/* turbopackIgnore: true */ directory)
    } catch {
      return []
    }
  },
  isDirectory: (entryPath) => {
    try {
      return statSync(/* turbopackIgnore: true */ entryPath).isDirectory()
    } catch {
      return false
    }
  },
  fileExists: (filePath) => {
    try {
      return statSync(/* turbopackIgnore: true */ filePath).isFile()
    } catch {
      return false
    }
  },
  readTextFile: (filePath) => {
    try {
      return readFileSync(/* turbopackIgnore: true */ filePath, "utf8")
    } catch {
      return null
    }
  },
  writeShim: (filePath, contents) => {
    writeScratchFileSync(/* turbopackIgnore: true */ filePath, contents, "utf8")
  },
  ensureDirectory: (directory) => {
    mkdirSync(/* turbopackIgnore: true */ directory, { recursive: true })
  },
}

/** `<CODEX_HOME>/tmp/arg0`: deterministic, and the only directory this module reads. */
export function resolveCodevalancheDesktopCodexApplyPatchArg0Root(codexHome: string): string {
  return path.join(codexHome, "tmp", "arg0")
}

/**
 * The CODEX_HOME the CHILD will use, computed from the environment the child
 * is given — Windows env keys are case-insensitive, so the lookup is too, and
 * the paths are read as Windows paths because this whole module is Windows-only.
 *
 * When the run names no CODEX_HOME the CLI falls back to `<home>/.codex`, and
 * so does this: the subscription route inherits the owner's home by decision,
 * and a fix that only covered the routes with an explicit CODEX_HOME would
 * leave the cloud turn broken. Only Codex's own per-process scratch directory
 * (`tmp/arg0/codex-arg0*`) is ever written; `config.toml` and everything else
 * under that home is never read and never touched.
 *
 * A CODEX_HOME that is present but unusable (blank, relative) resolves to
 * null instead of silently redirecting the shims somewhere else.
 */
export function readCodevalancheDesktopCodexApplyPatchCodexHome(
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  let sawCodexHome = false
  let userProfile: string | null = null
  for (const [key, value] of Object.entries(env)) {
    const normalized = key.toUpperCase()
    const trimmed = value?.trim()
    if (normalized === "CODEX_HOME") {
      sawCodexHome = true
      if (trimmed && path.win32.isAbsolute(trimmed)) return path.win32.resolve(trimmed)
    }
    if (normalized === "USERPROFILE" && trimmed && path.win32.isAbsolute(trimmed)) {
      userProfile = path.win32.resolve(trimmed)
    }
  }
  if (sawCodexHome || !userProfile) return null
  return path.win32.join(userProfile, ".codex")
}

/**
 * The shim PowerShell resolves instead of the generated `.bat`.
 *
 * One string parameter, forwarded as one native argument. PowerShell keeps
 * embedded newlines inside a single argument when it builds the child command
 * line, which is the whole difference from the cmd.exe route.
 */
export function buildCodevalancheDesktopCodexApplyPatchPowerShellShim(executablePath: string): string {
  const codex = quotePowerShellLiteral(executablePath)
  return [
    "# Written by Codevalanche beside the Codex-generated apply_patch.bat.",
    "# PowerShell resolves this .ps1 first, so the multi-line patch argument",
    "# reaches codex.exe intact instead of being truncated by cmd.exe's %*.",
    "[CmdletBinding()]",
    "param([Parameter(ValueFromRemainingArguments = $true)] [string[]] $PatchArguments)",
    "$ErrorActionPreference = 'Stop'",
    `$codex = ${codex}`,
    "if ($null -eq $PatchArguments -or $PatchArguments.Count -eq 0) {",
    "  if (-not [Console]::IsInputRedirected) {",
    "    [Console]::Error.WriteLine('apply_patch: no patch text was supplied')",
    "    exit 1",
    "  }",
    "  $patch = [Console]::In.ReadToEnd()",
    "} elseif ($PatchArguments.Count -eq 1) {",
    "  $patch = $PatchArguments[0]",
    "} else {",
    "  $patch = [string]::Join(\"`n\", $PatchArguments)",
    "}",
    `& $codex '${CODEVALANCHE_DESKTOP_CODEX_APPLY_PATCH_FLAG}' $patch`,
    "if ($null -eq $LASTEXITCODE) { exit 0 }",
    "exit $LASTEXITCODE",
    "",
  ].join("\r\n")
}

/**
 * A `.cmd` companion that never touches `%*`.
 *
 * It cannot repair the argv route — cmd.exe has already dropped everything
 * after the first newline by the time any batch body runs — so it reads the
 * patch from stdin and refuses loudly when nothing is piped, rather than
 * forwarding a truncated argument. Under PATHEXT `.BAT` precedes `.CMD`, so
 * while Codex keeps generating `apply_patch.bat` this file is only reached by
 * a caller that names it explicitly.
 */
export function buildCodevalancheDesktopCodexApplyPatchCmdShim(executablePath: string): string {
  const inner = [
    "if (-not [Console]::IsInputRedirected) {",
    "[Console]::Error.WriteLine('apply_patch: pipe the patch text on stdin');",
    "exit 1 };",
    "$patch = [Console]::In.ReadToEnd();",
    `& ${quotePowerShellLiteral(executablePath)} '${CODEVALANCHE_DESKTOP_CODEX_APPLY_PATCH_FLAG}' $patch;`,
    "if ($null -eq $LASTEXITCODE) { exit 0 };",
    "exit $LASTEXITCODE",
  ].join(" ")
  return [
    "@echo off",
    "rem Written by Codevalanche. The patch text is read from stdin:",
    "rem cmd.exe truncates a multi-line argument before a batch body can run,",
    "rem so the batch argument list is never forwarded from here.",
    "setlocal",
    `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${escapeCmdDoubleQuoted(inner)}"`,
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n")
}

export type CodevalancheDesktopCodexApplyPatchShimInstallation = {
  /** Alias directories that now carry the product shims. */
  readonly directories: readonly string[]
  /** Absolute paths of every shim file written by this sweep. */
  readonly files: readonly string[]
}

/**
 * One sweep: write the shims into every Codex alias directory that already
 * holds a generated `apply_patch.bat`.
 *
 * Nothing is written when the platform is not Windows, when no CODEX_HOME was
 * named, or before Codex has created its alias directory — the sweep is
 * repeated by the installer below until the directory appears.
 */
export function installCodevalancheDesktopCodexApplyPatchShims(input: {
  readonly codexHome: string | null
  readonly executablePath: string
  readonly platform: NodeJS.Platform
  readonly deps?: Partial<CodevalancheDesktopCodexApplyPatchShimDeps>
}): CodevalancheDesktopCodexApplyPatchShimInstallation {
  const empty: CodevalancheDesktopCodexApplyPatchShimInstallation = { directories: [], files: [] }
  if (input.platform !== "win32") return empty
  if (!input.codexHome || !input.executablePath) return empty
  const deps = { ...defaultDeps, ...input.deps }
  const arg0Root = resolveCodevalancheDesktopCodexApplyPatchArg0Root(input.codexHome)
  const directories: string[] = []
  const files: string[] = []
  const powerShell = buildCodevalancheDesktopCodexApplyPatchPowerShellShim(input.executablePath)
  const cmd = buildCodevalancheDesktopCodexApplyPatchCmdShim(input.executablePath)
  for (const entry of deps.listDirectory(arg0Root)) {
    if (!entry.startsWith(CODEVALANCHE_DESKTOP_CODEX_APPLY_PATCH_ARG0_PREFIX)) continue
    const directory = path.join(arg0Root, entry)
    if (!deps.isDirectory(directory)) continue
    // The generated `.bat` is the proof this directory is on the child PATH.
    // Writing before Codex has populated it would race its own creation, and
    // writing into a directory that belongs to a DIFFERENT Codex build would
    // reach into another application's live process: one CODEX_HOME can be
    // shared, so the alias has to name the executable this run spawned.
    if (!aliasBelongsToExecutable(directory, input.executablePath, deps)) continue
    let wrote = false
    for (const name of CODEVALANCHE_DESKTOP_CODEX_APPLY_PATCH_COMMAND_NAMES) {
      const powerShellPath = path.join(directory, `${name}.ps1`)
      const cmdPath = path.join(directory, `${name}.cmd`)
      if (deps.fileExists(powerShellPath) && deps.fileExists(cmdPath)) continue
      deps.ensureDirectory(directory)
      deps.writeShim(powerShellPath, powerShell)
      deps.writeShim(cmdPath, cmd)
      files.push(powerShellPath, cmdPath)
      wrote = true
    }
    if (wrote) directories.push(directory)
  }
  return { directories, files }
}

export type CodevalancheDesktopCodexApplyPatchShimInstaller = {
  /**
   * Sweeps once, unless the shims are already in place or the budget is spent.
   * Synchronous, idempotent, and safe to call on a hot path: once installed it
   * touches nothing at all.
   */
  ensure: () => CodevalancheDesktopCodexApplyPatchShimInstallation
  /** Spends the remaining budget. Safe to call more than once. */
  stop: () => void
  /** True once a sweep has written the shims for this session. */
  readonly installed: () => boolean
  /** The `<CODEX_HOME>/tmp/arg0` this installer watches, or null when disarmed. */
  readonly arg0Root: string | null
}

/**
 * NO TIMER, BY DESIGN.
 *
 * Codex creates its alias directory while the CLI starts, in the child
 * process and under a random directory name, so the product cannot pre-create
 * it and must not guess when it appears. Polling on an interval would put a
 * repeating timer on every Codex session — including the metadata sessions,
 * whose contract is that a session without a whole-session deadline arms NO
 * timer at all (`tests/codevalanche-desktop-codex-metadata-deadline.test.mts`).
 *
 * Instead the caller sweeps on evidence: the first byte the CLI writes proves
 * it has finished the startup in which it created the aliases, and that always
 * happens before the `initialize` response, which in turn always precedes any
 * turn that could call the tool. The budget bounds the cost for a CLI that
 * never creates an alias directory at all (Codex refuses to when CODEX_HOME
 * sits under the process temp directory, and says so on stderr).
 */
export function createCodevalancheDesktopCodexCliApplyPatchShimInstaller(input: {
  readonly codexHome: string | null
  readonly executablePath: string
  readonly platform: NodeJS.Platform
  readonly attempts?: number
  readonly deps?: Partial<CodevalancheDesktopCodexApplyPatchShimDeps>
  readonly onInstalled?: (installation: CodevalancheDesktopCodexApplyPatchShimInstallation) => void
}): CodevalancheDesktopCodexApplyPatchShimInstaller {
  const nothing: CodevalancheDesktopCodexApplyPatchShimInstallation = { directories: [], files: [] }
  if (input.platform !== "win32" || !input.codexHome || !input.executablePath) {
    return { ensure: () => nothing, stop: () => {}, installed: () => false, arg0Root: null }
  }
  let remaining = Number.isSafeInteger(input.attempts) && (input.attempts ?? 0) > 0
    ? (input.attempts as number)
    : 64
  let installed = false

  return {
    ensure: () => {
      if (installed || remaining <= 0) return nothing
      remaining -= 1
      let installation = nothing
      try {
        installation = installCodevalancheDesktopCodexApplyPatchShims({
          codexHome: input.codexHome,
          executablePath: input.executablePath,
          platform: input.platform,
          deps: input.deps,
        })
      } catch {
        // A shim the product could not write is not a reason to fail a run:
        // what the model then sees is Codex's own patch error, unchanged.
        return nothing
      }
      if (installation.directories.length > 0) {
        installed = true
        try { input.onInstalled?.(installation) } catch { /* observation only */ }
      }
      return installation
    },
    stop: () => { remaining = 0 },
    installed: () => installed,
    arg0Root: resolveCodevalancheDesktopCodexApplyPatchArg0Root(input.codexHome),
  }
}

/**
 * True when `<directory>/apply_patch.bat` is the alias Codex generated for THIS
 * executable.
 *
 * Codex 0.154.0 writes the target as a `%~dp0`-relative path, so the comparison
 * resolves it against the alias directory. Anything this module cannot parse
 * and match is left alone: a shim is worth writing only where the product knows
 * whose process it belongs to.
 */
function aliasBelongsToExecutable(
  directory: string,
  executablePath: string,
  deps: CodevalancheDesktopCodexApplyPatchShimDeps,
): boolean {
  const generated = deps.readTextFile(path.join(directory, "apply_patch.bat"))
  if (!generated) return false
  const quoted = /^\s*"([^"]+)"\s+--codex-run-as-apply-patch\b/mu.exec(generated)?.[1]
  if (!quoted) return false
  const resolved = quoted.startsWith("%~dp0")
    ? path.resolve(directory, quoted.slice("%~dp0".length))
    : path.resolve(quoted)
  return normalizeExecutablePath(resolved) === normalizeExecutablePath(path.resolve(executablePath))
}

/** Windows paths compare case-insensitively and ignore separator spelling. */
function normalizeExecutablePath(value: string): string {
  return value.replace(/[\\/]+/gu, "\\").toLowerCase()
}

/** `'` doubled inside a PowerShell single-quoted literal; nothing else expands. */
function quotePowerShellLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** `"` and `%` are the only characters cmd re-reads inside a quoted argument. */
function escapeCmdDoubleQuoted(value: string): string {
  return value.replace(/%/g, "%%").replace(/"/g, '""')
}
