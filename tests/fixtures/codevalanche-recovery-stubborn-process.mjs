/**
 * A child process for the stop-verification tests.
 *
 * It installs handlers that swallow SIGTERM and SIGINT, so a "stop" that only
 * sends SIGTERM leaves it very much alive. That is the whole point: the stop
 * path must verify the process is gone rather than assume the signal worked.
 *
 * argv: <readyFilePath> [--orphan] [--partial-ready] [--invalid-ready-pid] [--malformed-ready]
 *       [--orphan-ready-gate=<path>] [--ready-gate=<path>]
 *
 * With --orphan it spawns a detached grandchild that also ignores SIGTERM, so
 * killing the direct child leaves work still running -- the orphan case.
 */
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const [readyFilePath, ...modes] = process.argv.slice(2)
const orphanMode = modes.includes("--orphan")
const partialReadyMode = modes.includes("--partial-ready")
const invalidReadyPidMode = modes.includes("--invalid-ready-pid")
const malformedReadyMode = modes.includes("--malformed-ready")
const orphanReadyGatePath = modes.find((mode) => mode.startsWith("--orphan-ready-gate="))?.slice("--orphan-ready-gate=".length)
const readyGatePath = modes.find((mode) => mode.startsWith("--ready-gate="))?.slice("--ready-gate=".length)
const HERE = path.dirname(fileURLToPath(import.meta.url))

process.on("SIGTERM", () => {})
process.on("SIGINT", () => {})
process.on("SIGHUP", () => {})

let orphanPid = 0
let orphanReady = null
if (orphanMode) {
  orphanReady = `${readyFilePath}.orphan`
  const orphan = spawn(process.execPath, [
    path.join(HERE, "codevalanche-recovery-stubborn-process.mjs"),
    orphanReady,
    ...(orphanReadyGatePath ? [`--ready-gate=${orphanReadyGatePath}`] : []),
  ], {
    detached: true,
    stdio: "ignore",
  })
  orphan.unref()
  orphanPid = orphan.pid ?? 0
}

// Publish the only cleanup identities immediately after creation. Nothing that
// follows -- not orphan readiness and not atomic inventory publication -- may
// strand a descendant whose pid was still private to this fixture.
process.stderr.write(`${JSON.stringify({ format: "codevalanche.recovery.stubborn.children.v1", pids: [process.pid, orphanPid].filter(Boolean) })}\n`)

function writeJsonAtomically(filePath, value) {
  const temporaryFile = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(temporaryFile, JSON.stringify(value), "utf8")
  fs.renameSync(temporaryFile, filePath)
}

writeJsonAtomically(`${readyFilePath}.children`, { pids: [process.pid, orphanPid].filter(Boolean) })

if (orphanReady) {
  const deadline = Date.now() + 10_000
  while (!fs.existsSync(orphanReady) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
}
if (readyGatePath) {
  const deadline = Date.now() + 10_000
  while (!fs.existsSync(readyGatePath) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
  if (!fs.existsSync(readyGatePath)) throw new Error("stubborn process readiness gate never opened")
}

const readyPayload = JSON.stringify({ pid: invalidReadyPidMode ? 0 : process.pid, orphanPid })
if (malformedReadyMode) {
  fs.writeFileSync(readyFilePath, "{", "utf8")
} else if (partialReadyMode) {
  fs.writeFileSync(readyFilePath, readyPayload.slice(0, -1), "utf8")
  setTimeout(() => fs.writeFileSync(readyFilePath, readyPayload, "utf8"), 75)
} else {
  const temporaryReadyFile = `${readyFilePath}.${process.pid}.tmp`
  fs.writeFileSync(temporaryReadyFile, readyPayload, "utf8")
  fs.renameSync(temporaryReadyFile, readyFilePath)
}

// Busy enough to stay scheduled, idle enough not to burn a core.
setInterval(() => {}, 1_000)
