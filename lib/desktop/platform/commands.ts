import type path from "node:path"

function isCodevalancheWindowsBatchExecutable(command: string): boolean {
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
