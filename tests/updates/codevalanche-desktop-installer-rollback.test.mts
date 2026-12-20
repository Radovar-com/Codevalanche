// Update rollback (owner decision, 11 Oct 2026): a failed or interrupted update
// restores the previous version automatically and says so.
//
// The behaviour lives in desktop/src-tauri/installer-rollback.nsh and
// installer-rollback-restore.nsh, wired in by installer-hooks.nsh and the
// template patches P18..P21 (scripts/codevalanche-desktop-tauri-nsis-rollback-patches.mjs).
// The NSIS code can only be exercised by compiled installers (the rollback
// scenarios in scripts/codevalanche-tauri-install-rollback-scenarios.mjs); these
// are the ORDER and SHAPE rules a compile cannot check, plus the two PowerShell
// cleanup mode the rollback added, run for real.

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY,
  CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY,
  buildCodevalancheDesktopTauriNsisTemplate,
  extractPristineTauriNsisTemplate,
  readInstallerUiSource,
} from "../../scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs"

const srcTauri = path.join(process.cwd(), "desktop", "src-tauri")
const read = (name: string) => readFileSync(path.join(srcTauri, name), "utf8").replace(/\r\n/gu, "\n")
const hooks = read("installer-hooks.nsh")
const forward = read("installer-rollback.nsh")
const restore = read("installer-rollback-restore.nsh")
const processAuthority = read("installer-process-authority.nsh")
const template = read("installer-template.nsi")
const processAuthorityPs1 = path.join(srcTauri, "installer-process-authority.ps1")

function macroBody(source: string, name: string): string {
  const match = new RegExp(`^!macro ${name}\\b[^\\n]*\\n([\\s\\S]*?)^!macroend`, "mu").exec(source)
  assert.ok(match, `macro ${name} is missing`)
  return match[1]
}

function functionBody(name: string): string {
  const all = `${forward}\n${restore}`
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
  const matches = [...all.matchAll(new RegExp(`^\\s*Function ${escaped}\\n([\\s\\S]*?)^\\s*FunctionEnd`, "gmu"))]
  assert.equal(matches.length, 1, `function ${name} must be defined exactly once`)
  return matches[0][1]
}

function code(source: string): string[] {
  return source.split("\n").filter((line) => !/^\s*[;#]/u.test(line))
}

/** Removes every `!ifdef CODEVALANCHE_DESKTOP_REHEARSAL_FAULTS` branch (its `!else` stays). */
function withoutFaultSeam(source: string): { kept: string; seam: string } {
  const frames: Array<{ fault: boolean; inElse: boolean }> = []
  const kept: string[] = []
  const seam: string[] = []
  for (const line of source.split("\n")) {
    const directive = line.trim()
    if (/^!if(?:n?def|macrodef|macrondef)?\b/u.test(directive)) {
      const inSeam = frames.some((frame) => frame.fault && !frame.inElse)
      ;(inSeam ? seam : kept).push(line)
      frames.push({ fault: directive === "!ifdef CODEVALANCHE_DESKTOP_REHEARSAL_FAULTS", inElse: false })
      continue
    }
    if (directive === "!else" && frames.length > 0) frames[frames.length - 1].inElse = true
    const inSeam = frames.some((frame) => frame.fault && !frame.inElse)
    ;(inSeam ? seam : kept).push(line)
    if (/^!endif\b/u.test(directive)) frames.pop()
  }
  assert.equal(frames.length, 0, "unbalanced !if/!endif")
  return { kept: kept.join("\n"), seam: seam.join("\n") }
}

function buildTemplate(identity: object) {
  return buildCodevalancheDesktopTauriNsisTemplate(extractPristineTauriNsisTemplate().text, identity, readInstallerUiSource())
}

test("rollback: a file that cannot be written fails the install (AllowSkipFiles off before any section)", () => {
  const off = template.indexOf("\nAllowSkipFiles off\n")
  assert.ok(off > 0, "AllowSkipFiles off is missing from the template")
  assert.ok(off < template.indexOf("\nSection "), "AllowSkipFiles must be set before the first section")
  assert.doesNotMatch(template, /^\s*AllowSkipFiles on\b/mu)
})

test("rollback: .onInstFailed rolls an armed update back and is the template's only one", () => {
  const body = functionBody(".onInstFailed")
  assert.match(body, /StrCmp \$CvUpdArmed "1" 0 on_inst_failed_done/u)
  assert.ok(body.indexOf("Call CodevalancheDesktopRollback\n") >= 0, ".onInstFailed must run the rollback")
  assert.ok(body.indexOf("Call CodevalancheDesktopRollbackFinish") > body.indexOf("Call CodevalancheDesktopRollback\n"))
  assert.doesNotMatch(template, /^\s*Function \.onInstFailed/mu, "the template must not define its own .onInstFailed")
  // P19 inserts the functions before the install section that calls them.
  const inserted = template.indexOf("  !insertmacro CODEVALANCHE_DESKTOP_ROLLBACK_FUNCTIONS")
  assert.ok(inserted > 0 && inserted < template.indexOf("\nSection Install\n"))
  assert.match(macroBody(hooks, "NSIS_HOOK_PREINSTALL"), /!ifndef CODEVALANCHE_DESKTOP_ROLLBACK_FUNCTIONS_PRESENT\n\s*!error/u)
})

test("rollback: after the arm point nothing Quits and every Abort goes through the rollback", () => {
  const preinstall = macroBody(hooks, "NSIS_HOOK_PREINSTALL")
  const arm = preinstall.indexOf("!insertmacro codevalancheDesktopArmUpdate")
  assert.ok(arm > 0, "the arm point is missing")
  for (const line of code(preinstall.slice(arm))) {
    assert.doesNotMatch(line, /^\s*(?:Abort|Quit)\b/u, `PREINSTALL after the arm point: ${line.trim()}`)
  }
  for (const line of code(macroBody(hooks, "NSIS_HOOK_POSTINSTALL"))) {
    assert.doesNotMatch(line, /^\s*(?:Abort|Quit|MessageBox)\b/u, `POSTINSTALL: ${line.trim()}`)
  }

  // The template's install section after the hook: the only Abort is P17's,
  // and it is preceded by the routed rollback.
  const section = template.slice(template.indexOf("\nSection Install\n"), template.indexOf("\nSectionEnd", template.indexOf("\nSection Install\n")))
  const afterHook = code(section.slice(section.indexOf("!insertmacro NSIS_HOOK_PREINSTALL")))
  afterHook.forEach((line, index) => {
    assert.doesNotMatch(line, /^\s*Quit\b/u, `install section: ${line.trim()}`)
    if (!/^\s*Abort\b/u.test(line)) return
    const window = afterHook.slice(Math.max(0, index - 6), index).join("\n")
    assert.match(window, /!insertmacro codevalancheDesktopAbortArmed "registry"/u, `unrouted Abort in the install section: ${index}`)
  })
  // Upstream's image-wide kill (which can Abort) never runs beside the hooks.
  assert.match(section, /!ifmacrondef NSIS_HOOK_PREINSTALL\n\s*!insertmacro CheckIfAppIsRunning/u)

  // Every function that runs after the arm point.
  for (const name of [
    "CodevalancheDesktopMoveAsideItem", "CodevalancheDesktopMoveAsideAll", "CodevalancheDesktopCommit",
    "CodevalancheDesktopAfterSuccess", ".onInstFailed", "CodevalancheDesktopFailSlot", "CodevalancheDesktopParkCurrent",
    "CodevalancheDesktopRestoreItem", "CodevalancheDesktopRollback", "CodevalancheDesktopRollbackFinish",
    "CodevalancheDesktopJournalAppend", "CodevalancheDesktopPathExists", "CodevalancheDesktopContains",
    "CodevalancheDesktopRenameWithRetry", "CodevalancheDesktopReadJournal", "CodevalancheDesktopLastTraceLine",
    "CodevalancheDesktopRecoveryStopApp",
  ]) {
    for (const line of code(functionBody(name))) {
      assert.doesNotMatch(line, /^\s*(?:Abort|Quit)\b/u, `${name}: ${line.trim()}`)
    }
  }
  // The routed abort: roll back, finish, and only then Abort.
  const routed = code(functionBody("CodevalancheDesktopAbortArmedNow")).join("\n")
  const rollback = routed.indexOf("Call CodevalancheDesktopRollback\n")
  const finish = routed.indexOf("Call CodevalancheDesktopRollbackFinish")
  assert.ok(rollback > 0 && finish > rollback && routed.lastIndexOf("Abort") > finish)
})

test("rollback: refusals come before the gate and the arm after the stop proof, before the move", () => {
  const preinstall = macroBody(hooks, "NSIS_HOOK_PREINSTALL")
  const at = (needle: string) => {
    const index = preinstall.indexOf(needle)
    assert.ok(index >= 0, `${needle} is missing from PREINSTALL`)
    return index
  }
  const order = [
    "!insertmacro codevalancheDesktopAssertInstallPathBudget",
    "!insertmacro codevalancheDesktopAssertDiskSpace",
    "!insertmacro codevalancheDesktopRefuseConcurrentUpdate",
    "!insertmacro codevalancheDesktopAcquireInstallGate",
    "!insertmacro codevalancheDesktopStopExactInstalledSidecar",
    "!insertmacro codevalancheDesktopRecoverPreviousUpdate",
    "!insertmacro codevalancheDesktopArmUpdate",
    '!insertmacro codevalancheDesktopJournal "revoked"',
    "!insertmacro codevalancheDesktopMoveUpdateAside",
  ].map(at)
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "PREINSTALL order changed")
  // The pre-arm refusal still says nothing was replaced, and sits before the arm.
  const cleanupFailed = at("codevalanche_tauri_runtime_cleanup_failed:")
  assert.ok(cleanupFailed < at("!insertmacro codevalancheDesktopArmUpdate"))
  // Native payload write failures still roll back before the commit point.
  const postinstall = macroBody(hooks, "NSIS_HOOK_POSTINSTALL")
  const failure = postinstall.indexOf('codevalancheDesktopAbortArmed "postinstall-verify"')
  const commit = postinstall.indexOf("!insertmacro codevalancheDesktopCommitUpdate")
  assert.ok(failure > 0 && commit > failure)
  // The disk check measures before anything is touched and refuses with exit 2.
  const disk = functionBody("CodevalancheDesktopAssertDiskSpace")
  assert.match(disk, /GetDiskFreeSpaceExW/u)
  assert.match(disk, /SetErrorLevel 2\n\s*Abort/u)
})

test("rollback: the executable moves aside FIRST and comes back LAST", () => {
  const items = (body: string, call: string) => {
    const result: string[] = []
    let current = ""
    for (const line of code(body)) {
      const set = /StrCpy \$CvUpdItem "([^"]+)"/u.exec(line)
      if (set) current = set[1]
      if (line.includes(`Call ${call}`)) result.push(current)
    }
    return result
  }
  const exe = "${CODEVALANCHE_DESKTOP_EXECUTABLE_FILENAME}"
  const moved = items(functionBody("CodevalancheDesktopMoveAsideAll"), "CodevalancheDesktopMoveAsideItem")
  assert.equal(moved[0], exe, "the launcher must leave first: no old build can restart mid-update")
  assert.equal(moved.at(-1), "resources")
  const restored = items(functionBody("CodevalancheDesktopRollback"), "CodevalancheDesktopRestoreItem")
  assert.equal(restored[0], "resources")
  assert.equal(restored.at(-1), exe, "the launcher must come back last")
  assert.deepEqual([...restored].sort(), [...moved].sort(), "every moved item has a restore")
  // Resources and registry metadata are restored before the launcher returns.
  const rollback = functionBody("CodevalancheDesktopRollback")
  const launcher = rollback.lastIndexOf(`StrCpy $CvUpdItem "${exe}"`)
  for (const step of ['"rb=resources"', '"rb=provider"', '"rb=registry"']) {
    assert.ok(rollback.indexOf(step) > 0 && rollback.indexOf(step) < launcher, `${step} must precede the launcher`)
  }
  assert.ok(rollback.indexOf('"rb=exe"') > launcher)
  assert.ok(rollback.indexOf('codevalancheDesktopJournal "rolled-back"') > rollback.indexOf('"rb=exe"'))
  // The journal says "armed" only after its details, and "writing" only after the tree moved.
  const arm = functionBody("CodevalancheDesktopArm")
  for (const detail of ['"from=', '"to=', '"mutex=']) {
    assert.ok(arm.indexOf(`codevalancheDesktopJournal ${detail}`) < arm.indexOf('codevalancheDesktopJournal "armed"'), detail)
  }
  const moveAll = functionBody("CodevalancheDesktopMoveAsideAll")
  assert.ok(moveAll.indexOf('codevalancheDesktopJournal "writing"') > moveAll.indexOf('StrCpy $CvUpdItem "resources"'))
  // A journaled move happens by rename only.
  const moveItem = functionBody("CodevalancheDesktopMoveAsideItem")
  assert.ok(moveItem.indexOf('"moving=$CvUpdItem"') < moveItem.indexOf("Call CodevalancheDesktopRenameWithRetry"))
})

test("rollback: the fault seam exists only under !ifdef CODEVALANCHE_DESKTOP_REHEARSAL_FAULTS", () => {
  const tokens = [
    "CODEVALANCHE_DESKTOP_INSTALLER_FAULT", "TerminateProcess", ".codevalanche-rehearsal-quiet",
    "Function CodevalancheDesktopFaultActive", "CodevalancheDesktopRehearsalAsideReport", ".codevalanche-rehearsal-aside.json",
  ]
  const seams: string[] = []
  for (const [name, source] of [
    ["installer-rollback.nsh", forward], ["installer-rollback-restore.nsh", restore], ["installer-hooks.nsh", hooks],
    ["installer-process-authority.nsh", processAuthority], ["installer-template.nsi", template],
  ] as const) {
    const { kept, seam } = withoutFaultSeam(source)
    const live = code(kept).join("\n")
    for (const token of tokens) assert.ok(!live.includes(token), `${name}: ${token} outside the fault seam`)
    seams.push(seam)
  }
  const seam = seams.join("\n")
  for (const token of tokens) assert.ok(seam.includes(token), `the seam lost ${token}`)
  // The production branch of each fault macro is empty; quiet is always 0.
  const productionBranch = /^!else\n([\s\S]*?)^!endif/mu.exec(forward.slice(forward.indexOf("!ifdef CODEVALANCHE_DESKTOP_REHEARSAL_FAULTS")))
  assert.ok(productionBranch)
  assert.deepEqual(
    code(productionBranch[1]).map((line) => line.trim()).filter(Boolean),
    [
      "!macro codevalancheDesktopLoadFaults", "!macroend",
      "!macro codevalancheDesktopFaultFlag _NAME _VAR", "!macroend",
      "!macro codevalancheDesktopFaultAbort _NAME", "!macroend",
      "!macro codevalancheDesktopFaultKill _NAME", "!macroend",
      "!macro codevalancheDesktopQuiet _RETURN", "StrCpy ${_RETURN} 0", "!macroend",
      "!macro CODEVALANCHE_DESKTOP_FAULT_FUNCTIONS", "!macroend",
    ],
  )
})

test("rollback: only a rehearsal identity compiles the fault seam", () => {
  assert.doesNotMatch(template, /^!define CODEVALANCHE_DESKTOP_REHEARSAL_FAULTS\b/mu, "the shipped template has the fault seam")
  const rehearsal = buildTemplate(CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY).text
  const define = rehearsal.search(/^!define CODEVALANCHE_DESKTOP_REHEARSAL_FAULTS$/mu)
  assert.ok(define > 0, "the rehearsal template lacks the fault seam")
  assert.ok(define < rehearsal.indexOf('!include "{{installer_hooks}}"'), "the define must precede the hooks include")
  assert.throws(
    () => buildTemplate({ ...CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY, installerFaultSeam: true }),
    /fault seam is for rehearsal identities only/u,
  )
})

test("rollback: the recovery executor, the sign-in retry and the boot check agree", () => {
  // P20: /ROLLBACK is handled in .onInit before the registry repair (P4).
  const onInit = template.slice(template.indexOf("\nFunction .onInit\n"))
  const mode = onInit.indexOf("!insertmacro CODEVALANCHE_DESKTOP_ROLLBACK_MODE")
  assert.ok(mode > 0 && mode < onInit.indexOf("; --- Codevalanche P4 ---"))
  // The RunOnce retry is per-user and per-identity, and never HKLM.
  assert.match(forward, /^!define CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_VALUE "!CodevalancheUpdateRecovery\.\$\{CODEVALANCHE_DESKTOP_APP_GUID\}"$/mu)
  for (const line of `${forward}\n${restore}\n${hooks}`.split("\n").filter((entry) => entry.includes("RUNONCE_KEY}"))) {
    if (/^\s*!define/u.test(line)) continue
    assert.match(line, /^\s*(?:WriteRegStr|DeleteRegValue) HKCU /u, line.trim())
  }
  // The executor never installs: RecoveryMain ends in Quit.
  const main = code(functionBody("CodevalancheDesktopRecoveryMain"))
  assert.equal(main.filter((line) => line.trim().length > 0).at(-1)?.trim(), "Quit")
  // The NEW executable checks for an interrupted update before anything else.
  const lib = readFileSync(path.join(srcTauri, "src", "lib.rs"), "utf8")
  const defer = lib.indexOf("install_on_quit_liveness::defer_launch_while_installing();")
  const recover = lib.indexOf("install_rollback_recovery::recover_interrupted_update_at_boot();")
  assert.ok(defer > 0 && recover > defer && recover < lib.indexOf("MenuKeymapStore::new"))
})

test("rollback: process command lines stay in installer-process-authority.nsh under the 700-character gate", () => {
  for (const [name, source] of [["installer-rollback.nsh", forward], ["installer-rollback-restore.nsh", restore]] as const) {
    assert.doesNotMatch(code(source).join("\n"), /nsExec::|\bExecWait\b|\bExecShell\b|^\s*Exec\s/mu, name)
  }
  for (const line of processAuthority.split("\n")) {
    if (/nsExec::|ExecWait|ExecShell/u.test(line)) assert.ok(line.length <= 700, `${line.length}: ${line.slice(0, 80)}`)
  }
  assert.match(macroBody(processAuthority, "codevalancheDesktopRemoveUpdateAside _BUDGET _RETURN _REPORT"), /-Mode RemoveUpdateAside/u)
})

function powershell(script: string, mode: string, env: Record<string, string>, extra: string[] = []) {
  return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Mode", mode, ...extra], {
    encoding: "utf8", windowsHide: true, timeout: 120_000, env: { ...process.env, ...env },
  })
}

test("rollback: RemoveUpdateAside deletes exactly .cvprev and .cvfail, past MAX_PATH, without following links", { skip: process.platform !== "win32" }, () => {
  const scratch = mkdtempSync(path.join(process.cwd(), "scratchpad", "installer-aside-"))
  try {
    const root = path.join(scratch, "install")
    const outside = path.join(scratch, "outside")
    mkdirSync(outside, { recursive: true })
    writeFileSync(path.join(outside, "keep.txt"), "outside")
    let deep = path.join(root, ".cvprev", "resources")
    while (deep.length < 320) deep = path.join(deep, "d".repeat(40))
    mkdirSync(deep, { recursive: true })
    const readOnly = path.join(deep, "read-only.bin")
    writeFileSync(readOnly, "x")
    chmodSync(readOnly, 0o444)
    symlinkSync(outside, path.join(root, ".cvprev", "linked"), "junction")
    symlinkSync(outside, path.join(root, ".cvfail"), "junction")
    writeFileSync(path.join(root, "Codevalanche.exe"), "current")
    mkdirSync(path.join(root, "resources"))
    writeFileSync(path.join(root, "resources", "kept.txt"), "current")

    const result = powershell(processAuthorityPs1, "RemoveUpdateAside", {
      CODEVALANCHE_DESKTOP_INSTALL_ROOT: root, CODEVALANCHE_DESKTOP_ASIDE_BUDGET_MS: "0",
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const report = JSON.parse(result.stdout.trim().split(/\r?\n/u).at(-1)!)
    assert.equal(report.complete, true)
    assert.ok(report.removedEntries > 0 && Number.isInteger(report.elapsedMs))
    assert.ok(!existsSync(path.join(root, ".cvprev")))
    assert.throws(() => lstatSync(path.join(root, ".cvfail")), /ENOENT/u)
    assert.equal(readFileSync(path.join(outside, "keep.txt"), "utf8"), "outside", "a link target outside the aside survives")
    assert.equal(readFileSync(path.join(root, "Codevalanche.exe"), "utf8"), "current")
    assert.equal(readFileSync(path.join(root, "resources", "kept.txt"), "utf8"), "current")

    // Nothing to do is success; a missing root is refused (15).
    assert.equal(powershell(processAuthorityPs1, "RemoveUpdateAside", { CODEVALANCHE_DESKTOP_INSTALL_ROOT: root }).status, 0)
    assert.equal(powershell(processAuthorityPs1, "RemoveUpdateAside", { CODEVALANCHE_DESKTOP_INSTALL_ROOT: "" }).status, 15)
    const driveRoot = path.parse(scratch).root
    if (!existsSync(path.join(driveRoot, ".cvprev")) && !existsSync(path.join(driveRoot, ".cvfail"))) {
      assert.equal(powershell(processAuthorityPs1, "RemoveUpdateAside", { CODEVALANCHE_DESKTOP_INSTALL_ROOT: driveRoot }).status, 12)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
