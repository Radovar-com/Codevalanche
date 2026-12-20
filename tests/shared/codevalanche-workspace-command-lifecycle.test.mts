import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import test from "node:test"
import { runWorkspaceCommand } from "../../lib/codevalanche/workspace/workspaceCommandRunner.ts"

function running(pid: number): boolean {
  try {
    process.kill(pid, 0)
    if (process.platform === "linux" && /\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"))) return false
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function stoppedWithin(pid: number): Promise<boolean> {
  const deadline = performance.now() + 1_000
  while (running(pid) && performance.now() < deadline) await delay(10)
  return !running(pid)
}

for (const mode of ["timeout", "overflow", "exited-wrapper"] as const) {
  test(`workspace ${mode} stops Unix descendants and SIGTERM-resistant commands`, {
    skip: process.platform === "win32",
    timeout: 10_000,
  }, async (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "workspace-command-lifecycle-"))
    const pidFile = path.join(root, "pids.json")
    const script = path.join(root, "command.cjs")
    t.after(() => {
      try {
        for (const pid of JSON.parse(readFileSync(pidFile, "utf8"))) {
          try { process.kill(pid, "SIGKILL") } catch { /* already stopped */ }
        }
      } catch { /* command did not start */ }
      rmSync(root, { recursive: true, force: true })
    })
    writeFileSync(script, [
      "const { spawn } = require('node:child_process')",
      "const fs = require('node:fs')",
      "process.on('SIGTERM', () => {})",
      "const child = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)\"], { stdio: ['ignore', 'pipe', 'inherit'] })",
      "child.stdout.once('data', () => {",
      "  fs.writeFileSync(process.argv[2], JSON.stringify([process.pid, child.pid]))",
      mode === "overflow" ? "  process.stdout.write('x'.repeat(128 * 1024))" : "",
      mode === "exited-wrapper" ? "  process.exit(0)" : "",
      "})",
      "setInterval(() => {}, 1000)",
    ].join("\n"))
    // The shell runner is gone (1.1.0); "exited-wrapper" now drives the direct
    // runner, whose command exits while its descendant still holds the pipe.
    const result = runWorkspaceCommand({ command: [process.execPath, script, pidFile], cwd: root, timeoutMs: 800, maxBuffer: 1024 })
    await assert.rejects(result, mode === "overflow" ? /maxBuffer/ : /timed out/)
    const [parent, child] = JSON.parse(readFileSync(pidFile, "utf8")) as number[]
    assert.equal(await stoppedWithin(child), true, "descendant is still executing after runner settlement")
    assert.equal(await stoppedWithin(parent), true, "command ignored SIGTERM and is still executing")
  })
}

test("direct commands receive EOF when the runner exposes no stdin writer", { timeout: 5_000 }, async () => {
  const result = await runWorkspaceCommand({
    command: [process.execPath, "-e", "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('done'))"],
    cwd: os.tmpdir(),
    timeoutMs: 1_000,
  })
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout, "done")
})

test("direct command cancellation stops the running process", {
  skip: process.platform === "win32", timeout: 5_000,
}, async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "workspace-command-abort-"))
  const pidFile = path.join(root, "pid")
  const controller = new AbortController()
  let pid: number | undefined
  t.after(() => {
    if (pid) { try { process.kill(pid, "SIGKILL") } catch { /* stopped */ } }
    rmSync(root, { recursive: true, force: true })
  })
  const source = "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)"
  const options = { cwd: root, timeoutMs: 2_000, signal: controller.signal }
  const promise = runWorkspaceCommand({ ...options, command: [process.execPath, "-e", source, pidFile] })
  const rejected = assert.rejects(promise, { name: "AbortError" })
  const deadline = performance.now() + 1_000
  while (!pid && performance.now() < deadline) {
    try { pid = Number(readFileSync(pidFile, "utf8")) } catch { await delay(10) }
  }
  assert.ok(pid, "command must start before cancellation")
  controller.abort()
  await rejected
  assert.equal(await stoppedWithin(pid), true)
})
test("direct already-cancelled command never starts", async () => {
  const options = { cwd: os.tmpdir(), timeoutMs: 1_000, signal: AbortSignal.abort() }
  await assert.rejects(
    runWorkspaceCommand({ ...options, command: [process.execPath, "-e", "process.stdout.write('should-not-run')"] }),
    { name: "AbortError" })
})

test("a command terminated by SIGTERM is not reported as a runner timeout", { skip: process.platform === "win32" }, async () => {
  await assert.rejects(runWorkspaceCommand({
    command: [process.execPath, "-e", "process.kill(process.pid, 'SIGTERM')"],
    cwd: os.tmpdir(),
    timeoutMs: 5_000,
  }), (error: Error & { signal?: string; timedOut?: boolean }) => {
    assert.equal(error.signal, "SIGTERM")
    assert.notEqual(error.timedOut, true)
    return true
  })
})

for (const stream of ["stdout", "stderr"] as const) {
  test(`overflow retains the bounded ${stream} diagnostic prefix`, async () => {
    await assert.rejects(runWorkspaceCommand({
      command: [process.execPath, "-e", `process.${stream}.write('x'.repeat(128 * 1024))`],
      cwd: os.tmpdir(), maxBuffer: 1024, timeoutMs: 5_000,
    }), (error: Error & { code?: string; stdout?: string; stderr?: string }) => {
      assert.equal(error.code, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      assert.equal(error[stream], "x".repeat(1024))
      return true
    })
  })
}
