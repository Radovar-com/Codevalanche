/** The command of one `.claude/launch.json` configuration: read, typed into a shell, and why it stopped. */
import { stripCodevalancheAnsiEscapes } from "./codevalancheStudioAssistantCodeHighlight.ts"

const MAX_COMMAND_CHARS = 2_000
const MAX_FAILURE_CHARS = 200

export type LaunchCommand = {
  readonly executable: string
  readonly args: readonly string[]
  readonly env: readonly (readonly [string, string])[]
  /** Below the project root, as launch.json wrote it; null is the root. */
  readonly cwd: string | null
  /** What the card shows: the command as a person reads it. */
  readonly display: string
}

// Control and invisible formatting characters would type something other than what the card shows.
const HIDDEN_CHARACTER = /[\p{Cc}\p{Cf}\u2028\u2029]/u
const isVisibleText = (value: unknown): value is string => typeof value === "string" && !HIDDEN_CHARACTER.test(value)

function readArguments(value: unknown): string[] | null {
  if (value === undefined) return []
  return Array.isArray(value) && value.every(isVisibleText) ? value : null
}

/** The command of one launch.json configuration, or null when it names none that can be typed as written. */
export function readCodevalancheStudioLaunchCommand(configuration: Record<string, unknown>, port: number): LaunchCommand | null {
  const program = typeof configuration.program === "string" && configuration.program.trim() ? configuration.program : null
  const executable = typeof configuration.runtimeExecutable === "string" && configuration.runtimeExecutable.trim()
    ? configuration.runtimeExecutable.trim() : program ? "node" : null
  const runtimeArgs = readArguments(configuration.runtimeArgs)
  const programArgs = program ? readArguments(configuration.args) : []
  if (!executable || !isVisibleText(executable) || !runtimeArgs || !programArgs || (program && !isVisibleText(program))) return null
  const args = [...runtimeArgs, ...(program ? [program, ...programArgs] : [])]

  const declared = configuration.env ?? {}
  if (typeof declared !== "object" || Array.isArray(declared)) return null
  const env = new Map<string, string>([["PORT", String(port)]])
  for (const [name, value] of Object.entries(declared as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) || !["string", "number", "boolean"].includes(typeof value) || !isVisibleText(String(value))) return null
    env.set(name, String(value))
  }
  const cwd = configuration.cwd ?? null
  if (cwd !== null && !isVisibleText(cwd)) return null
  const display = [
    ...[...env].filter(([name, value]) => name !== "PORT" || value !== String(port)).map(([name, value]) => `${name}=${value}`),
    executable, ...args,
  ].join(" ")
  return display.length > MAX_COMMAND_CHARS ? null : { executable, args, env: [...env], cwd: cwd?.trim() || null, display }
}

/** Absolute, as the host asks; the host refuses one that leaves the project. */
export function resolveCodevalancheStudioLaunchFolder(cwd: string | null, workspaceRoot: string): string | undefined {
  if (!cwd) return undefined
  const folder = cwd.replaceAll("${workspaceFolder}", workspaceRoot)
  if (/^(?:[A-Za-z]:[\\/]|[\\/])/u.test(folder)) return folder
  const separator = workspaceRoot.includes("\\") ? "\\" : "/"
  return `${workspaceRoot.replace(/[\\/]+$/u, "")}${separator}${folder}`
}

// PowerShell ends a single-quoted string at the typographic quotes too.
const quotePowerShell = (value: string) => `'${value.replace(/['\u2018-\u201b]/gu, "$&$&")}'`
// Windows PowerShell passes a program's arguments on without escaping their quotes, and drops empty ones.
const quotePowerShellArgument = (value: string) => quotePowerShell(value === "" ? '""' : value.replace(/(\\*)"/gu, '$1$1\\"'))
const quotePosix = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

/** The line typed into the shell. It clears the screen first, so what follows is the server's own output. */
export function buildCodevalancheStudioLaunchLine(command: LaunchCommand, shell: string): string | null {
  if (shell === "powershell") {
    // The program itself, never its `.ps1` twin: Windows refuses scripts by default, and npm ships one.
    const program = `(Get-Command ${quotePowerShell(command.executable)} -CommandType Application -TotalCount 1 -ErrorAction Stop)`
    const env = command.env.map(([name, value]) => `$env:${name}=${quotePowerShell(value)}; `).join("")
    return `Clear-Host; $code=1; try { ${env}& ${[program, ...command.args.map(quotePowerShellArgument)].join(" ")}; $code=$LASTEXITCODE } catch { Write-Host $_ }; exit $code`
  }
  if (shell === "git-bash" || shell === "zsh" || shell === "bash") {
    const env = command.env.map(([name, value]) => quotePosix(`${name}=${value}`))
    return `printf '\\033[H\\033[2J'; ${["env", ...env, ...[command.executable, ...command.args].map(quotePosix)].join(" ")}; exit $?`
  }
  return null
}

/** The line that says why it stopped: the first error the server printed, else its last words. */
export function readCodevalancheStudioLaunchFailure(output: string, typed: string): string | null {
  const cleared = output.lastIndexOf("\u001b[2J")
  const lines = stripCodevalancheAnsiEscapes(cleared < 0 ? output : output.slice(cleared))
    .split(/\r\n|\n|\r/u)
    .map((line) => line.replace(/\p{Cc}/gu, "").trim())
    // Not output: the typed line's own echo, wrapped at the terminal's width, and a login shell's goodbye.
    .filter((line) => line.length > 1 && !typed.includes(line) && line !== "logout" && !/^npm (?:error|ERR!) (?:code|errno|syscall|path|A complete log)\b/iu.test(line))
  const line = lines.find((entry) => /\berror\b|error:|not recognized|not found|cannot find|no such file|missing|denied|EADDRINUSE/iu.test(entry)) ?? lines.at(-1)
  return line ? line.slice(0, MAX_FAILURE_CHARS) : null
}
