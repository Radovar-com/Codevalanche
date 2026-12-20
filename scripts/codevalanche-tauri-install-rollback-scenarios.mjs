// UPDATE-ROLLBACK scenarios for two rehearsal Tauri NSIS artifacts, A (installed
// first) and B (the update), on throwaway roots under %TEMP%.
//
// Owner decision 2026-10-11: a failed or interrupted update restores the
// previous version automatically and says so. The installer side lives in
// desktop/src-tauri/installer-rollback.nsh (+ -restore.nsh); the boot side in
// desktop/src-tauri/src/commands/authorities/install_rollback_recovery.rs. This
// drives every failure the design names through REAL installers and checks the
// installed result from the outside:
//
//   F1 after-revoke          F2 after-exe-moved     F3 mid-payload
//   F4 POSTINSTALL Verify    F5 registry write      -> exit 3, A restored
//   F6 disk check            -> exit 2, nothing touched, no journal
//   C1 crash after resources moved -> no exe; .cvprev\setup.exe /S /ROLLBACK /R -> A
//   C2 crash in the rollback before the exe -> B's exe boots -> boot check -> A
//   C3 crash as C1, then B again -> recovers first, then installs B, exit 0
//   S1 B over A -> exit 0, A KEPT under .cvprev (with its executor), journal
//      "committed", no .cvfail/RunOnce (W6 item 3: the previous version is kept
//      until the next update, which removes it before it arms)
//   B1 B over A, then two failed starts of B -> the third launch's boot check
//      (update_boot_health.rs) journals boot-failed, records the failure in the
//      profile and starts the executor -> A
//   B2 as B1, but the executor dies after A's exe is back and before
//      "rolled-back" -> A's OWN boot check finishes the restore (build A from
//      the released 0.2.9426 commit to prove a reader that predates W6 item 3)
//
// Faults come from CODEVALANCHE_DESKTOP_INSTALLER_FAULT, which only REHEARSAL
// identity builds compile (the generator refuses the seam on the production
// key). `<install>\.codevalanche-rehearsal-quiet` turns the rollback's relaunch
// and its dialogs into journal lines, so nothing here opens a window and no
// app is relaunched under the real profile.
//
// SAFETY MODEL (on top of the install rehearsal's):
//   * both build receipts must say installIdentity "rehearsal", releaseBindable
//     false, and B's version must be newer than A's;
//   * every root is under the temp directory (a recorded location there is
//     ignored by the next default install) and never inside the real install;
//   * the only processes stopped are the ones this script started, by PID;
//   * the Tauri UNINSTALLER kills every Codevalanche.exe of the user by image
//     name (upstream CheckIfAppIsRunning, still in the uninstall section), so a
//     scenario is uninstalled only while no Codevalanche.exe outside the
//     rehearsal roots runs; otherwise its root is left and reported;
//   * the production uninstall entry, the production RunOnce name and the real
//     install root are fingerprinted before and after; the shared product key
//     HKCU\Software\Codevalanche\Codevalanche (Tauri writes $INSTDIR there for
//     every identity) is reported with its restore command, never rewritten;
//   * the rehearsal RunOnce value (!CodevalancheUpdateRecovery.<rehearsal guid>)
//     is removed at the end if a scenario left it - never any other value.
//
// Usage (phase 2; nothing here runs at import):
//   node scripts/codevalanche-tauri-install-rehearsal.mjs --rollback-scenarios \
//     --installer-a <A.exe> --build-receipt-a <A receipt.json> \
//     --installer-b <B.exe> --build-receipt-b <B receipt.json> \
//     --root %TEMP%\cvrb --evidence <dir> [--scenarios F1,F2,...] --allow-install

import crypto from "node:crypto"
import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { readInstalledIdentity, verifyInstalledIdentity } from "./codevalanche-desktop-install-identity.mjs"
import {
  canonicalCodevalancheDesktopVersion,
  compareCodevalancheDesktopReleaseNumbers,
  parseCodevalancheDesktopVersion,
} from "./codevalanche-desktop-version.mjs"
import {
  CODEVALANCHE_TAURI_INSTALL_REHEARSAL_PRODUCTION_GUID as PRODUCTION_GUID,
  fingerprintTree,
  powershellJson,
  readProcessTree,
  realInstallRoot,
} from "./codevalanche-tauri-install-rehearsal.mjs"
import { CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY } from "./generate-codevalanche-desktop-tauri-nsis-template.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const REHEARSAL_GUID = CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY.uninstallKeyGuid
const RUNONCE_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce"
const RUNONCE_PREFIX = "!CodevalancheUpdateRecovery."
const PRODUCT_KEY = "HKCU\\Software\\Codevalanche\\Codevalanche"
const JOURNAL = ".codevalanche-update.journal"
const QUIET_MARKER = ".codevalanche-rehearsal-quiet"
const ASIDE_REPORT = ".codevalanche-rehearsal-aside.json"
const TRACE = ".codevalanche-install-trace.log"
const LOCK = ".creator-installing.lock"
const EXE = "Codevalanche.exe"
// installer-process-authority.nsh: payload-path-budget.generated.nsh caps $INSTDIR.
const MAX_INSTALL_ROOT = 79

/** fault: the CODEVALANCHE_DESKTOP_INSTALLER_FAULT value B runs with. */
export const CODEVALANCHE_ROLLBACK_SCENARIOS = Object.freeze({
  F1: { kind: "rolled-back", fault: "after-revoke", reason: "fault:after-revoke" },
  F2: { kind: "rolled-back", fault: "after-exe-moved", reason: "fault:after-exe-moved" },
  F3: { kind: "rolled-back", fault: "mid-payload", reason: "fault:mid-payload" },
  F4: { kind: "rolled-back", fault: "postinstall-verify", reason: "postinstall-verify" },
  F5: { kind: "rolled-back", fault: "registry", reason: "registry" },
  F6: { kind: "refused", fault: "disk-space" },
  C1: { kind: "crash-executor", fault: "kill-after-resources-moved" },
  C2: { kind: "crash-boot", fault: "postinstall-verify,kill-rollback-before-exe" },
  C3: { kind: "crash-next-install", fault: "kill-after-resources-moved" },
  S1: { kind: "success", fault: "" },
  B1: { kind: "boot-failure", fault: "" },
  B2: { kind: "boot-failure-interrupted", fault: "kill-rollback-after-exe" },
})

/**
 * What the third launch of a build that failed to start twice appends to the
 * journal (update_boot_health.rs `journal_lines`): the why, the event, and an
 * "armed" for builds released before W6 item 3, which ignore "boot-failed".
 */
export function CODEVALANCHE_BOOT_FAILURE_JOURNAL_LINES(detail) {
  return ["boot-failure=" + detail, "boot-failed", "armed", ""].join("\r\n")
}

// W6 item 3 (update_boot_health.rs): the marker the third launch reads, in the
// profile's user data (`%APPDATA%\creator-desktop`, sidecar.rs).
// Both installers are rehearsal identity (the preflight refuses anything else), and a rehearsal
// build keeps its profile in %APPDATA%\creator-desktop-rehearsal (install_identity.rs). A marker
// planted in creator-desktop was never read: B1 could not fail its boot (28 Nov 2026).
const USER_DATA_DIR_NAME = "creator-desktop-rehearsal"
const BOOT_HEALTH = "update-boot-health.json"
const BOOT_FAILURES = "update-boot-failures.jsonl"

/** The installer's journal, read the way install_rollback_recovery.rs reads it. */
export function parseRollbackJournal(text) {
  const journal = { state: "not-armed", from: "", to: "", mutex: "", reason: "", provider: "", residue: "", last: "", lines: [] }
  for (const raw of String(text).split(/\r?\n/u)) {
    const line = raw.trim()
    if (!line) continue
    journal.lines.push(line)
    journal.last = line
    // "boot-failed" (W6 item 3) reopens a committed attempt the way "armed" does.
    if (line === "armed" || line === "boot-failed") journal.state = "armed"
    else if (line === "committed") journal.state = "committed"
    else if (line === "rolled-back") journal.state = "rolled-back"
    else if (line === "rb-incomplete") journal.state = "incomplete"
    else {
      const at = line.indexOf("=")
      const key = at > 0 ? line.slice(0, at) : ""
      if (["from", "to", "mutex", "reason", "provider", "residue"].includes(key)) journal[key] = line.slice(at + 1)
    }
  }
  return journal
}

export function isNewerVersion(candidate, base) {
  const candidateVersion = canonicalCodevalancheDesktopVersion(candidate)
  const baseVersion = canonicalCodevalancheDesktopVersion(base)
  if (!parseCodevalancheDesktopVersion(candidateVersion) || !parseCodevalancheDesktopVersion(baseVersion)) return false
  return compareCodevalancheDesktopReleaseNumbers(candidateVersion, baseVersion) > 0
}

function sha256File(file) {
  return existsSync(file) ? crypto.createHash("sha256").update(readFileSync(file)).digest("hex") : null
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** process.env without anything an installer chain must not inherit (live bug #35). */
// The installers and the app run with TEMP/TMP beside the scenario roots, not above them: the
// registry-repair helper (installer-registry-repair.ps1) treats any install under %TEMP% as a
// throwaway smoke entry and deletes its uninstall key, which no real install under
// %LOCALAPPDATA% sees. Without this, every rollback scenario read `from=` empty (28 Nov 2026).
let installerTemp = null

function cleanEnv(extra = {}) {
  const env = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.toUpperCase().startsWith("CODEVALANCHE_")) env[name] = value
  }
  const temp = installerTemp ? { TEMP: installerTemp, TMP: installerTemp } : {}
  return { ...env, ...temp, ...extra }
}

function regQueryValue(key, name) {
  const args = name === null ? ["query", key, "/ve"] : ["query", key, "/v", name]
  const result = spawnSync("reg.exe", args, { encoding: "utf8", windowsHide: true, timeout: 15_000 })
  if (result.status !== 0) return { present: false }
  const line = String(result.stdout).split(/\r?\n/u).find((entry) => /\sREG_[A-Z_]+\s/u.test(entry))
  const match = line ? /\sREG_[A-Z_]+\s+(.*)$/u.exec(line) : null
  return { present: true, value: match ? match[1].trim() : "" }
}

function rehearsalRunOnce() {
  return regQueryValue(RUNONCE_KEY, `${RUNONCE_PREFIX}${REHEARSAL_GUID}`)
}

function readEntry(guid) {
  try { return { ok: true, value: readInstalledIdentity(guid) } } catch (error) { return { ok: false, error: error.message } }
}

function readReceipt(file) {
  if (!file || !existsSync(file)) return null
  try { return JSON.parse(readFileSync(file, "utf8")) } catch { return null }
}

/** Every Codevalanche.exe NOT under one of `roots` (read-only). */
function foreignCodevalancheProcesses(roots) {
  const script = "Get-CimInstance Win32_Process -Filter \"Name = 'Codevalanche.exe'\" | "
    + "Select-Object ProcessId,ExecutablePath | ConvertTo-Json -Compress"
  const result = powershellJson(script)
  if (!result.ok) return { ok: false, error: result.error, processes: [] }
  const rows = result.value ? (Array.isArray(result.value) ? result.value : [result.value]) : []
  const lowered = roots.map((root) => `${path.resolve(root).toLowerCase()}\\`)
  const foreign = rows.filter((row) => {
    const exe = String(row.ExecutablePath || "").toLowerCase()
    return !exe || !lowered.some((root) => exe.startsWith(root))
  })
  return { ok: true, processes: foreign.map((row) => ({ pid: row.ProcessId, exe: row.ExecutablePath || null })) }
}

/** PIDs whose image is exactly `exePath` (read-only). */
function processesAt(exePath) {
  const script = `$t=[IO.Path]::GetFullPath($env:CV_RB_TARGET); @(Get-CimInstance Win32_Process | Where-Object { `
    + "$_.ExecutablePath -and [String]::Equals([IO.Path]::GetFullPath($_.ExecutablePath), $t, [StringComparison]::OrdinalIgnoreCase) "
    + "} | ForEach-Object { [int]$_.ProcessId }) | ConvertTo-Json -Compress"
  const result = powershellJson(script, { ...process.env, CV_RB_TARGET: exePath })
  if (!result.ok || result.value === null) return []
  return Array.isArray(result.value) ? result.value : [result.value]
}

/** Stops a tree this script started, by PID, re-enumerating each pass. */
function stopOwnTree(rootPid) {
  for (let pass = 0; pass < 3; pass += 1) {
    const pids = readProcessTree(rootPid).map((row) => Number(row.ProcessId)).filter(Number.isSafeInteger)
    if (pids.length === 0) return { ok: true, passes: pass }
    powershellJson(`foreach ($p in @(${pids.join(",")})) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue }`)
    sleepMs(2000)
  }
  return { ok: readProcessTree(rootPid).length === 0, passes: 3 }
}

function runInstaller(installer, args, env, timeoutMs) {
  const startedAt = Date.now()
  const result = spawnSync(installer, args, { encoding: "utf8", windowsHide: true, timeout: timeoutMs, env })
  return {
    exitCode: result.status,
    signal: result.signal || null,
    durationMs: Date.now() - startedAt,
    error: result.error ? String(result.error.message) : null,
    args,
  }
}

function readJournal(installDir) {
  const file = path.join(installDir, JOURNAL)
  return existsSync(file) ? parseRollbackJournal(readFileSync(file, "utf8")) : null
}

function readTrace(installDir) {
  const file = path.join(installDir, TRACE)
  return existsSync(file) ? readFileSync(file, "utf8").trim().split(/\r?\n/u).slice(-40) : []
}

function asideState(installDir) {
  const list = (name) => (existsSync(path.join(installDir, name)) ? readdirSync(path.join(installDir, name)) : null)
  return { cvprev: list(".cvprev"), cvfail: list(".cvfail") }
}

/** The facts every scenario is judged on. */
function observe(installDir, version) {
  const entry = readEntry(REHEARSAL_GUID)
  return {
    exeSha256: sha256File(path.join(installDir, EXE)),
    nativeHelperSha256: sha256File(path.join(installDir, "codevalanche-agent-process-host.exe")),
    identity: entry.ok
      ? verifyInstalledIdentity(entry.value ? [entry.value] : [], { guid: REHEARSAL_GUID, installDir, version })
      : entry,
    displayVersion: entry.ok ? entry.value?.displayVersion ?? null : null,
    lockPresent: existsSync(path.join(installDir, LOCK)),
    journal: readJournal(installDir),
    aside: asideState(installDir),
    runOnce: rehearsalRunOnce(),
    trace: readTrace(installDir),
    // A restored build that carries this capability shows the rollback notice itself, so the
    // installer stays silent (installer-rollback-restore.nsh); an older one gets the dialog line.
    noticeByApp: existsSync(path.join(installDir, "resources", "build-info", "capabilities", "update-rollback-notice")),
  }
}

/** A restored install: A's executable/native helper bytes and registry version. */
function judgeRestored(observed, a, { executorRan }) {
  const errors = []
  if (observed.exeSha256 !== a.exeSha256) errors.push("executable_is_not_A")
  if (observed.nativeHelperSha256 !== a.nativeHelperSha256) errors.push("native_helper_is_not_A")
  if (!observed.identity.ok) errors.push(`identity:${(observed.identity.errors || [observed.identity.error]).join("+")}`)
  if (observed.lockPresent) errors.push("install_lock_left")
  if (observed.journal?.state !== "rolled-back") errors.push(`journal_state:${observed.journal?.state ?? "absent"}`)
  if (observed.journal && observed.journal.residue !== "") errors.push(`residue:${observed.journal.residue}`)
  if (observed.journal && !observed.noticeByApp && !observed.journal.lines.includes("notice=dialog-suppressed")) errors.push("rollback_notice_not_reached")
  if (observed.journal && observed.noticeByApp && observed.journal.lines.includes("notice=dialog-suppressed")) errors.push("rollback_notice_doubled")
  if (observed.runOnce.present) errors.push("sign_in_recovery_left")
  if (observed.aside.cvfail !== null) errors.push("cvfail_left")
  // The running executor cannot delete its own image; the next installer does.
  const allowedPrev = executorRan ? ["setup.exe"] : []
  if (observed.aside.cvprev !== null && observed.aside.cvprev.some((name) => !allowedPrev.includes(name))) {
    errors.push(`cvprev_left:${observed.aside.cvprev.join("|")}`)
  }
  return errors
}

function waitFor(predicate, timeoutMs, stepMs = 1000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value || Date.now() >= deadline) return value
    sleepMs(stepMs)
  }
}

/**
 * Starts B's executable with APPDATA redirected into the scenario profile and
 * waits for it to exit: its boot check must start the recovery executor and
 * exit before any window. If it keeps running, its own tree is stopped by PID.
 */
function bootIsolated(mainExe, profileDir) {
  const appData = path.join(profileDir, "AppData", "Roaming")
  mkdirSync(appData, { recursive: true })
  const localAppData = path.join(profileDir, "AppData", "Local")
  mkdirSync(localAppData, { recursive: true })
  // Both redirected: if the boot check did NOT exit, nothing the app writes
  // (logs, WebView2 data) may land in the real profile.
  const env = cleanEnv({ APPDATA: appData, LOCALAPPDATA: localAppData })
  const startedAt = Date.now()
  const result = spawnSync(mainExe, [], { cwd: profileDir, env, windowsHide: true, timeout: 60_000, encoding: "utf8" })
  const exitedByItself = !result.error && result.signal === null
  const teardown = exitedByItself ? { ok: true, passes: 0 } : stopOwnTree(result.pid)
  return { exitCode: result.status, exitedByItself, durationMs: Date.now() - startedAt, pid: result.pid, teardown, appData }
}

function installA(context, dirs) {
  const install = runInstaller(context.installerA, ["/S", `/D=${dirs.install}`], cleanEnv(), context.timeoutMs)
  const a = {
    install,
    exeSha256: sha256File(path.join(dirs.install, EXE)),
    nativeHelperSha256: sha256File(path.join(dirs.install, "codevalanche-agent-process-host.exe")),
    identity: observe(dirs.install, context.versionA).identity,
    // A fresh install of A journals itself and arms its own aside; a refused B must leave both as A left them.
    journal: readJournal(dirs.install),
    aside: asideState(dirs.install),
  }
  a.ok = install.exitCode === 0 && Boolean(a.exeSha256) && a.identity.ok
  if (a.ok) writeFileSync(path.join(dirs.install, QUIET_MARKER), "rollback scenarios: journal the relaunch and dialogs\n")
  return a
}

function runB(context, dirs, fault) {
  return runInstaller(
    context.installerB,
    ["/S", `/D=${dirs.install}`],
    cleanEnv(fault ? { CODEVALANCHE_DESKTOP_INSTALLER_FAULT: fault } : {}),
    context.timeoutMs,
  )
}

function runScenario(id, context) {
  const spec = CODEVALANCHE_ROLLBACK_SCENARIOS[id]
  const dirs = { install: path.join(context.root, id, "install"), profile: path.join(context.root, id, "profile") }
  const result = { id, ...spec, dirs, errors: [] }
  if (existsSync(path.join(context.root, id))) {
    result.errors.push("scenario_root_not_fresh")
    return result
  }
  mkdirSync(dirs.install, { recursive: true })
  mkdirSync(dirs.profile, { recursive: true })

  const a = installA(context, dirs)
  result.a = a
  if (!a.ok) {
    result.errors.push("install_A_failed")
    return result
  }

  if (spec.kind === "rolled-back") {
    result.b = runB(context, dirs, spec.fault)
    result.observed = observe(dirs.install, context.versionA)
    if (result.b.exitCode !== 3) result.errors.push(`exit:${result.b.exitCode}`)
    if (result.observed.journal?.reason !== spec.reason) result.errors.push(`reason:${result.observed.journal?.reason}`)
    result.errors.push(...judgeRestored(result.observed, a, { executorRan: false }))
  } else if (spec.kind === "refused") {
    result.b = runB(context, dirs, spec.fault)
    result.observed = observe(dirs.install, context.versionA)
    if (result.b.exitCode !== 2) result.errors.push(`exit:${result.b.exitCode}`)
    if (result.observed.exeSha256 !== a.exeSha256) result.errors.push("executable_touched")
    if (!result.observed.identity.ok) result.errors.push("identity_touched")
    if (JSON.stringify(result.observed.journal) !== JSON.stringify(a.journal)) result.errors.push("journal_written")
    if (JSON.stringify(result.observed.aside) !== JSON.stringify(a.aside)) result.errors.push("aside_created")
    if (result.observed.lockPresent) result.errors.push("gate_acquired")
    if (result.observed.runOnce.present) result.errors.push("sign_in_recovery_armed")
  } else if (spec.kind === "crash-executor" || spec.kind === "crash-next-install") {
    result.b = runB(context, dirs, spec.fault)
    result.crashState = observe(dirs.install, context.versionA)
    // The simulated crash: TerminateProcess(-1, 9) after the resources tree moved.
    if (result.b.exitCode !== 9) result.errors.push(`crash_exit:${result.b.exitCode}`)
    if (result.crashState.exeSha256 !== null) result.errors.push("executable_present_after_crash")
    if (result.crashState.journal?.state !== "armed") result.errors.push(`crash_journal:${result.crashState.journal?.state}`)
    if (!result.crashState.runOnce.present) result.errors.push("sign_in_recovery_not_armed")
    if (spec.kind === "crash-executor") {
      const executor = path.join(dirs.install, ".cvprev", "setup.exe")
      result.executor = existsSync(executor)
        ? runInstaller(executor, ["/S", "/ROLLBACK", "/R"], cleanEnv(), context.timeoutMs)
        : { exitCode: null, error: "executor_missing" }
      result.observed = observe(dirs.install, context.versionA)
      if (result.executor.exitCode !== 3) result.errors.push(`executor_exit:${result.executor.exitCode}`)
      result.errors.push(...judgeRestored(result.observed, a, { executorRan: true }))
    } else {
      result.bAgain = runB(context, dirs, "")
      result.observed = observe(dirs.install, context.versionB)
      if (result.bAgain.exitCode !== 0) result.errors.push(`second_exit:${result.bAgain.exitCode}`)
      if (!result.observed.identity.ok) result.errors.push("identity_is_not_B")
      if (result.observed.journal && result.observed.journal.state !== "committed") {
        result.errors.push(`journal_state:${result.observed.journal.state}`)
      }
      // W6 item 3: the recovered A is the version this success keeps aside.
      if (result.observed.aside.cvfail !== null) result.errors.push("aside_left")
      result.errors.push(...judgePreviousKept(result.observed))
      if (result.observed.lockPresent) result.errors.push("install_lock_left")
      if (result.observed.runOnce.present) result.errors.push("sign_in_recovery_left")
    }
  } else if (spec.kind === "crash-boot") {
    result.b = runB(context, dirs, spec.fault)
    result.crashState = observe(dirs.install, context.versionA)
    if (result.b.exitCode !== 9) result.errors.push(`crash_exit:${result.b.exitCode}`)
    if (!result.crashState.exeSha256 || result.crashState.exeSha256 === a.exeSha256) result.errors.push("crash_state_has_no_new_executable")
    if (result.crashState.journal?.state !== "armed") result.errors.push(`crash_journal:${result.crashState.journal?.state}`)
    if (!result.crashState.journal?.lines.includes("rb=resources")) result.errors.push("crash_before_resources_restored")
    if (result.crashState.journal?.lines.includes("rb=exe")) result.errors.push("crash_after_exe_restored")
    // The NEW executable's boot check finishes the rollback.
    result.boot = bootIsolated(path.join(dirs.install, EXE), dirs.profile)
    if (!result.boot.exitedByItself || result.boot.exitCode !== 0) result.errors.push("boot_check_did_not_exit")
    const executor = path.join(dirs.install, ".cvprev", "setup.exe")
    result.terminal = waitFor(() => {
      const journal = readJournal(dirs.install)
      return journal && ["rolled-back", "incomplete"].includes(journal.state) && processesAt(executor).length === 0
        ? journal.state : null
    }, context.recoveryWaitMs)
    result.observed = observe(dirs.install, context.versionA)
    if (!result.terminal) result.errors.push("recovery_did_not_finish")
    result.errors.push(...judgeRestored(result.observed, a, { executorRan: true }))
  } else if (spec.kind === "success") {
    result.b = runB(context, dirs, "")
    result.observed = observe(dirs.install, context.versionB)
    if (result.b.exitCode !== 0) result.errors.push(`exit:${result.b.exitCode}`)
    if (!result.observed.identity.ok) result.errors.push("identity_is_not_B")
    // W6 item 3: the previous version is KEPT (journal "committed", A under
    // .cvprev with its executor) until the next update removes it before arming.
    if (result.observed.aside.cvfail !== null) result.errors.push("aside_left")
    result.errors.push(...judgePreviousKept(result.observed))
    if (result.observed.lockPresent) result.errors.push("install_lock_left")
    if (result.observed.runOnce.present) result.errors.push("sign_in_recovery_left")
    if (result.observed.trace.length > 0) result.errors.push("trace_left")
    // Measured by the NEXT update now (RecoverPrevious); none is expected here.
    const report = path.join(dirs.install, ASIDE_REPORT)
    result.asideRemoval = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) : null
  } else if (spec.kind === "boot-failure") {
    result.b = runB(context, dirs, "")
    result.installed = observe(dirs.install, context.versionB)
    if (result.b.exitCode !== 0) result.errors.push(`exit:${result.b.exitCode}`)
    result.errors.push(...judgePreviousKept(result.installed))
    // Two starts of B that never reached a healthy Studio, as B itself records them.
    const userData = path.join(dirs.profile, "AppData", "Roaming", USER_DATA_DIR_NAME)
    mkdirSync(userData, { recursive: true })
    writeFileSync(path.join(userData, BOOT_HEALTH), JSON.stringify({
      schema: "codevalanche.update-boot-health@1", version: context.versionB,
      attempt: result.installed.journal?.mutex ?? "", restoredVersion: context.versionA,
      unhealthyStarts: 2, stage: "first-paint", error: "rehearsal_boot_failure", healthy: false,
    }))
    // The third launch: its boot check must start the executor and exit before any window.
    result.boot = bootIsolated(path.join(dirs.install, EXE), dirs.profile)
    if (!result.boot.exitedByItself || result.boot.exitCode !== 0) result.errors.push("boot_check_did_not_exit")
    const executor = path.join(dirs.install, ".cvprev", "setup.exe")
    result.terminal = waitFor(() => {
      const journal = readJournal(dirs.install)
      return journal && ["rolled-back", "incomplete"].includes(journal.state) && processesAt(executor).length === 0
        ? journal.state : null
    }, context.recoveryWaitMs)
    result.observed = observe(dirs.install, context.versionA)
    if (!result.terminal) result.errors.push("recovery_did_not_finish")
    result.errors.push(...judgeRestored(result.observed, a, { executorRan: true }))
    if (!result.observed.journal?.lines.includes("boot-failure=first-paint:rehearsal_boot_failure")) {
      result.errors.push("boot_failure_not_journaled")
    }
    if (!existsSync(path.join(userData, BOOT_FAILURES))) result.errors.push("boot_failure_not_recorded_locally")
  } else if (spec.kind === "boot-failure-interrupted") {
    result.b = runB(context, dirs, "")
    result.installed = observe(dirs.install, context.versionB)
    if (result.b.exitCode !== 0) result.errors.push(`exit:${result.b.exitCode}`)
    result.errors.push(...judgePreviousKept(result.installed))
    // B's third launch, as it journals itself (B1 proves B writes these lines;
    // its executor never inherits CODEVALANCHE_*, so the fault needs this path).
    appendFileSync(path.join(dirs.install, JOURNAL), CODEVALANCHE_BOOT_FAILURE_JOURNAL_LINES("first-paint:rehearsal_interrupted"))
    const executor = path.join(dirs.install, ".cvprev", "setup.exe")
    result.executor = existsSync(executor)
      ? runInstaller(executor, ["/S", "/ROLLBACK", "/R"], cleanEnv({ CODEVALANCHE_DESKTOP_INSTALLER_FAULT: spec.fault }), context.timeoutMs)
      : { exitCode: null, error: "executor_missing" }
    result.crashState = observe(dirs.install, context.versionA)
    if (result.executor.exitCode !== 9) result.errors.push(`crash_exit:${result.executor.exitCode}`)
    if (result.crashState.exeSha256 !== a.exeSha256) result.errors.push("previous_exe_not_back_at_crash")
    if (result.crashState.journal?.state !== "armed") result.errors.push(`crash_journal:${result.crashState.journal?.state}`)
    if (!result.crashState.journal?.lines.includes("rb=exe")) result.errors.push("crash_before_exe_restored")
    // A's own boot check (whatever release A is) must see the attempt unfinished and finish it.
    result.boot = bootIsolated(path.join(dirs.install, EXE), dirs.profile)
    if (!result.boot.exitedByItself || result.boot.exitCode !== 0) result.errors.push("boot_check_did_not_exit")
    result.terminal = waitFor(() => {
      const journal = readJournal(dirs.install)
      return journal && ["rolled-back", "incomplete"].includes(journal.state) && processesAt(executor).length === 0
        ? journal.state : null
    }, context.recoveryWaitMs)
    result.observed = observe(dirs.install, context.versionA)
    if (!result.terminal) result.errors.push("recovery_did_not_finish")
    result.errors.push(...judgeRestored(result.observed, a, { executorRan: true }))
    if (!result.observed.journal?.lines.includes("boot-failure=first-paint:rehearsal_interrupted")) {
      result.errors.push("boot_failure_not_journaled")
    }
  }
  return result
}

/** W6 item 3: after a committed update the previous version stays, whole, beside its executor. */
function judgePreviousKept(observed) {
  const errors = []
  if (observed.journal?.state !== "committed") errors.push(`journal_state:${observed.journal?.state ?? "absent"}`)
  const kept = observed.aside.cvprev ?? []
  for (const name of ["setup.exe", EXE, "resources"]) {
    if (!kept.includes(name)) errors.push(`previous_version_not_kept:${name}`)
  }
  return errors
}

/** Uninstalls a scenario root, unless that would kill a Codevalanche.exe outside the rehearsal. */
function cleanupScenario(result, context) {
  const uninstaller = path.join(result.dirs.install, "uninstall.exe")
  if (!existsSync(uninstaller)) return { ok: false, reason: "uninstaller_missing", left: result.dirs.install }
  const foreign = foreignCodevalancheProcesses([context.root])
  if (!foreign.ok || foreign.processes.length > 0) {
    return {
      ok: false,
      reason: "skipped: the Tauri uninstaller kills every Codevalanche.exe of this user by image name",
      foreign: foreign.processes,
      left: result.dirs.install,
    }
  }
  const run = runInstaller(uninstaller, ["/S"], cleanEnv(), context.timeoutMs)
  // NSIS uninstallers re-launch themselves from %TEMP% and return at once.
  waitFor(() => !existsSync(path.join(result.dirs.install, EXE)), 120_000)
  const left = existsSync(result.dirs.install) ? readdirSync(result.dirs.install) : []
  return { ok: run.exitCode === 0 && !existsSync(path.join(result.dirs.install, EXE)), run, left }
}

export function runCodevalancheTauriInstallRollbackScenarios(options = {}) {
  const report = {
    schema: "codevalanche.desktop.tauri-install-rollback-scenarios@1",
    generatedAt: new Date().toISOString(),
    host: { platform: process.platform, node: process.version },
    ok: false,
    preflight: null,
    scenarios: [],
  }
  const finish = () => {
    report.ok = Boolean(report.preflight?.ok) && report.scenarios.length > 0
      && report.scenarios.every((scenario) => scenario.errors.length === 0)
      && report.containment?.ok === true
    if (options.evidenceDir) {
      mkdirSync(options.evidenceDir, { recursive: true })
      const file = path.join(options.evidenceDir, `tauri-install-rollback-scenarios-${report.generatedAt.replace(/[:.]/gu, "-")}.json`)
      writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, "utf8")
      console.log(`[rollback-scenarios] receipt ${file}`)
    }
    return report
  }

  const ids = String(options.scenarios || Object.keys(CODEVALANCHE_ROLLBACK_SCENARIOS).join(","))
    .split(",").map((id) => id.trim().toUpperCase()).filter(Boolean)
  const root = options.root ? path.resolve(options.root) : null
  const receiptA = readReceipt(options.buildReceiptA)
  const receiptB = readReceipt(options.buildReceiptB)
  const temp = path.resolve(os.tmpdir())
  // Read (never written) only once every cheap refusal has passed.
  let real = null
  report.preflight = (() => {
    if (process.platform !== "win32") return { ok: false, reason: "windows_only" }
    const unknown = ids.filter((id) => !CODEVALANCHE_ROLLBACK_SCENARIOS[id])
    if (ids.length === 0 || unknown.length > 0) return { ok: false, reason: "unknown_scenario", unknown }
    for (const [name, file] of [["installer_a", options.installerA], ["installer_b", options.installerB]]) {
      if (!file || !existsSync(file)) return { ok: false, reason: `${name}_missing` }
    }
    if (!receiptA || !receiptB) return { ok: false, reason: "build_receipts_required" }
    for (const receipt of [receiptA, receiptB]) {
      if (receipt.installIdentity !== "rehearsal") return { ok: false, reason: "artifact_carries_production_install_identity" }
      if (receipt.releaseBindable !== false) return { ok: false, reason: "artifact_claims_release_bindable" }
    }
    if (!isNewerVersion(receiptB.version, receiptA.version)) {
      return { ok: false, reason: "B_is_not_newer_than_A", versionA: receiptA.version, versionB: receiptB.version }
    }
    if (!root) return { ok: false, reason: "root_missing" }
    const underTemp = path.relative(temp, root)
    if (!underTemp || underTemp.startsWith("..") || path.isAbsolute(underTemp)) return { ok: false, reason: "root_not_under_temp", temp }
    real = realInstallRoot()
    if (real) {
      const inside = path.relative(real, root)
      if (inside === "" || (!inside.startsWith("..") && !path.isAbsolute(inside))) return { ok: false, reason: "root_inside_real_install" }
    }
    const longest = Math.max(...ids.map((id) => path.join(root, id, "install").length))
    if (longest > MAX_INSTALL_ROOT) return { ok: false, reason: "install_root_over_budget", longest, budget: MAX_INSTALL_ROOT }
    if (rehearsalRunOnce().present) return { ok: false, reason: "rehearsal_sign_in_recovery_already_present" }
    if (!options.allowInstall) return { ok: false, reason: "install_not_authorized", precondition: "--allow-install" }
    return {
      ok: true,
      versionA: receiptA.version,
      versionB: receiptB.version,
      installerA: { path: path.resolve(options.installerA), sizeBytes: statSync(options.installerA).size, sha256: sha256File(options.installerA) },
      installerB: { path: path.resolve(options.installerB), sizeBytes: statSync(options.installerB).size, sha256: sha256File(options.installerB) },
      root,
      scenarios: ids,
    }
  })()
  console.log(`[rollback-scenarios] preflight: ${report.preflight.ok ? "PASS" : `REFUSED (${report.preflight.reason})`}`)
  if (!report.preflight.ok) return finish()

  const before = {
    productionEntry: readEntry(PRODUCTION_GUID),
    productionRunOnce: regQueryValue(RUNONCE_KEY, `${RUNONCE_PREFIX}${PRODUCTION_GUID}`),
    productKey: regQueryValue(PRODUCT_KEY, null),
    realInstallRoot: fingerprintTree(real),
  }
  const context = {
    root,
    installerA: path.resolve(options.installerA),
    installerB: path.resolve(options.installerB),
    versionA: receiptA.version,
    versionB: receiptB.version,
    timeoutMs: options.installTimeoutMs || 15 * 60_000,
    recoveryWaitMs: options.recoveryWaitMs || 5 * 60_000,
  }
  mkdirSync(root, { recursive: true })
  installerTemp = `${root}-installer-temp`
  mkdirSync(installerTemp, { recursive: true })
  for (const id of ids) {
    console.log(`[rollback-scenarios] ${id}: running`)
    let result
    try {
      result = runScenario(id, context)
    } catch (error) {
      result = { id, errors: [`threw:${error instanceof Error ? error.message : String(error)}`], dirs: { install: path.join(root, id, "install") } }
    }
    result.cleanup = options.keepRoots ? { ok: true, reason: "kept (--keep-roots)" } : cleanupScenario(result, context)
    console.log(`[rollback-scenarios] ${id}: ${result.errors.length === 0 ? "PASS" : `FAIL ${result.errors.join(", ")}`}`)
    report.scenarios.push(result)
  }

  // Only the rehearsal identity's sign-in retry is ever removed.
  const leftRunOnce = rehearsalRunOnce()
  if (leftRunOnce.present) {
    const removed = spawnSync("reg.exe", ["delete", RUNONCE_KEY, "/v", `${RUNONCE_PREFIX}${REHEARSAL_GUID}`, "/f"], {
      encoding: "utf8", windowsHide: true, timeout: 15_000,
    })
    report.rehearsalRunOnceRemoved = { value: leftRunOnce.value, exitCode: removed.status }
  }
  const after = {
    productionEntry: readEntry(PRODUCTION_GUID),
    productionRunOnce: regQueryValue(RUNONCE_KEY, `${RUNONCE_PREFIX}${PRODUCTION_GUID}`),
    productKey: regQueryValue(PRODUCT_KEY, null),
    realInstallRoot: fingerprintTree(real),
  }
  report.containment = {
    productionEntryUnchanged: JSON.stringify(before.productionEntry) === JSON.stringify(after.productionEntry),
    productionRunOnceUntouched: JSON.stringify(before.productionRunOnce) === JSON.stringify(after.productionRunOnce),
    realInstallRootUnchanged: before.realInstallRoot.digest === after.realInstallRoot.digest,
    productKeyBefore: before.productKey,
    productKeyAfter: after.productKey,
    productKeyRestoreCommand: before.productKey.present && before.productKey.value !== after.productKey.value
      ? `reg add "${PRODUCT_KEY}" /ve /t REG_SZ /d "${before.productKey.value}" /f`
      : null,
  }
  report.containment.ok = report.containment.productionEntryUnchanged
    && report.containment.productionRunOnceUntouched
    && report.containment.realInstallRootUnchanged
  if (!options.keepRoots && report.scenarios.every((scenario) => scenario.cleanup?.ok)) {
    rmSync(root, { recursive: true, force: true })
    rmSync(installerTemp, { recursive: true, force: true })
  }
  return finish()
}
