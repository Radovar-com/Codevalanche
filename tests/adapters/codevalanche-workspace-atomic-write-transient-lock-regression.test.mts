import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import { writeFileAtomic } from "../../lib/codevalanche/workspace/workspaceAtomicWrite.ts"
import { resolveCodevalancheKernelHostPath } from "../../lib/desktop/codevalancheKernelHostPath.ts"

/**
 * H-L8-06: on Windows a rename over a file another program holds open without FILE_SHARE_DELETE (antivirus,
 * indexer, backup) fails for a short time. The write must be tried again, or the new data never reaches the
 * disk. The retry itself is in Rust (`codevalanche-contained-fs/src/ops.rs`, `tests/atomic_writes.rs`); here
 * the app's own writer goes through the packaged Rust host.
 */

// ---- Dovada cu un blocaj REAL al sistemului de operare (nu mock): un proces tine tinta deschisa cu FileShare.ReadWrite (fara DELETE),
// ca un antivirus/indexer; `rename` peste ea esueaza imediat cu EPERM / "Access is denied (os error 5)" cateva zeci de ms.
const WINDOWS = process.platform === "win32"
const HOLD_MS = 70 // sub fereastra celor 4 incercari (0, +20, +60, +120 ms)

// The hold is timed by .NET directly. Start-Sleep is a cmdlet: loading its
// module AFTER the file is open stretched a "70 ms" hold to many seconds on a
// runner whose PowerShell assemblies are not precompiled.
function holdOpenWithoutShareDelete(target: string, holdMs: number): Promise<() => Promise<void>> {
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `$f=[IO.File]::Open('${target.replace(/'/g, "''")}','Open','Read','ReadWrite'); [Console]::Out.WriteLine('READY'); [Console]::Out.Flush(); [Threading.Thread]::Sleep(${holdMs}); $f.Close()`], { windowsHide: true })
    // Observe exit immediately. With successful retries, the holder can exit
    // before cleanup is called; registering the listener there would hang.
    const exited = new Promise<void>((done, fail) => {
      child.once("exit", (code) => code === 0 ? done() : fail(new Error(`holder exited with ${code}`)))
      child.once("error", fail)
    })
    void exited.catch(reject)
    let buffered = ""
    child.stdout.on("data", (chunk) => {
      buffered += String(chunk)
      if (buffered.includes("READY")) resolve(() => exited)
    })
    child.on("error", reject)
  })
}

async function withHeldTarget(run: (target: string) => unknown | Promise<unknown>) {
  const dir = mkdtempSync(path.join(tmpdir(), "l8-oslock-"))
  const target = path.join(dir, "state.json")
  try {
    writeFileSync(target, "old")
    const release = await holdOpenWithoutShareDelete(target, HOLD_MS)
    let failure: unknown = null
    try { await run(target) } catch (error) { failure = error }
    await release()
    return { failure, content: readFileSync(target, "utf8"), leftovers: readdirSync(dir).filter((name) => name.includes(".tmp.")) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const kernelHost = resolveCodevalancheKernelHostPath()
test("H-L8-06 (OS real, Rust): writeFileAtomic (autoritatea Rust a tuturor ledgerelor workspace) trebuie sa supravietuiasca unui blocaj real de ~70 ms", {
  skip: (!WINDOWS && "doar Windows") || (!kernelHost && "binarul Rust codevalanche-native-host lipseste (CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH)"),
}, async () => {
  const result = await withHeldTarget((target) => writeFileAtomic(target, "new"))
  assert.equal(result.failure, null, `scrierea Rust a esuat la un blocaj real de ${HOLD_MS} ms: ${String(result.failure instanceof Error ? result.failure.message : result.failure).slice(0, 260)}; continut ramas: ${result.content}`)
  assert.equal(result.content, "new")
})
