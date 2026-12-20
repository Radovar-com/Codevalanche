import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

/**
 * Boots the RUST engine control plane binary and requires the same two proofs
 * the standalone Node-sidecar gate requires of its subject:
 *
 *   1. the ready line appears and the process stays alive;
 *   2. an UNAUTHENTICATED /api/health answers 401 with the typed
 *      `engine_unauthorized` refusal — the live trust gate.
 *
 * Fully isolated (temp user-data dir, dedicated port), so it never touches a
 * real installation's engine lock, store, or port. Wired pre- and
 * post-electron-builder by the Windows build chain (WO-RUST-LOCAL-ENGINE-R1,
 * slice R1-C4): a bundle whose Rust control plane cannot boot must never
 * package, for exactly the reason the 0.1.34 Node sidecar taught.
 */

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
export const CODEVALANCHE_ENGINE_CONTROL_BOOT_VERIFY_PORT = 11565
const BOOT_TIMEOUT_MS = 20_000

export async function verifyCodevalancheDesktopEngineControlBoot(input = {}) {
  const binaryName = process.platform === "win32" ? "codevalanche-engine-control.exe" : "codevalanche-engine-control"
  const executable = path.resolve(
    input.executable
      || path.join(repoRoot, "desktop", "native", "rust", "target", "release", binaryName),
  )
  const port = input.port || CODEVALANCHE_ENGINE_CONTROL_BOOT_VERIFY_PORT
  const report = {
    ok: false,
    executable,
    port,
    ready: false,
    unauthenticatedStatus: null,
    unauthenticatedCode: null,
    exit: null,
    stderrTail: [],
    errors: [],
  }
  if (!existsSync(executable)) {
    report.errors.push(`missing_engine_control_executable:${executable}`)
    return report
  }

  const tempUserData = mkdtempSync(path.join(os.tmpdir(), "codevalanche-engine-control-boot-"))
  const child = spawn(executable, [], {
    env: {
      PATH: process.env.PATH,
      Path: process.env.Path,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      CODEVALANCHE_DESKTOP_USER_DATA_DIR: tempUserData,
      CODEVALANCHE_MANAGED_ENGINE_PORT: String(port),
    },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  const stderrTail = []
  child.stderr.on("data", (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (line.trim()) stderrTail.push(line.trim())
      if (stderrTail.length > 8) stderrTail.shift()
    }
  })
  let exitDescription = null
  child.once("exit", (code, signal) => {
    exitDescription = signal ? `signal:${signal}` : `code:${code}`
  })
  let sawReady = false
  child.stdout.on("data", (chunk) => {
    if (String(chunk).includes("codevalanche-engine-control-ready")) sawReady = true
  })

  try {
    const deadline = Date.now() + BOOT_TIMEOUT_MS
    while (Date.now() < deadline && !sawReady && exitDescription === null) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    report.ready = sawReady
    if (sawReady) {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 3_000)
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: controller.signal })
        report.unauthenticatedStatus = response.status
        const body = await response.json().catch(() => null)
        report.unauthenticatedCode =
          body && typeof body === "object" && typeof body.error === "string" ? body.error : null
      } catch (error) {
        report.errors.push(`unauthenticated_probe_failed:${error?.message || error}`)
      } finally {
        clearTimeout(timeout)
      }
    }
  } finally {
    if (exitDescription === null) child.kill()
    await new Promise((resolve) => {
      if (exitDescription !== null) return resolve()
      child.once("exit", () => resolve())
      setTimeout(resolve, 3_000)
    })
    rmSync(tempUserData, { recursive: true, force: true })
  }

  report.exit = exitDescription
  report.stderrTail = stderrTail
  if (!report.ready) {
    report.errors.push(exitDescription ? `engine_control_crashed:${exitDescription}` : "engine_control_not_ready")
    return report
  }
  if (report.unauthenticatedStatus !== 401 || report.unauthenticatedCode !== "engine_unauthorized") {
    report.errors.push(
      `unauthenticated_probe_not_typed_refusal:status=${report.unauthenticatedStatus}:code=${report.unauthenticatedCode}`,
    )
    return report
  }
  report.ok = true
  return report
}

function parseArg(argv, name) {
  const index = argv.indexOf(name)
  if (index === -1) return null
  return argv[index + 1] || null
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const report = await verifyCodevalancheDesktopEngineControlBoot({
    executable: parseArg(process.argv.slice(2), "--exe"),
  })
  process.stdout.write(`${JSON.stringify(report)}\n`)
  if (!report.ok) process.exitCode = 1
}
