import type path from "node:path"
import { CODEVALANCHE_WINDOWS_COMMAND_INTERPRETER } from "./terminal.ts"

const WINDOWS_CMD_META_CHARACTERS = /(\(|\)|\[|\]|%|!|\^|"|`|<|>|&|\||;|,| |\*|\?)/g

function escapeWindowsCmdArgument(value: string, forwardingShim: boolean): string {
  const escapedQuotes = value
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\*)$/g, "$1$1")
  let escaped = `"${escapedQuotes}"`.replace(WINDOWS_CMD_META_CHARACTERS, "^$1")
  if (forwardingShim) escaped = escaped.replace(WINDOWS_CMD_META_CHARACTERS, "^$1")
  return escaped
}

export function buildCodevalancheWindowsBatchInvocation(input: {
  normalizedExecutable: string
  args: readonly string[]
  mode: "direct-batch" | "forwarding-shim"
  resolveSystemExecutable: (name: typeof CODEVALANCHE_WINDOWS_COMMAND_INTERPRETER) => string
}) {
  const forwardingShim = input.mode === "forwarding-shim"
  if (!forwardingShim && input.args.some((value) => value.includes('"'))) {
    throw new Error("Direct Windows batch commands do not support literal quote arguments.")
  }
  const commandLine = [
    input.normalizedExecutable.replace(WINDOWS_CMD_META_CHARACTERS, "^$1"),
    ...input.args.map((value) => escapeWindowsCmdArgument(value, forwardingShim)),
  ].join(" ")
  return {
    command: input.resolveSystemExecutable(CODEVALANCHE_WINDOWS_COMMAND_INTERPRETER),
    args: ["/d", "/s", "/v:off", "/c", `"${commandLine}"`],
    // This is already a shell command line, so Node must skip CRT argument quoting.
    windowsVerbatimArguments: true as const,
  }
}

export function isCodevalancheWindowsBatchExecutable(command: string): boolean {
  return /\.(?:cmd|bat)$/i.test(command.trim())
}

export function codevalancheDesktopCommandPolicy(platform: NodeJS.Platform, paths: typeof path.posix) {
  return {
    launchKind: (command: string): "direct" | "powershell_script" | "windows_batch" => {
      if (platform !== "win32") return "direct"
      if (/\.ps1$/iu.test(command)) return "powershell_script"
      return /\.(?:cmd|bat)$/iu.test(command) ? "windows_batch" : "direct"
    },
    usesWindowsBatchLauncher: (command: string): boolean => platform === "win32" && isCodevalancheWindowsBatchExecutable(command),
    searchSuffixes: (command: string, pathExt?: string): string[] => paths.extname(command) || platform !== "win32"
      ? [""]
      : ["", ...(pathExt || ".COM;.EXE;.BAT;.CMD").split(";")],
  }
}
