import { execFile, spawn } from "node:child_process"

/**
 * @param {string} cli
 * @param {string[]} args
 * @param {Pick<import("node:child_process").SpawnOptions, "cwd" | "env" | "stdio">} [options]
 * @returns {Promise<number>}
 */
export async function runStudioPlaywright(cli, args, options = {}) {
  const child = spawn(process.execPath, [cli, ...args], options)
  let interrupted = false
  /** @type {Promise<void> | null} */
  let interruption = null
  const interrupt = () => {
    if (interruption) return
    interrupted = true
    if (process.platform === "win32") {
      interruption = new Promise((resolve, reject) => {
        if (!child.pid) { resolve(); return }
        // Node's Windows SIGINT kills only the CLI. End its owned tree while
        // that CLI still exists, then wait for both taskkill and the CLI.
        execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], error => error ? reject(error) : resolve())
      })
      // Keep the rejection observable below without an unhandled rejection
      // while the CLI is still finishing.
      void interruption.catch(() => {})
    } else {
      interruption = Promise.resolve()
      // Playwright tears down its separately detached webServer on SIGINT.
      // Relaying SIGTERM directly exits the CLI before that teardown runs.
      child.kill("SIGINT")
    }
  }
  const onSigint = () => interrupt()
  const onSigterm = () => interrupt()
  process.on("SIGINT", onSigint)
  process.on("SIGTERM", onSigterm)
  try {
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject)
      child.once("exit", (code, signal) => resolve(interrupted || signal ? 130 : code ?? 1))
    })
    await interruption
    return code
  } finally {
    process.removeListener("SIGINT", onSigint)
    process.removeListener("SIGTERM", onSigterm)
  }
}
