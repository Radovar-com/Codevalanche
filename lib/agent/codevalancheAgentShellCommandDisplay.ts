/**
 * The command a person reads on a working row: the command the agent meant,
 * never the shell that carried it.
 *
 * MEASURED ON 0.2.7811 (QA night, 25 Sep 2026, Codex harness, 6 Astra, a
 * fresh Vite project): the conversation's status line read
 * `Running "C:\\WINDOWS\\System32\\WindowsPowerShell...` and then
 * `Done: "C:\\WINDOWS\\System32\\WindowsPowerShell\\...`. Codex reports a
 * command execution as the whole argv it spawned, joined and quoted POSIX-style:
 * `"C:\\WINDOWS\\...\\powershell.exe" -Command "npm install"`. The label showed
 * that string verbatim, so the reader saw the shell's path with every backslash
 * doubled, and the real command was cut off at the label's length. Claude Code
 * shows `Bash(npm install)`, Codex itself shows "Ran npm install".
 *
 * WHAT THIS DOES. Codex already parses its own command into `commandActions`
 * (one entry per command, each with the command as the model wrote it); when
 * those are present they are the answer. Otherwise the wrapper is removed here:
 * `powershell`/`pwsh` with their flags up to `-Command`/`-File`, `cmd /c`, and
 * `bash`/`sh`/`zsh` `-c`/`-lc`, the quoting undone (so `\\` reads `\`), and the
 * result collapsed to one line. Anything that is not a recognised wrapper is
 * returned as it was written: this never invents a command, it only removes
 * the carrier. An encoded PowerShell command stays as it is, because the text
 * it hides cannot be shown honestly without decoding a script.
 *
 * WHERE IT RUNS. At the display choke points every harness goes through (the
 * live native-command label and the plan activity line, both in app/studio),
 * and in the Codex producer, which alone has `commandActions`. Pure, no I/O,
 * so the server and the browser share it.
 */

const MAX_UNWRAP_DEPTH = 3

const POWERSHELL_NAMES = new Set(["powershell", "pwsh"])
const CMD_NAMES = new Set(["cmd"])
const POSIX_SHELL_NAMES = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"])

/** PowerShell switches that take the next token as their value. */
const POWERSHELL_VALUE_FLAGS = [
  "executionpolicy",
  "ep",
  "windowstyle",
  "inputformat",
  "outputformat",
  "version",
  "configurationname",
  "psconsolefile",
  "workingdirectory",
  "wd",
  "settingsfile",
  "custompipename",
]

/**
 * The command a person should read for one shell execution.
 *
 * `command` is a harness's own record of what ran (a string, or an argv
 * array). `actions` is Codex's `commandActions`, when the item carries it.
 * Returns "" only when there is nothing to show.
 */
export function describeCodevalancheShellCommand(
  command: unknown,
  options: { actions?: unknown; redactText?: (text: string) => string } = {},
): string {
  const redactText = options.redactText ?? ((text: string) => text)
  const fromActions = readCommandActions(options.actions, redactText)
  if (fromActions) return collapse(fromActions)
  if (Array.isArray(command)) {
    const argv = command.filter((part): part is string => typeof part === "string").map(redactText)
    if (argv.length === 0) return ""
    const unwrapped = unwrapArgv(argv, 0)
    return collapse(unwrapped ?? argv.join(" "))
  }
  if (typeof command !== "string") return ""
  const visibleCommand = redactText(readCodevalancheApprovalPreviewText(command))
  return collapse(unwrapCommandText(visibleCommand, 0) ?? visibleCommand)
}

const PREVIEW_COMMAND_KEYS = ["command", "commandline", "cmd"]
const PREVIEW_FILE_KEYS = ["path", "filepath", "targetfile", "absolutepath", "file", "url"]

/**
 * An approval preview that an agent sent as its raw tool input
 * (`{"CommandLine":"..."}`, `{"Path":"calc.js","Replacement":...}`) reads as
 * its command, else the file it edits; anything else stays as it came. Rows
 * saved before the native fix (1.1.72.19) showed that JSON whole.
 */
export function readCodevalancheApprovalPreviewText(text: string): string {
  const trimmed = text.trim()
  if (!trimmed.startsWith("{")) return text
  let input: unknown
  try { input = JSON.parse(trimmed) } catch { return text }
  if (!input || typeof input !== "object" || Array.isArray(input)) return text
  const entries = Object.entries(input as Record<string, unknown>)
  const find = (wanted: string) => entries.find(([key]) => key.toLowerCase().replaceAll("_", "") === wanted)?.[1]
  for (const wanted of PREVIEW_COMMAND_KEYS) {
    const value = find(wanted)
    if (typeof value === "string" && value.trim()) return value
    if (Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string")) return value.join(" ")
  }
  for (const wanted of PREVIEW_FILE_KEYS) {
    const value = find(wanted)
    if (typeof value === "string" && value.trim()) return value
  }
  return text
}

function readCommandActions(actions: unknown, redactText: (text: string) => string): string | null {
  if (!Array.isArray(actions) || actions.length === 0) return null
  const commands: string[] = []
  for (const action of actions) {
    if (!action || typeof action !== "object" || Array.isArray(action)) return null
    const text = (action as { command?: unknown }).command
    if (typeof text !== "string" || !text.trim()) return null
    const trimmed = redactText(text).trim()
    if (!commands.includes(trimmed)) commands.push(trimmed)
  }
  return commands.join(" && ")
}

function unwrapCommandText(text: string, depth: number): string | null {
  if (depth >= MAX_UNWRAP_DEPTH) return null
  const tokens = tokenizeShellWords(text)
  if (!tokens || tokens.length === 0) return null
  return unwrapArgv(tokens, depth)
}

function unwrapArgv(argv: readonly string[], depth: number): string | null {
  const inner = unwrapOnce(argv)
  if (inner === null || !inner.trim()) return null
  // A wrapper inside a wrapper (`bash -lc "powershell -Command ..."`) is
  // unwrapped again; the innermost command is the one the person asked for.
  return unwrapCommandText(inner, depth + 1) ?? inner
}

function unwrapOnce(argv: readonly string[]): string | null {
  const shell = shellName(argv[0] ?? "")
  if (POWERSHELL_NAMES.has(shell)) return unwrapPowerShell(argv)
  if (CMD_NAMES.has(shell)) return unwrapCmd(argv)
  if (POSIX_SHELL_NAMES.has(shell)) return unwrapPosixShell(argv)
  return null
}

function shellName(executable: string): string {
  const base = executable.trim().split(/[\\/]/).pop() ?? ""
  return base.toLowerCase().replace(/\.exe$/, "")
}

function unwrapPowerShell(argv: readonly string[]): string | null {
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index]
    if (!/^[-/]/.test(token)) return joinRest(argv, index)
    const name = token.replace(/^[-/]+/, "").toLowerCase()
    if (!name) continue
    if (isPrefixOf(name, "encodedcommand", 2) || name === "e" || name === "ec") return null
    if (isPrefixOf(name, "command", 1)) return joinRest(argv, index + 1)
    if (isPrefixOf(name, "file", 1)) return joinRest(argv, index + 1)
    if (POWERSHELL_VALUE_FLAGS.some((flag) => name === flag || isPrefixOf(name, flag, 3))) index += 1
  }
  return null
}

function unwrapCmd(argv: readonly string[]): string | null {
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index].toLowerCase()
    if (token === "/c" || token === "/k") return joinRest(argv, index + 1)
    if (!token.startsWith("/")) return null
  }
  return null
}

function unwrapPosixShell(argv: readonly string[]): string | null {
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === "--") return null
    if (token.startsWith("--")) continue
    if (/^[-+]o$/.test(token)) {
      index += 1
      continue
    }
    if (/^-[a-zA-Z]+$/.test(token)) {
      if (token.includes("c")) return argv[index + 1] ?? null
      continue
    }
    // A script path, not a wrapper around a command line.
    return null
  }
  return null
}

function joinRest(argv: readonly string[], from: number): string | null {
  const rest = argv.slice(from)
  return rest.length > 0 ? rest.join(" ") : null
}

function isPrefixOf(value: string, word: string, minimumLength: number): boolean {
  return value.length >= minimumLength && word.startsWith(value)
}

/**
 * Splits a command line the way the harness quoted it. Single quotes are
 * literal; inside double quotes a backslash escapes only `\`, `"`, `$` and a
 * backtick (POSIX), so a Windows path in double quotes keeps its single
 * backslashes; outside quotes a backslash is literal unless it escapes a
 * quote, so `C:\WINDOWS\...` survives unquoted. Null when a quote is left
 * open: a line that cannot be split is shown as written.
 */
export function tokenizeShellWords(text: string): string[] | null {
  const tokens: string[] = []
  let current = ""
  let inToken = false
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === " " || char === "\t" || char === "\n" || char === "\r") {
      if (inToken) tokens.push(current)
      current = ""
      inToken = false
      index += 1
      continue
    }
    inToken = true
    if (char === "'") {
      const close = text.indexOf("'", index + 1)
      if (close < 0) return null
      current += text.slice(index + 1, close)
      index = close + 1
      continue
    }
    if (char === "\"") {
      index += 1
      let closed = false
      while (index < text.length) {
        const inner = text[index]
        if (inner === "\\" && index + 1 < text.length && "\\\"$`".includes(text[index + 1])) {
          current += text[index + 1]
          index += 2
          continue
        }
        if (inner === "\"") {
          closed = true
          index += 1
          break
        }
        current += inner
        index += 1
      }
      if (!closed) return null
      continue
    }
    if (char === "\\" && index + 1 < text.length && "\"'".includes(text[index + 1])) {
      current += text[index + 1]
      index += 2
      continue
    }
    current += char
    index += 1
  }
  if (inToken) tokens.push(current)
  return tokens
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}
