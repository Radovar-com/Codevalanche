import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { VERIFIED_WEBVIEW2_INSTALL_BODY } from "../../scripts/codevalanche-desktop-tauri-nsis-webview2-patch.mjs"

// CV-018 (security audit, 17 Oct 2026): the stock Tauri template wrote
// Microsoft's WebView2 bootstrapper to the FIXED path
// $TEMP\MicrosoftEdgeWebview2Setup.exe and ExecWait-ed it unchecked, so any
// process of the same user could plant or swap it. Generator patch P23 routes
// every WebView2 mode through desktop/src-tauri/installer-webview2-bootstrapper.nsh.

const repo = path.resolve(import.meta.dirname, "../..")
const srcTauri = path.join(repo, "desktop", "src-tauri")
const read = (name: string) => readFileSync(path.join(srcTauri, name), "utf8").replace(/\r\n/gu, "\n")
const template = read("installer-template.nsi")
const macros = read("installer-webview2-bootstrapper.nsh")
const verifier = read("installer-webview2-verify.ps1")
const hooks = read("installer-hooks.nsh")

function p23Block() {
  const start = template.indexOf("; --- Codevalanche P23 ---")
  assert.ok(start > 0, "P23 is in the committed template")
  const guarded = template.indexOf("!ifmacrodef codevalancheDesktopWebView2LockAndVerify", start)
  const fallback = template.indexOf("      !else\n", guarded)
  assert.ok(guarded > start && fallback > guarded)
  return template.slice(guarded, fallback)
}

test("cv018: the verified path never uses a fixed $TEMP name for the bootstrapper", () => {
  const verified = p23Block()
  assert.ok(verified.includes(VERIFIED_WEBVIEW2_INSTALL_BODY), "the committed template carries P23 verbatim")
  assert.doesNotMatch(verified, /\$TEMP\\/u, "no fixed $TEMP path")
  assert.doesNotMatch(verified, /MicrosoftEdgeWebview2Setup\.exe|MicrosoftEdgeWebView2RuntimeInstaller\.exe/u)
  // Every mode gets a fresh exclusive name before it writes.
  for (const mode of ["downloadBootstrapper", "embedBootstrapper", "offlineInstaller"]) {
    const at = verified.indexOf(`"\${INSTALLWEBVIEW2MODE}" == "${mode}"`)
    assert.ok(at >= 0, mode)
    const end = verified.indexOf("!endif", at)
    const block = verified.slice(at, end)
    const fresh = block.indexOf("!insertmacro codevalancheDesktopWebView2TempFile $6")
    const write = Math.max(block.indexOf("NSISdl::download"), block.indexOf('File "/oname=$6"'))
    assert.ok(fresh >= 0 && write > fresh, `${mode}: a fresh file before the write`)
  }
  assert.match(macros, /GetTempFileName \$\{_OUT\} "\$PLUGINSDIR"/u, "exclusive creation in the per-run directory")
})

test("cv018: the signature is verified on locked bytes BEFORE ExecWait, and a refusal aborts", () => {
  const verified = p23Block()
  const verify = verified.indexOf("!insertmacro codevalancheDesktopWebView2LockAndVerify $6 $1")
  const refuse = verified.indexOf('${If} $1 != "0"', verify)
  const abort = verified.indexOf('Abort "$(webview2AbortError)"', refuse)
  const exec = verified.indexOf("ExecWait")
  const release = verified.indexOf('!insertmacro codevalancheDesktopWebView2Release "$6"', exec)
  assert.ok(verify > 0 && refuse > verify && abort > refuse && exec > abort, "verify, refuse, then ExecWait")
  assert.ok(release > exec, "the lock is released only after the installer ran")
  assert.equal(verified.split("ExecWait").length - 1, 1, "one launch only")
  assert.match(verified, /ExecWait `"\$6" \$\{WEBVIEW2INSTALLERARGS\} \/install` \$1/u, "the path is quoted")

  // The lock: GENERIC_READ with FILE_SHARE_READ only, held across ExecWait.
  assert.match(macros, /CreateFileW\(w "\$\{_PATH\}", i 0x80000000, i 1, p 0, i 3, i 0, p 0\)/u)
  // The path crosses to PowerShell as environment, never as command text.
  assert.match(macros, /SetEnvironmentVariableW\(w "CODEVALANCHE_WEBVIEW2_BOOTSTRAPPER", w "\$\{_PATH\}"\)/u)
  const execLine = macros.split("\n").find((line) => line.includes("nsExec::Exec")) ?? ""
  assert.ok(!execLine.includes("_PATH"), "the bootstrapper path is not on the PowerShell command line")
  assert.ok(execLine.length < 700, "inside the installer's command-line budget")
  assert.match(execLine, /"\$SYSDIR\\WindowsPowerShell\\v1\.0\\powershell\.exe"/u, "PowerShell from $SYSDIR, never PATH")
  assert.ok(hooks.includes('!include "${__FILEDIR__}\\installer-webview2-bootstrapper.nsh"'))
})

test("cv018: only a valid Microsoft Corporation signature passes the check", () => {
  assert.match(verifier, /Get-AuthenticodeSignature -LiteralPath \$path/u)
  assert.match(verifier, /\$signature\.Status -ne \[System\.Management\.Automation\.SignatureStatus\]::Valid\) \{ exit 12 \}/u)
  assert.match(verifier, /-ccontains 'CN=Microsoft Corporation'\)\) \{ exit 14 \}/u)
  assert.match(verifier, /-ccontains 'O=Microsoft Corporation'\)\) \{ exit 15 \}/u)
  assert.match(verifier, /if \(-not \$chain\.Build\(\$signer\)\) \{ exit 16 \}/u)
  // Exactly one success exit, at the end; every catch is a refusal.
  assert.equal(verifier.split("exit 0").length - 1, 1)
  assert.match(verifier, /\} catch \{\n {2}exit 19\n\}/u)
})

// A real check on this machine: a Microsoft-signed system binary passes and a
// non-Microsoft or unsigned file is refused. Windows only.
test("cv018: the verifier script accepts a Microsoft-signed file and refuses an unsigned one", { skip: process.platform !== "win32" }, async () => {
  const { spawnSync } = await import("node:child_process")
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows"
  const powershell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const script = path.join(srcTauri, "installer-webview2-verify.ps1")
  const run = (target: string) => spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], {
    env: { SystemRoot: systemRoot, CODEVALANCHE_WEBVIEW2_BOOTSTRAPPER: target },
    timeout: 60_000,
  }).status
  // Catalog-signed system files report Valid through Get-AuthenticodeSignature
  // with a Microsoft Windows signer, whose subject is "Microsoft Windows", not
  // "Microsoft Corporation": the check must refuse it. An embedded-signed
  // Microsoft Corporation binary is accepted.
  const directory = mkdtempSync(path.join(tmpdir(), "cv018-"))
  try {
    const unsigned = path.join(directory, "unsigned.exe")
    writeFileSync(unsigned, "MZ not signed")
    assert.notEqual(run(unsigned), 0, "an unsigned file is refused")
    assert.equal(run("relative.exe"), 10, "a relative path is refused")
    assert.notEqual(run(path.join(systemRoot, "notepad.exe")), 0, "a Microsoft Windows (not Corporation) signer is refused")
    // Microsoft's own updater (the WebView2 bootstrapper's signer), when this
    // machine has it: accepted as is, refused with one byte changed.
    const edgeUpdate = path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft", "EdgeUpdate", "MicrosoftEdgeUpdate.exe")
    const { existsSync, readFileSync: readBytes } = await import("node:fs")
    if (existsSync(edgeUpdate)) {
      assert.equal(run(edgeUpdate), 0, "a valid Microsoft Corporation signature passes")
      const bytes = readBytes(edgeUpdate)
      bytes[Math.floor(bytes.length / 2)] ^= 1
      const tampered = path.join(directory, "tampered.exe")
      writeFileSync(tampered, bytes)
      assert.equal(run(tampered), 12, "a tampered Microsoft binary is refused")
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
