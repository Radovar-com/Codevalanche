import type { ChildProcess } from "node:child_process"
import { spawnCodevalancheBackgroundProcess } from "../../lib/desktop/platform/codevalancheBackgroundProcess.ts"
import { lstat, realpath } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { codevalancheDesktopPlatform } from "../../lib/desktop/codevalancheDesktopPlatform.ts"

const SERVER_WINDOWS_SYSTEM_ROOT = String.raw`C:\Windows`

export async function terminateCodevalancheDesktopCodexCliAppServerTree(input: {
  readonly env: Readonly<Record<string, string>>
  readonly pid: number
  readonly platform: NodeJS.Platform
}): Promise<boolean> {
  if (!Number.isSafeInteger(input.pid) || input.pid <= 0 || input.pid > 2_147_483_647) return false
  const processPolicy = codevalancheDesktopPlatform(input.platform).process
  if (!processPolicy.isSignalTarget(input.pid)) return false
  if (processPolicy.treeTermination === "posix_process_group") {
    // Callers launch Unix children detached, giving each child its own group.
    // A successful signal only acknowledges delivery; descendants can still
    // hold pipes after the root exits. Confirm the GROUP is absent, bounded by
    // the same teardown budget used by the session owner.
    try {
      process.kill(processPolicy.signalTarget(input.pid), processPolicy.forceSignal)
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH"
    }
    const deadline = performance.now() + 2_000
    while (true) {
      if (performance.now() >= deadline) return false
      try { process.kill(processPolicy.signalTarget(input.pid), 0) }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" }
      await delay(10)
    }
  }

  const taskkill = await resolveTrustedWindowsTaskkill()
  if (!taskkill) return false
  return new Promise<boolean>((resolve) => {
    let child: ChildProcess
    try {
      child = spawnCodevalancheBackgroundProcess(taskkill.executablePath, ["/PID", String(input.pid), "/T", "/F"], {
        env: taskkill.env as NodeJS.ProcessEnv,
        stdio: "ignore",
      })
    } catch {
      resolve(false)
      return
    }
    let settled = false
    // taskkill answers non-zero for "process not found" as well as for a real
    // refusal, and a CLI that has just printed its terminal error usually exits
    // on its own before taskkill reaches it (run_407, 2026-09-11: the turn's
    // real reason was replaced by claude_cli_process_tree_termination_failed).
    // A root that no longer exists IS a terminated tree.
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(value || !windowsProcessExists(input.pid))
    }
    const timeout = setTimeout(() => {
      try { child.kill(processPolicy.forceSignal) } catch { finish(false) }
      finish(false)
    }, WINDOWS_TASKKILL_TIMEOUT_MS)
    timeout.unref?.()
    child.once("error", () => finish(false))
    child.once("close", (code) => finish(code === 0))
    child.unref?.()
  })
}

// taskkill /T enumerates the whole process table; 2 s was exceeded on a busy
// desktop while the CLI was already exiting, which turned every such run into
// a spurious cleanup failure.
const WINDOWS_TASKKILL_TIMEOUT_MS = 10_000

/** Signal 0 probes existence without touching the process; EPERM still means it exists. */
function windowsProcessExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function resolveTrustedWindowsTaskkill(): Promise<{
  readonly env: Readonly<Record<string, string>>
  readonly executablePath: string
} | null> {
  if (!path.win32.isAbsolute(SERVER_WINDOWS_SYSTEM_ROOT)) return null
  try {
    const systemRoot = await realpath(SERVER_WINDOWS_SYSTEM_ROOT)
    const executableInput = path.join(systemRoot, "System32", "taskkill.exe")
    const executablePath = await realpath(executableInput)
    const stats = await lstat(executablePath, { bigint: true })
    if (
      stats.isSymbolicLink()
      || !stats.isFile()
      || normalizeWindowsPath(executablePath) !== normalizeWindowsPath(executableInput)
      || normalizeWindowsPath(path.dirname(executablePath))
        !== normalizeWindowsPath(path.join(systemRoot, "System32"))
    ) return null
    return {
      executablePath,
      env: {
        SystemRoot: systemRoot,
        SYSTEMROOT: systemRoot,
        PATH: path.join(systemRoot, "System32"),
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      },
    }
  } catch {
    return null
  }
}

function normalizeWindowsPath(value: string): string {
  return path.win32.normalize(value).toLowerCase()
}
