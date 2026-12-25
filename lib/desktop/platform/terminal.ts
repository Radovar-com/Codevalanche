/** Shell vocabulary shared by the renderer, host contract and OS detector. */
export const CODEVALANCHE_WINDOWS_COMMAND_INTERPRETER = "cmd.exe"
const CODEVALANCHE_DESKTOP_WINDOWS_SHELLS = ["powershell", "cmd", "git-bash"] as const
const CODEVALANCHE_DESKTOP_MACOS_SHELLS = ["zsh", "bash"] as const
const CODEVALANCHE_DESKTOP_LINUX_SHELLS = ["bash", "zsh"] as const
export const CODEVALANCHE_DESKTOP_SHELLS = [...CODEVALANCHE_DESKTOP_WINDOWS_SHELLS, ...CODEVALANCHE_DESKTOP_MACOS_SHELLS] as const
export type CodevalancheDesktopShellKind = typeof CODEVALANCHE_DESKTOP_SHELLS[number]

export const CODEVALANCHE_DESKTOP_SHELL_LABELS: Readonly<Record<CodevalancheDesktopShellKind, string>> = {
  powershell: "PowerShell", cmd: "Command Prompt", "git-bash": "Git Bash", zsh: "Zsh", bash: "Bash",
}

export function codevalancheDesktopTerminalPlatform(platform: string) {
  return {
    detectionBackend: platform === "win32" ? "windows_shells" as const
      : platform === "darwin" || platform === "linux" ? "posix_login_shells" as const : "unsupported" as const,
    shellOrder: (platform === "win32" ? CODEVALANCHE_DESKTOP_WINDOWS_SHELLS
      : platform === "darwin" ? CODEVALANCHE_DESKTOP_MACOS_SHELLS
        : platform === "linux" ? CODEVALANCHE_DESKTOP_LINUX_SHELLS : []) as readonly CodevalancheDesktopShellKind[],
    executableModeAllowed: (mode: number): boolean => platform === "win32" || (mode & 0o111) !== 0,
  }
}
