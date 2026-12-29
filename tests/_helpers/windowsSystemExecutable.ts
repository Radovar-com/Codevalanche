import { getEnvironment } from "../../lib/config/environment.ts"
import path from "node:path"
import { CODEVALANCHE_WINDOWS_COMMAND_INTERPRETER } from "../../lib/desktop/platform/terminal.ts"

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
