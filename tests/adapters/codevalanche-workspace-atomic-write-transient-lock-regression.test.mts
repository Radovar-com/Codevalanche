import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test, { mock } from "node:test"

import { replaceCodevalancheConversationTurnLedgerAtomically } from "../../lib/codevalanche/workspace/conversationTurnLedgerIo.ts"
import { writeFileAtomic } from "../../lib/codevalanche/workspace/workspaceAtomicWrite.ts"
import { writeJsonFileAtomicSync as currentAtomicWrite } from "../../lib/codevalanche/workspace/workspaceAtomicWriteSync.ts"
const writeJsonFileAtomicSync: typeof currentAtomicWrite = process.env.CODEVALANCHE_R14_BASE_ATOMIC_MODULE
  ? (await import(process.env.CODEVALANCHE_R14_BASE_ATOMIC_MODULE)).writeJsonFileAtomicSync : currentAtomicWrite
import { resolveCodevalancheKernelHostPath } from "../../lib/desktop/codevalancheKernelHostPath.ts"

/**
 * H-L8-06 — scrierea atomica (tmp + rename) NU reincearca un EPERM/EBUSY/EACCES tranzitoriu al rename-ului,
 * iar scrierea esueaza (datele noi nu ajung pe disc).
 *
 * Pe Windows `rename` peste un fisier deschis fara FILE_SHARE_DELETE de alt proces (antivirus, indexare, backup)
 * esueaza o fereastra scurta cu EPERM/EACCES/EBUSY. Codul stie asta: `conversationTurnLedgerIo.ts:127-139`
 * (`renameWithRetry`, 4 incercari, 20-80 ms) protejeaza ledgerul de ture. Aceeasi protectie lipseste din:
 *   - `workspaceAtomicWriteSync.ts:16` (`writeJsonFileAtomicSync`: snapshot-ul de recuperare a sesiunii, ledgerul
 *     de utilizare, lease-ul de worker la claim, intent store);
 *   - Rust `codevalanche-contained-fs/src/ops.rs:261` (`StagedWrite::commit`, un singur `std::fs::rename`; pe el
 *     ruleaza toate ledgerele workspace: conversatii, mesaje, coada de prompturi);
 *   - ~12 magazine TS cu `rename` direct: LocalAiRuntimeSettings:261, BrowserDataStore:188, ConnectorStore:172,
 *     HarnessChoiceMemory:217, ManualLocalModelStore:127, PluginRegistry:728, LocalModelIndex:132, ClaudeSessionStore:284,
 *     UpdateService:249, bridge/preferences.mjs:199, bridge/server.mjs:228, sessionRevocation:107.
 *
 * Asteptat: un EPERM tranzitoriu (primele 2 incercari) este reincercat si scrierea reuseste.
 * Obtinut: `writeJsonFileAtomicSync` arunca EPERM, fisierul tinta ramane cu continutul vechi.
 *
 * Comanda: node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks \
 *   --test --test-concurrency=1 tests/hunt/L8/H-L8-06.test.mts
 */

/**
 * A sharing refusal is transient only under Windows' rules: elsewhere the same
 * codes are a real permission answer and are reported at once. The simulated
 * refusals below therefore run as Windows on every host.
 */
function runAs(platform: NodeJS.Platform) {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { ...original, value: platform })
  return () => { Object.defineProperty(process, "platform", original) }
}

function transientRenameFailure(times: number, code = "EPERM") {
  const real = fs.renameSync.bind(fs)
  let remaining = times
  return mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (remaining > 0) {
      remaining -= 1
      throw Object.assign(new Error(`${code}: operation not permitted, rename '${String(from)}' -> '${String(to)}'`), { code, syscall: "rename" })
    }
    return real(from, to)
  })
}

test("control: the existing conversation ledger uses the shared retry for two transient failures", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "l8-atomic-control-"))
  const target = path.join(dir, "ledger.jsonl")
  const restorePlatform = runAs("win32")
  let calls = 0
  const realRename = fs.renameSync.bind(fs)
  mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    calls += 1
    if (calls <= 2) throw Object.assign(new Error("EPERM fixture"), { code: "EPERM" })
    return realRename(from, to)
  })
  try {
    writeFileSync(target, "old\n")
    replaceCodevalancheConversationTurnLedgerAtomically(target, Buffer.from("new\n"))
    assert.equal(calls, 3)
    assert.equal(readFileSync(target, "utf8"), "new\n")
  } finally { mock.restoreAll(); restorePlatform(); rmSync(dir, { recursive: true, force: true }) }
})
test("control: off Windows the same refusal is a real answer: one attempt, the old file kept, no temporary left", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "l8-atomic-posix-"))
  const target = path.join(dir, "state.json")
  const restorePlatform = runAs("linux")
  try {
    writeFileSync(target, JSON.stringify({ version: "old" }))
    const rename = transientRenameFailure(1)
    assert.throws(() => writeJsonFileAtomicSync(target, { version: "new" }), { code: "EPERM" })
    assert.equal(rename.mock.callCount(), 1)
    assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { version: "old" })
    assert.deepEqual(readdirSync(dir).filter((name) => name.includes(".tmp.")), [])
  } finally { mock.restoreAll(); restorePlatform(); rmSync(dir, { recursive: true, force: true }) }
})
for (const code of ["EPERM", "EBUSY", "EACCES"]) {
  test(`H-L8-06: writeJsonFileAtomicSync trebuie sa reincerce un ${code} tranzitoriu la rename (2 esecuri, apoi reuseste)`, () => {
    const dir = mkdtempSync(path.join(tmpdir(), "l8-atomic-"))
    const target = path.join(dir, "state.json")
    const restorePlatform = runAs("win32")
    try {
      writeFileSync(target, JSON.stringify({ version: "old" }))
      transientRenameFailure(2, code)
      let failure: unknown = null
      try {
        writeJsonFileAtomicSync(target, { version: "new" })
      } catch (error) {
        failure = error
      }
      assert.equal(failure, null, `scrierea a esuat dupa un singur ${code} tranzitoriu: ${failure instanceof Error ? failure.message.slice(0, 120) : String(failure)}`)
      assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { version: "new" })
      assert.deepEqual(readdirSync(dir).filter((name) => name.includes(".tmp.")), [], "nu trebuie sa ramana fisiere temporare")
    } finally {
      mock.restoreAll()
      restorePlatform()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

// ---- Dovada cu un blocaj REAL al sistemului de operare (nu mock): un proces tine tinta deschisa cu FileShare.ReadWrite (fara DELETE),
// ca un antivirus/indexer; `rename` peste ea esueaza imediat cu EPERM / "Access is denied (os error 5)" cateva zeci de ms.
const WINDOWS = process.platform === "win32"
const HOLD_MS = 70 // sub fereastra celor 4 incercari ale ledgerului de ture (0, +20, +60, +120 ms)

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

test("control (OS real): ledgerul de ture (renameWithRetry) supravietuieste unui blocaj real de ~70 ms al tintei", { skip: !WINDOWS && "doar Windows" }, async () => {
  const result = await withHeldTarget((target) => replaceCodevalancheConversationTurnLedgerAtomically(target, Buffer.from("new")))
  assert.equal(result.failure, null, `ledgerul trebuie sa reuseasca: ${String(result.failure).slice(0, 160)}`)
  assert.equal(result.content, "new")
})

test("H-L8-06 (OS real, TS): writeJsonFileAtomicSync trebuie sa supravietuiasca unui blocaj real de ~70 ms al tintei", { skip: !WINDOWS && "doar Windows" }, async () => {
  const result = await withHeldTarget((target) => writeJsonFileAtomicSync(target, { version: "new" }))
  assert.equal(result.failure, null, `scrierea a esuat la un blocaj real de ${HOLD_MS} ms: ${String(result.failure instanceof Error ? result.failure.message : result.failure).slice(0, 160)}; continut ramas: ${result.content}`)
})

const kernelHost = resolveCodevalancheKernelHostPath()
test("H-L8-06 (OS real, Rust): writeFileAtomic (autoritatea Rust a tuturor ledgerelor workspace) trebuie sa supravietuiasca unui blocaj real de ~70 ms", {
  skip: (!WINDOWS && "doar Windows") || (!kernelHost && "binarul Rust codevalanche-native-host lipseste (CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH)"),
}, async () => {
  const result = await withHeldTarget((target) => writeFileAtomic(target, "new"))
  assert.equal(result.failure, null, `scrierea Rust a esuat la un blocaj real de ${HOLD_MS} ms: ${String(result.failure instanceof Error ? result.failure.message : result.failure).slice(0, 260)}; continut ramas: ${result.content}`)
  assert.equal(result.content, "new")
})
