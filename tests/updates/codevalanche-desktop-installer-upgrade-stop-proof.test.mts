import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

const authorityPath = path.join(process.cwd(), "desktop", "src-tauri", "installer-process-authority.ps1")
const hooksPath = path.join(process.cwd(), "desktop", "src-tauri", "installer-hooks.nsh")

function readAuthority(): string {
  return readFileSync(authorityPath, "utf8")
}

test("Windows PowerShell Find detects one exact process as well as zero and multiple", { skip: process.platform !== "win32" }, () => {
  for (const count of [0, 1, 2]) {
    const directory = mkdtempSync(path.join(process.cwd(), "scratchpad", "installer-find-proof-"))
    const fixture = path.join(directory, "authority.ps1")
    const prelude = `
function global:Get-CimInstance {
  param([string]$ClassName)
  for ($i=0; $i -lt ${count}; $i++) {
    [pscustomobject]@{ExecutablePath=$env:CODEVALANCHE_DESKTOP_INSTALL_TARGET; ProcessId=(4242+$i)}
  }
}
`
    writeFileSync(fixture, readAuthority().replace('$ErrorActionPreference = "Stop"', `$ErrorActionPreference = "Stop"\n${prelude}`))
    try {
      const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", fixture, "-Mode", "Find"], {
        encoding: "utf8", windowsHide: true, timeout: 60_000,
        env: { ...process.env, CODEVALANCHE_DESKTOP_INSTALL_TARGET: String.raw`C:\InstallerFindFixture\Codevalanche.exe` },
      })
      assert.equal(result.status, count > 0 ? 0 : 1, `count=${count}: ${result.stderr || result.stdout}`)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  }
})

function runStopSidecar(options: { candidatePersists?: boolean; verifiedHandle?: boolean } = {}) {
  const candidatePersists = options.candidatePersists ?? false
  const nativeFixture = options.verifiedHandle
    ? String.raw`
Add-Type -TypeDefinition @'
using System;
namespace Codevalanche {
  public static class DesktopInstallerProcessHandle {
    public static IntPtr OpenVerifiedProcess(int processId, string expectedImagePath, DateTime observedCreationTime) { return new IntPtr(7); }
    public static bool TerminateVerifiedProcess(IntPtr handle) { return true; }
    public static bool CloseVerifiedProcess(IntPtr handle) { return true; }
  }
}
'@
`
    : ""
  const authorityWithNativeFixture = options.verifiedHandle
    ? readAuthority().replace(
        /Add-Type -TypeDefinition @'[\s\S]*?'@\r?\n\r?\nfunction Get-CodevalancheEnvPath/u,
        "function Get-CodevalancheEnvPath",
      )
    : readAuthority()
  const fixturePrelude = String.raw`
$global:CodevalancheInstallerQueryCount = 0
$global:CodevalancheInstallerCreationDate = [DateTime]::Parse('2026-07-30T00:00:00.0000000Z')
$global:CodevalancheInstallerCandidatePersists = ${candidatePersists ? "$true" : "$false"}
function global:Get-CimInstance {
  param([string]$ClassName, [string]$Filter)
  $global:CodevalancheInstallerQueryCount += 1
  if ($global:CodevalancheInstallerQueryCount -eq 1 -or $global:CodevalancheInstallerCandidatePersists) {
    $installRoot = [Environment]::GetEnvironmentVariable('CODEVALANCHE_DESKTOP_INSTALL_ROOT', 'Process')
    [pscustomobject]@{
      ExecutablePath = [IO.Path]::Combine($installRoot, 'resources\\runtime\\process-supervisor\\codevalanche-process-supervisor.exe')
      CommandLine = $null
      CreationDate = $global:CodevalancheInstallerCreationDate
      ProcessId = 4242
    }
  }
}
${nativeFixture}
`
  const authority = authorityWithNativeFixture.replace(
    '$ErrorActionPreference = "Stop"',
    `$ErrorActionPreference = "Stop"\n${fixturePrelude}`,
  ).replace("[DateTime]::UtcNow.AddSeconds(10)", "[DateTime]::UtcNow.AddMilliseconds(10)")
    .replace("Start-Sleep -Milliseconds 100", "# sleep elided by the bounded proof fixture")
  const fixtureDirectory = mkdtempSync(path.join(process.cwd(), "scratchpad", "codevalanche-stop-proof-"))
  const invocationAuthorityPath = path.join(fixtureDirectory, "installer-process-authority.ps1")
  writeFileSync(invocationAuthorityPath, authority, "utf8")
  try {
    return spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", invocationAuthorityPath, "-Mode", "StopSidecar",
    ], {
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        CODEVALANCHE_DESKTOP_INSTALL_ROOT: String.raw`C:\CodevalancheStopProofFixture`,
      },
      // PowerShell + Add-Type completes in ~4s alone on this host, but reached
      // 15.47s under the serial current-contract lane while other worktrees
      // shared the compiler/cache. Keep the proof bounded without treating
      // host contention as an authority failure.
      timeout: 60_000,
    })
  } finally {
    rmSync(fixtureDirectory, { recursive: true, force: true })
  }
}

test("P4906 SC-002: a naturally exited exact runtime is trusted stopped after handle-open race", { skip: process.platform !== "win32" }, () => {
  const result = runStopSidecar()
  assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message)
})

test("P4906 SC-002: an unverified exact runtime that still exists fails closed", { skip: process.platform !== "win32" }, () => {
  const result = runStopSidecar({ candidatePersists: true })
  assert.notEqual(result.status, 0, `unverified runtime was accepted as stopped: ${result.stderr || result.stdout}`)
})

test("P4906 SC-002: a verified contained-runtime stop acknowledgement admits replacement", { skip: process.platform !== "win32" }, () => {
  const result = runStopSidecar({ verifiedHandle: true })
  assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message)
})

test("P4906 SC-002: sidecar stops retain exact executable and creation identities", () => {
  const authority = readAuthority()
  assert.match(authority, /QueryFullProcessImageName/u)
  assert.match(authority, /GetProcessTimes/u)
  assert.match(authority, /difference > 10/u)
  assert.match(authority, /resources\\runtime\\process-supervisor\\codevalanche-process-supervisor\.exe/u)
  assert.match(authority, /resources\\runtime\\node\\node\.exe/u)
  assert.match(authority, /runtime identity changed during verification/u)
})

test("P4906 SC-002: native termination success is returned only after the verified handle signals", () => {
  const authority = readAuthority()
  const method = /public static bool TerminateVerifiedProcess\(IntPtr handle\) \{([\s\S]*?)\}\s*public static bool CloseVerifiedProcess/u.exec(authority)
  assert.ok(method, "native termination method is missing")
  assert.doesNotMatch(method[1], /if \(TerminateProcess\(handle, 1\)\) return true/u, "requesting termination is not proof that the process stopped")
  assert.match(method[1], /WaitForSingleObject\(handle, VerifiedStopWaitMilliseconds\) == WaitObject0/u, "success must require a bounded wait on the retained verified handle")
})

test("P4906 SC-002: upgrade replacement remains after trusted runtime-stop proof", () => {
  // Since the update rollback (owner, 11 Oct 2026) the previous payload is
  // never deleted in PREINSTALL: it is moved aside (installer-rollback.nsh,
  // executable first, the resources tree last) - and only after the stop proof
  // and the arm point.
  const hooks = readFileSync(hooksPath, "utf8")
  const preinstall = /!macro NSIS_HOOK_PREINSTALL\r?\n([\s\S]*?)\r?\n!macroend/u.exec(hooks)
  assert.ok(preinstall, "Tauri preinstall hook is missing")
  const stopProof = preinstall[1].indexOf("!insertmacro codevalancheDesktopStopExactInstalledSidecar")
  const armed = preinstall[1].indexOf("!insertmacro codevalancheDesktopArmUpdate")
  const replacement = preinstall[1].indexOf("!insertmacro codevalancheDesktopMoveUpdateAside")
  assert.ok(stopProof >= 0, "runtime-stop proof is missing")
  assert.ok(armed > stopProof, "the update armed before the stop proof")
  assert.ok(replacement > armed, "payload replacement started before the stop proof and the arm point")
  assert.doesNotMatch(preinstall[1], /^\s*(?:Delete|RMDir)\b/mu, "PREINSTALL deletes nothing; the previous payload is moved aside")
  const rollback = readFileSync(path.join(path.dirname(hooksPath), "installer-rollback.nsh"), "utf8")
  const moveAside = /Function CodevalancheDesktopMoveAsideAll\r?\n([\s\S]*?)FunctionEnd/u.exec(rollback)
  assert.ok(moveAside, "the update move-aside is missing")
  const items = [...moveAside[1].matchAll(/StrCpy \$CvUpdItem "([^"]+)"/gu)].map((match) => match[1])
  assert.deepEqual(items, [
    "${CODEVALANCHE_DESKTOP_EXECUTABLE_FILENAME}",
    "Codevalanche Desktop.exe",
    "Creator Desktop.exe",
    "Uninstall Codevalanche Desktop.exe",
    "uninstall.exe",
    "THIRD-PARTY-NOTICES.txt",
    "codevalanche-agent-process-host.exe",
    "codevalanche-claude-permission-bridge.exe",
    "resources",
  ], "the launcher moves first and the payload tree last")
  assert.match(hooks, /MessageBox MB_OK\|MB_ICONSTOP "\$\(CV_MSG_8\)"/u)
})

test("upgrade removes named retired runtime files while preserving installer-generated authority", () => {
  // Since the update rollback (owner, 11 Oct 2026) no retired file is deleted
  // by name: the WHOLE previous resources tree moves aside after the stop proof
  // and arm point, the new payload is written into a fresh tree, and a retired
  // file therefore cannot survive an upgrade (nor needs a list entry). The
  // installer-generated authority receipt moves with the tree it belongs to,
  // so a rollback brings it back with its provider.
  const hooks = readFileSync(hooksPath, "utf8")
  const preinstall = /!macro NSIS_HOOK_PREINSTALL\r?\n([\s\S]*?)\r?\n!macroend/u.exec(hooks)![1]
  const armed = preinstall.indexOf("!insertmacro codevalancheDesktopArmUpdate")
  const movedAside = preinstall.indexOf("!insertmacro codevalancheDesktopMoveUpdateAside")
  assert.ok(armed > 0 && movedAside > armed, "the previous tree moves only after the stop proof and arm point")
  const rollback = readFileSync(path.join(path.dirname(hooksPath), "installer-rollback.nsh"), "utf8")
  const moveAside = /Function CodevalancheDesktopMoveAsideAll\r?\n([\s\S]*?)FunctionEnd/u.exec(rollback)![1]
  const resourcesMoved = moveAside.indexOf('StrCpy $CvUpdItem "resources"')
  const writing = moveAside.indexOf('!insertmacro codevalancheDesktopJournal "writing"')
  assert.ok(resourcesMoved > 0 && writing > resourcesMoved, "the resources tree is aside before the new payload is written")
  for (const relative of [
    "runtime\\graphics-recovery\\codevalanche-graphics-recovery-host.exe",
    "runtime\\graphics-recovery\\graphics-recovery-manifest.json",
    "runtime\\mobile-tunnel\\codevalanche-mobile-tunnel-host.exe",
    "runtime\\mobile-tunnel\\mobile-tunnel-manifest.json",
    "runtime\\node\\creator-node-runtime-authority.generated.nsh",
    "runtime\\node\\creator-node-runtime.json",
    "runtime-packs\\codex-cli-0.145.0-win32-x64.codevalanche-runtime-pack.json",
    "runtime-packs\\codex-cli-0.152.1-win32-x64.codevalanche-runtime-pack.json",
    "runtime-packs\\codex-cli-0.153.4-win32-x64.codevalanche-runtime-pack.json",
    // Retired by the 0.154.0 -> 0.155.1 bump: an upgrade over a 0.154.0 build
    // must not leave the old descriptor beside the new one.
    "runtime-packs\\codex-cli-0.154.0-win32-x64.codevalanche-runtime-pack.json",
    // Retired by the 0.155.1 -> 0.156.0 bump.
    "runtime-packs\\codex-cli-0.155.1-win32-x64.codevalanche-runtime-pack.json",
    // Retired by the 0.156.0 -> 0.156.1 bump.
    "runtime-packs\\codex-cli-0.156.0-win32-x64.codevalanche-runtime-pack.json",
    // Retired by the trusted-key list (10 Oct 2026): the single pinned key it replaced.
    "runtime-packs\\codevalanche-harness-manifest-public.pem",
  ]) {
    // Every formerly listed retired file lives under resources\, which moves whole.
    assert.ok(!relative.includes(".."), relative)
    assert.ok(!preinstall.includes(`$INSTDIR\\resources\\${relative}`), `no per-file handling is left: ${relative}`)
  }
  assert.ok(!preinstall.includes('Delete "$INSTDIR\\resources\\runtime\\node\\creator-node-appcontainer-authority.json"'))
  assert.ok(!preinstall.includes('RMDir /r "$INSTDIR\\resources\\runtime"'))
  assert.ok(!rollback.includes("creator-node-appcontainer-authority.json"), "the receipt is never deleted by name")
})

test("upgrade removes the bundled Codex executables before writing them, so no foreign hard link inherits the new bytes", () => {
  // NSIS `File` overwrites an existing file in place (CREATE_ALWAYS): the file
  // record survives, and so does every other name for it. On 2026-09-18 a
  // probe hard-linked the installed bin\codex.exe into a _build folder; every
  // later update wrote the new Codex through that name too, and the runtime's
  // one-link identity rule refused the binary until 2026-09-24. The runtime
  // rule stays; the installer stops inheriting the link.
  //
  // Since the update rollback (owner, 11 Oct 2026) the old file records leave
  // by a RENAME of the whole resources tree into .cvprev (a foreign link keeps
  // pointing at the OLD record), so every File below writes a NEW record - for
  // the Codex executables and for every other file too. A move that fails
  // rolls the update back instead of writing through the old record.
  const hooks = readFileSync(hooksPath, "utf8")
  const preinstall = /!macro NSIS_HOOK_PREINSTALL\r?\n([\s\S]*?)\r?\n!macroend/u.exec(hooks)![1]
  const armed = preinstall.indexOf("!insertmacro codevalancheDesktopArmUpdate")
  const movedAside = preinstall.indexOf("!insertmacro codevalancheDesktopMoveUpdateAside")
  assert.ok(armed > 0 && movedAside > armed, "the old records move after the stop proof and arm point, before replacement")
  const rollback = readFileSync(path.join(path.dirname(hooksPath), "installer-rollback.nsh"), "utf8")
  const moveItem = /Function CodevalancheDesktopMoveAsideItem\r?\n([\s\S]*?)FunctionEnd/u.exec(rollback)![1]
  assert.match(moveItem, /Call CodevalancheDesktopRenameWithRetry/u, "the previous tree is renamed, never copied")
  assert.match(moveItem, /\$\{If\} \$CvUpdRc != 0\s+!insertmacro codevalancheDesktopAbortArmed "move:\$CvUpdItem"/u)
  assert.doesNotMatch(moveItem, /CopyFiles/u)
  const moveAll = /Function CodevalancheDesktopMoveAsideAll\r?\n([\s\S]*?)FunctionEnd/u.exec(rollback)![1]
  assert.match(moveAll, /StrCpy \$CvUpdItem "resources"/u, "the tree holding runtime\\codex-cli moves whole")
  // The template writes the payload only after the hook ran.
  const template = readFileSync(path.join(path.dirname(hooksPath), "installer-template.nsi"), "utf8")
  const section = template.indexOf("\nSection Install")
  const hook = template.indexOf("!insertmacro NSIS_HOOK_PREINSTALL", section)
  const firstFile = template.indexOf('File "${MAINBINARYSRCPATH}"', section)
  assert.ok(section > 0 && hook > section && firstFile > hook, "no payload file is written before the move-aside")
  // Only the whole tree: nothing under runtime\codex-cli is swept or deleted by name.
  assert.ok(!preinstall.includes('RMDir /r "$INSTDIR\\resources\\runtime\\codex-cli"'))
  assert.ok(!preinstall.includes("runtime\\codex-cli\\bin\\codex.exe"))
})
