import type { ChildProcess } from "node:child_process"

import { terminateCodevalancheDesktopCodexCliAppServerTree } from "../../desktop/codevalancheDesktopCodexCliProcessTree.ts"

/**
 * Lot G — G2 (REL-12): stops a workspace child AND everything it started.
 *
 * On Windows a workspace command is usually a wrapper (cmd.exe for a `.cmd`
 * shim, PowerShell for a shell command, git.exe for its transport helpers), and
 * `child.kill()` ends only that wrapper. The work it started kept running, and
 * kept the workspace's files open, until the app quit.
 *
 * Windows: the trusted `taskkill /PID <pid> /T /F` terminator the harness
 * runners already use, then `child.kill()` if it could not run. Elsewhere:
 * `child.kill(signal)` for ordinary children; explicitly owned Unix groups
 * are killed together and their pipe drain is bounded.
 *
 * Only a child Node has not yet seen exit is stopped by pid: while Node holds
 * the process handle, Windows cannot hand that pid to another process. Repeated
 * calls for the same child share one stop, so an overflow reported by several
 * chunks starts one taskkill. The promise never rejects.
 */
export function stopCodevalancheWorkspaceProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals = "SIGTERM",
  processGroup = false,
): Promise<void> {
  let stopping = stops.get(child)
  if (!stopping) {
    stopping = stopTree(child, signal, processGroup)
    stops.set(child, stopping)
  }
  return stopping
}

const stops = new WeakMap<ChildProcess, Promise<void>>()

async function stopTree(child: ChildProcess, signal: NodeJS.Signals, processGroup: boolean): Promise<void> {
  if (process.platform !== "win32" && processGroup && typeof child.pid === "number") {
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timeout)
        child.removeListener("close", finish)
        resolve()
      }
      const timeout = setTimeout(() => {
        // A descendant that detached itself may still hold an inherited pipe.
        child.stdin?.destroy()
        child.stdout?.destroy()
        child.stderr?.destroy()
        finish()
      }, 1_000)
      child.once("close", finish)
      try { process.kill(-child.pid!, "SIGKILL") } catch { /* group already gone */ }
    })
    return
  }
  const running = child.exitCode === null && child.signalCode === null
  if (process.platform === "win32" && running && typeof child.pid === "number") {
    // The terminator unrefs its taskkill and its timer. Hold the event loop
    // open until it answers, or a script whose last handle was this child
    // would exit with the stop (and the caller's answer) still pending.
    const keepAlive = setInterval(() => undefined, 1_000)
    try {
      const stopped = await terminateCodevalancheDesktopCodexCliAppServerTree({
        env: {},
        pid: child.pid,
        platform: "win32",
      }).catch(() => false)
      if (stopped) return
    } finally {
      clearInterval(keepAlive)
    }
  }
  try {
    child.kill(signal)
  } catch {
    // Already gone.
  }
}
