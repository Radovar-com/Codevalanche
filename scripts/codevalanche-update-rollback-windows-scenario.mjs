// P31 (execuție 36): the update and the return to the previous version, on the REAL Windows builds of
// two installers, on an isolated install folder and an isolated profile. Nothing is installed:
// both installers are unpacked with 7-Zip (the rule for real-app probes), and the folder a committed
// update leaves behind is laid out exactly as installer-rollback.nsh leaves it:
//   <install>\                  the new build's payload (B)
//   <install>\.cvprev\          the previous build's payload (A) + the recovery executor setup.exe
//   <install>\.codevalanche-update.journal   from=A, to=B, mutex=…, armed, moved…, writing, committed
//
// Scenarios (each on its own install folder and profile):
//   N  normal start after the update: B starts, its start watch is armed, it keeps running
//   F  provoked failure after the update: B dies twice before a healthy Studio, the third launch of B
//      journals boot-failed, records the failure in the profile and starts .cvprev\setup.exe
//      /S /ROLLBACK /R; then A starts from the same folder on the same profile and keeps running,
//      the profile files written before the rollback are all still there, and A itself reads every
//      project, conversation, message, draft and setting back by id, equal to a list kept outside the
//      profile (codevalanche-update-rollback-profile.mjs). Without such a list F is "neverificat", not
//      green. P32, reported on its own line: work that had ended does not start again.
//
// WHY THE EXECUTOR IS A STAND-IN. The production executor is a copy of the production installer: its
// rollback writes DisplayVersion into the owner's real uninstall entry and relaunches the restored app
// through Explorer, i.e. on the owner's REAL profile. Neither may happen in a probe. The stand-in
// (compiled here from STUB_EXECUTOR_SOURCE) records exactly how the new build started it, then restores
// the payload in the installer's order (everything, the executable last) and journals the same terminal
// lines. The installer half of the rollback is covered by the rehearsal scenarios F1–C3/B1/B2
// (codevalanche-tauri-install-rollback-scenarios.mjs), which need rehearsal-identity builds.
//
// SAFETY. The run refuses to start when any Codevalanche.exe outside the probe root runs (the single
// instance lock is per install identity, a launch would be handed to the owner's app) or when the
// real-window lock is held; it fingerprints the owner's uninstall entry, RunOnce key, product key and
// profile folder before and after and fails when any changed. The app gets APPDATA, LOCALAPPDATA,
// USERPROFILE, TEMP inside the run root and none of the agent's variables. Only test-mode readers
// in Windows Sandbox retain the disposable guest's USERPROFILE for WebView2. Windows are opened on a
// separate desktop (teste/stacheta/lansator-desktop.ps1).
//
// Usage:
//   node scripts/codevalanche-update-rollback-windows-scenario.mjs --run \
//     --old E:\work\packages\1.1.78.1\<A>.exe --new E:\work\packages\1.1.78.2\<B>.exe \
//     --root E:\work\fixtures\36-d-actualizare [--scenarios N,F]
//     with one source of data for F: --seed (A makes the profile through its own routes), or
//     --profile-generator <script>, or --profile <folder> --expected <list.json outside that folder>
// Exit 0 = every scenario green. Receipt: <root>\run-<stamp>\CHITANTA.json and CHITANTA.md.

import crypto from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { getEnvironment } from "../lib/config/environment.ts"
import { assertExternalAnswers, checkedBaseline, checkGuestSettings, expectedListProblem, prepareGuestProfile, profileVerdict, readProfileWithBuild, readRunJournal, restartedWork, seedProfileWithBuild, takeReceipt } from "./codevalanche-update-rollback-profile.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
export const JOURNAL = ".codevalanche-update.journal"
export const ASIDE = ".cvprev"
export const EXECUTOR = "setup.exe"
export const EXECUTOR_RECORD = ".probe-executor-ran.json"
export const BOOT_HEALTH = "update-boot-health.json"
export const BOOT_FAILURES = "update-boot-failures.jsonl"
export const QUIET_MARKER = ".codevalanche-rehearsal-quiet"
export const REHEARSAL_USER_DATA = "creator-desktop-rehearsal"
/** The rehearsal identity's own Apps & Features key (never the product's ea2317f8-… key). */
export const REHEARSAL_UNINSTALL_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\c0de0000-0000-4000-8000-rehearsal0c0`

/** Reads one value of the rehearsal uninstall key from `reg query` output; null when absent. */
export function rehearsalUninstallString(regQueryOutput) {
  const match = /^\s*UninstallString\s+REG_\w+\s+(.+?)\s*$/mu.exec(String(regQueryOutput ?? ""))
  return match ? match[1].replace(/^"|"$/gu, "") : null
}

/**
 * Each rehearsal scenario starts from no rehearsal install: an earlier scenario's install (same
 * rehearsal key, newer version) would make the next "install A" a refused downgrade. Removed only
 * through the rehearsal identity's own uninstaller, found under its own key.
 */
function clearRehearsalInstall(note) {
  const query = spawnSync("reg.exe", ["query", REHEARSAL_UNINSTALL_KEY, "/v", "UninstallString"], { encoding: "utf8", windowsHide: true })
  const uninstaller = query.status === 0 ? rehearsalUninstallString(query.stdout) : null
  if (!uninstaller) return
  if (!/\\uninstall\.exe$/iu.test(uninstaller) || !existsSync(uninstaller)) throw new Error(`unexpected rehearsal uninstaller: ${uninstaller}`)
  const result = spawnSync(uninstaller, ["/S", `_?=${path.dirname(uninstaller)}`], { windowsHide: true, timeout: 300_000 })
  note(`removed the previous rehearsal install (${path.dirname(uninstaller)}): exit ${result.status}`)
  if (spawnSync("reg.exe", ["query", REHEARSAL_UNINSTALL_KEY], { windowsHide: true }).status === 0) throw new Error("the rehearsal uninstall key is still there")
}

/**
 * The real recovery program leaves no record of its own: its journal lines after the last
 * boot-failed are the record (the installer writes the journal with CRLF line ends).
 */
export function realExecutorRun(journalText) {
  const lines = String(journalText).split(/\r?\n/u)
  const after = lines.slice(lines.lastIndexOf("boot-failed") + 1)
  return lines.includes("boot-failed") && after.includes("rb=begin") && after.includes("rolled-back")
    ? { args: "/S /ROLLBACK /R", source: "journal" }
    : null
}

const PRODUCTION_UNINSTALL = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ea2317f8-f722-5812-9850-4dffeedd924d"
const RUNONCE = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce"
const PRODUCT_KEY = "HKCU\\Software\\Codevalanche\\Codevalanche"
const LOCK = path.join(process.env.LOCALAPPDATA || "", "codevalanche-ui-probe.lock")
const SEVEN_ZIP = "C:\\Program Files\\7-Zip\\7z.exe"
/** The payload items installer-rollback.nsh moves aside, in its order; the executable last. */
export const PAYLOAD_ORDER = ["resources", "uninstall.exe", "THIRD-PARTY-NOTICES.txt", "codevalanche-agent-process-host.exe", "codevalanche-claude-permission-bridge.exe", "Codevalanche.exe"]

/** `1.1.78.2` (file version) -> `1.1.78+2` (what the installer journals); `1.1.78.0` -> `1.1.78`. */
export function journalVersion(fileVersion) {
  const parts = String(fileVersion).trim().split(".")
  if (parts.length !== 4 || parts.some((part) => !/^\d+$/u.test(part))) throw new Error(`not a four-part file version: ${fileVersion}`)
  return parts[3] === "0" ? parts.slice(0, 3).join(".") : `${parts.slice(0, 3).join(".")}+${parts[3]}`
}

/** The journal a committed update leaves (installer-rollback.nsh, CodevalancheDesktopArm … Commit). */
export function committedJournal({ from, to, mutex, items = PAYLOAD_ORDER }) {
  if (!from || !to || !mutex) throw new Error("a committed journal needs from, to and mutex")
  const lines = [`from=${from}`, `to=${to}`, `mutex=${mutex}`, "armed", "provider=absent", "revoked"]
  for (const item of items) lines.push(`moving=${item}`, `moved=${item}`)
  lines.push("writing", "committed")
  return lines.join("\r\n") + "\r\n"
}

/** The journal as install_rollback_recovery.rs reads it (state + keys). */
export function readJournal(text) {
  const journal = { state: "not-armed", from: "", to: "", mutex: "", bootFailure: "", reason: "", lines: [] }
  for (const raw of String(text).split(/\r?\n/u)) {
    const line = raw.trim()
    if (!line) continue
    journal.lines.push(line)
    if (line === "armed" || line === "boot-failed") journal.state = "armed"
    else if (line === "committed") journal.state = "committed"
    else if (line === "rolled-back") journal.state = "rolled-back"
    else if (line === "rb-incomplete") journal.state = "incomplete"
    else {
      const at = line.indexOf("=")
      const key = at > 0 ? line.slice(0, at) : ""
      const value = line.slice(at + 1)
      if (key === "boot-failure") journal.bootFailure = value
      else if (["from", "to", "mutex", "reason"].includes(key)) journal[key] = value
    }
  }
  return journal
}

/** A run root must be a dedicated folder: never the owner's install, profile or temp. */
export function assertIsolatedRoot(root, env = getEnvironment()) {
  // The names are Windows paths whatever host reads them.
  const { resolve, sep } = path.win32
  const resolved = resolve(root).toLowerCase()
  const forbidden = [env.APPDATA, env.LOCALAPPDATA, env.TEMP, env.USERPROFILE]
    .filter(Boolean)
    .map((dir) => resolve(dir).toLowerCase())
  for (const dir of forbidden) {
    if (resolved === dir || dir.startsWith(resolved + sep) || resolved.startsWith(dir + sep)) {
      throw new Error(`the probe root must not be inside or above ${dir}`)
    }
  }
  if (/creator-desktop|creator desktop|programs\\codevalanche/u.test(resolved)) throw new Error("the probe root names the real app")
  return resolve(root)
}

/** What the scenario F verdict needs, from what the run observed. */
export function verdictFailure(observed) {
  const problems = []
  if (observed.unhealthyStartsBeforeThird !== 2) problems.push(`two failed starts were counted (${observed.unhealthyStartsBeforeThird})`)
  if (!observed.thirdLaunchExitedByItself) problems.push("the third launch of the new build left by itself")
  if (!observed.executor || observed.executor.args !== "/S /ROLLBACK /R") problems.push(`the executor was started as /S /ROLLBACK /R (${observed.executor?.args ?? "not started"})`)
  if (!/^boot-failed$/mu.test(observed.journalText ?? "") || !observed.bootFailure) problems.push("the journal says boot-failed and why")
  if (!observed.failureRecorded) problems.push("the failure is recorded in the profile")
  if (observed.installedVersionAfter !== observed.oldVersion) problems.push(`the previous version is back (${observed.installedVersionAfter})`)
  if (!observed.oldStartedAndStayed) problems.push("the previous version starts and keeps running")
  if (observed.profileFilesLost.length) problems.push(`profile files lost: ${observed.profileFilesLost.join(", ")}`)
  if (observed.profile?.state !== "kept" || observed.profile.problems?.length) {
    problems.push(...(observed.profile?.problems?.length ? observed.profile.problems : ["profile unverified: it was not checked"]))
  }
  if (observed.finishedWork?.restarted?.length) problems.push(`P32: finished work started again: ${observed.finishedWork.restarted.join(", ")}`)
  return { ok: problems.length === 0, problems }
}

/** The stand-in recovery executor (see the header): C#, compiled by Windows PowerShell's Add-Type. */
export const STUB_EXECUTOR_SOURCE = String.raw`
using System; using System.IO; using System.Linq; using System.Threading;
public static class ProbeExecutor {
  static readonly string[] Order = { "resources", "uninstall.exe", "THIRD-PARTY-NOTICES.txt", "codevalanche-agent-process-host.exe", "codevalanche-claude-permission-bridge.exe", "Codevalanche.exe" };
  static void Journal(string dir, string line) { File.AppendAllText(Path.Combine(dir, ".codevalanche-update.journal"), line + "\r\n"); }
  static bool Move(string from, string to) {
    for (int i = 0; i < 300; i++) {
      try { if (Directory.Exists(from)) Directory.Move(from, to); else File.Move(from, to); return true; } catch (IOException) { Thread.Sleep(100); } catch (UnauthorizedAccessException) { Thread.Sleep(100); }
    }
    return false;
  }
  public static int Main(string[] args) {
    string exeDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
    string install = Directory.GetParent(exeDir).FullName;
    string record = "{\"args\":\"" + string.Join(" ", args) + "\",\"cwd\":\"" + Environment.CurrentDirectory.Replace("\\", "\\\\") + "\",\"appdata\":\"" + (Environment.GetEnvironmentVariable("APPDATA") ?? "").Replace("\\", "\\\\") + "\",\"at\":\"" + DateTime.UtcNow.ToString("o") + "\"}";
    File.WriteAllText(Path.Combine(install, ".probe-executor-ran.json"), record);
    Journal(install, "rb=begin");
    string fail = Path.Combine(install, ".cvfail");
    Directory.CreateDirectory(fail);
    foreach (string item in Order) {
      string aside = Path.Combine(exeDir, item), current = Path.Combine(install, item);
      if (!File.Exists(aside) && !Directory.Exists(aside)) continue;
      if ((File.Exists(current) || Directory.Exists(current)) && !Move(current, Path.Combine(fail, item))) { Journal(install, "reason=probe;restore:" + item); Journal(install, "rb-incomplete"); return 4; }
      if (!Move(aside, current)) { Journal(install, "reason=probe;restore:" + item); Journal(install, "rb-incomplete"); return 4; }
      Journal(install, "rb=" + item);
    }
    string reason = File.ReadAllLines(Path.Combine(install, ".codevalanche-update.journal")).Where(l => l.StartsWith("boot-failure=")).Select(l => "boot-failed:" + l.Substring(13)).LastOrDefault() ?? "interrupted";
    Journal(install, "reason=" + reason); Journal(install, "provider=absent"); Journal(install, "residue="); Journal(install, "rolled-back");
    return 3;
  }
}
`

// ----- the run (Windows only, nothing below executes at import) -------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const AGENT_ENV = /^(?:CLAUDE|ANTHROPIC_|CODEX_|OPENAI_|CREATOR_DESKTOP_|CODEVALANCHE_|MCP_|NODE_OPTIONS$|STACHETA_)/iu

function powershell(script) {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 120_000 })
  if (result.status !== 0) throw new Error(`powershell failed: ${(result.stderr || result.stdout).trim().slice(0, 600)}`)
  return result.stdout.trim()
}

function fileVersion(exe) {
  return powershell(`$i=[Diagnostics.FileVersionInfo]::GetVersionInfo('${exe.replace(/'/gu, "''")}'); "$($i.FileMajorPart).$($i.FileMinorPart).$($i.FileBuildPart).$($i.FilePrivatePart)"`)
}

function regExport(key) {
  const result = spawnSync("reg.exe", ["query", key, "/s"], { encoding: "utf8", windowsHide: true })
  return result.status === 0 ? result.stdout.replace(/\r\n/gu, "\n").trim() : `<absent:${result.status}>`
}

function treeFingerprint(dir) {
  if (!existsSync(dir)) return "<absent>"
  const hash = crypto.createHash("sha256")
  const walk = (current, depth) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) { if (depth < 1) walk(full, depth + 1) } else { const s = statSync(full); hash.update(`${full}|${s.size}|${s.mtimeMs}\n`) }
    }
  }
  walk(dir, 0)
  return hash.digest("hex")
}

/** What must not change on the reference system. */
function ownerFingerprint() {
  return {
    uninstall: regExport(PRODUCTION_UNINSTALL),
    runOnce: regExport(RUNONCE),
    productKey: regExport(PRODUCT_KEY),
    profile: treeFingerprint(path.join(getEnvironment().APPDATA ?? "", "creator-desktop")),
    // The rehearsal identity's profile under the REAL %APPDATA%: the probe isolates APPDATA, so it must not move.
    rehearsalProfile: treeFingerprint(path.join(getEnvironment().APPDATA ?? "", REHEARSAL_USER_DATA)),
  }
}

/**
 * What of the reference system changed. In a rehearsal run the owner's own app may stay open (own
 * single-instance identity), and then it writes its own profile: that key is reported as not comparable
 * instead of as touched. Every other key (registry, RunOnce, product key, the real-APPDATA rehearsal
 * profile) must stay identical.
 */
export function ownerChanges(before, after, { ownerAppRunning = false } = {}) {
  const differing = Object.keys(before).filter((key) => before[key] !== after[key])
  const notComparable = ownerAppRunning ? differing.filter((key) => key === "profile") : []
  return { changed: differing.filter((key) => !notComparable.includes(key)), notComparable }
}

function foreignCodevalancheProcesses(root) {
  const out = powershell("Get-CimInstance Win32_Process -Filter \"Name='Codevalanche.exe'\" | ForEach-Object { \"$($_.ProcessId)|$($_.ExecutablePath)\" }")
  return out.split(/\r?\n/u).filter(Boolean).map((line) => { const [pid, exe] = line.split("|"); return { pid: Number(pid), exe: exe ?? "" } })
    .filter((proc) => !proc.exe.toLowerCase().startsWith(root.toLowerCase()))
}

function unpack(installer, dest) {
  if (existsSync(path.join(dest, "$R8", "Codevalanche.exe"))) return path.join(dest, "$R8")
  mkdirSync(dest, { recursive: true })
  const result = spawnSync(SEVEN_ZIP, ["x", "-y", `-o${dest}`, installer], { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`7-Zip could not unpack ${installer}`)
  const payload = path.join(dest, "$R8")
  if (!existsSync(path.join(payload, "Codevalanche.exe"))) throw new Error(`${installer} has no payload at $R8`)
  return payload
}

function compileExecutor(target) {
  const source = target + ".cs"
  writeFileSync(source, STUB_EXECUTOR_SOURCE)
  powershell(`Add-Type -TypeDefinition ([IO.File]::ReadAllText('${source}')) -OutputAssembly '${target}' -OutputType ConsoleApplication -ReferencedAssemblies System.Core`)
  rmSync(source)
}

function layout(runDir, payloadOld, payloadNew, versions, executorBinary) {
  const install = path.join(runDir, "install")
  mkdirSync(install, { recursive: true })
  cpSync(payloadOld, path.join(install, ASIDE), { recursive: true })
  cpSync(payloadNew, install, { recursive: true })
  cpSync(executorBinary, path.join(install, ASIDE, EXECUTOR))
  const mutex = `Local\\Codevalanche.Installer.probe-d36.${Date.now()}`
  writeFileSync(path.join(install, JOURNAL), committedJournal({ from: versions.old, to: versions.new, mutex }))
  const home = path.join(runDir, "home")
  const env = {}
  for (const [name, value] of Object.entries(getEnvironment())) if (!AGENT_ENV.test(name)) env[name] = value
  Object.assign(env, {
    APPDATA: path.join(home, "Roaming"), LOCALAPPDATA: path.join(home, "Local"), USERPROFILE: home, HOME: home,
    TEMP: path.join(home, "Temp"), TMP: path.join(home, "Temp"),
  })
  for (const dir of [env.APPDATA, env.LOCALAPPDATA, env.TEMP]) mkdirSync(dir, { recursive: true })
  return { install, env, userData: path.join(env.APPDATA, "creator-desktop"), exe: path.join(install, "Codevalanche.exe") }
}

/** The isolated environment every process of a run gets. */
function isolatedEnv(runDir) {
  const home = path.join(runDir, "home")
  const env = {}
  for (const [name, value] of Object.entries(getEnvironment())) if (!AGENT_ENV.test(name)) env[name] = value
  Object.assign(env, {
    APPDATA: path.join(home, "Roaming"), LOCALAPPDATA: path.join(home, "Local"), USERPROFILE: home, HOME: home,
    TEMP: path.join(home, "Temp"), TMP: path.join(home, "Temp"),
  })
  for (const dir of [env.APPDATA, env.LOCALAPPDATA, env.TEMP]) mkdirSync(dir, { recursive: true })
  return env
}

/**
 * P31 T4: the folder is made by the REAL installers of the rehearsal identity (own uninstall key,
 * own profile folder, own single-instance lock, quiet marker): A installs, B updates over it, and
 * B's own copy in .cvprev\setup.exe is the recovery executor the new build starts.
 */
function layoutByInstallers(runDir, installers, note) {
  const install = path.join(runDir, "install")
  mkdirSync(runDir, { recursive: true })
  const env = isolatedEnv(runDir)
  clearRehearsalInstall(note)
  const runInstaller = (installer, label) => {
    const t0 = Date.now()
    const result = spawnSync(installer, ["/S", `/D=${install}`], { env, windowsHide: true, timeout: 600_000 })
    note(`${label} installer exit ${result.status} in ${Math.round((Date.now() - t0) / 1000)} s`)
    if (result.status !== 0) throw new Error(`${label} installer exit ${result.status}`)
  }
  runInstaller(installers.old, "A (install)")
  writeFileSync(path.join(install, QUIET_MARKER), "probe-d36\n")
  runInstaller(installers.new, "B (update over A)")
  const journal = readJournal(readFileSync(path.join(install, JOURNAL), "utf8"))
  if (journal.state !== "committed" || !existsSync(path.join(install, ASIDE, EXECUTOR))) {
    throw new Error(`the update did not leave a committed journal with its executor (${journal.state})`)
  }
  return { install, env, userData: path.join(env.APPDATA, REHEARSAL_USER_DATA), exe: path.join(install, "Codevalanche.exe"), realExecutor: true }
}

/** Starts the exe on a separate desktop; resolves with { pid, exited() }. */
async function launch(exe, env, note, args = " ") {
  const launcher = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(repoRoot, "teste", "stacheta", "lansator-desktop.ps1"), "-Exe", exe, "-Argumente", args, "-Desktop", "CodevalancheProbaD36"],
    { cwd: path.dirname(exe), windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...env, STACHETA_PSMODULEPATH: env.PSModulePath ?? "<lipsa>" } })
  let output = ""
  let pid = 0
  // The app and WebView inherit this pipe. Drain it even when the probe does not need diagnostics.
  launcher.stderr.resume()
  launcher.stdout.on("data", (chunk) => { output += String(chunk); const match = /PID (\d+)/u.exec(output); if (match) pid = Number(match[1]) })
  for (const end = Date.now() + 20_000; Date.now() < end && !pid && launcher.exitCode === null;) await sleep(25)
  if (!pid) throw new Error(`the launcher did not start ${exe}: ${output.slice(-300)}`)
  note(`started ${path.basename(path.dirname(path.dirname(exe)))}/${path.basename(exe)} pid ${pid}`)
  return { pid, launcher, exited: () => launcher.exitCode !== null }
}

function killTree(pid) {
  spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true })
}

function readHealth(userData) {
  try { return JSON.parse(readFileSync(path.join(userData, BOOT_HEALTH), "utf8")) } catch { return null }
}

async function waitFor(predicate, ms, step = 100) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await predicate()) return true; await sleep(step) }
  return Boolean(await predicate())
}

function profileFiles(userData) {
  const files = []
  const walk = (dir) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const rel = path.relative(userData, full)
      if (/^(webview2|logs?|crash|Crashpad)\b/iu.test(rel)) continue
      if (entry.isDirectory()) walk(full)
      else files.push(rel)
    }
  }
  walk(userData)
  return files.sort()
}

function prepare(ctx, id) {
  const dir = path.join(ctx.runDir, id)
  return ctx.rehearsal ? layoutByInstallers(dir, ctx.installers, ctx.note) : layout(dir, ctx.payloadOld, ctx.payloadNew, ctx.versions, ctx.executor)
}

async function scenarioNormal(ctx) {
  const run = prepare(ctx, "N")
  prepareGuestProfile(run.userData)
  const t0 = Date.now()
  const app = await launch(run.exe, run.env, ctx.note)
  const watched = await waitFor(() => readHealth(run.userData)?.unhealthyStarts === 1, 30_000)
  const health = readHealth(run.userData)
  await sleep(15_000)
  const alive = !app.exited()
  killTree(app.pid)
  checkGuestSettings(JSON.parse(readFileSync(path.join(run.userData, "settings.json"), "utf8")))
  const journal = readJournal(readFileSync(path.join(run.install, JOURNAL), "utf8"))
  const observed = { watched, health, aliveAfter15s: alive, journalState: journal.state, installedVersion: fileVersion(run.exe), seconds: Math.round((Date.now() - t0) / 1000) }
  const ok = watched && alive && journal.state === "committed" && observed.installedVersion === ctx.fileVersions.new
  return { id: "N", what: "pornirea normală după actualizare", ok, observed }
}

function inSandboxBench(runDir) {
  if (process.platform !== "win32" || path.resolve(repoRoot).toLowerCase() !== "c:\\v\\repo"
    || !/^C:\\v\\f\\run-\d{8}T\d{6}$/iu.test(runDir)
    || !existsSync("C:/in/case.json") || !existsSync("C:/out/worker-started")) return false
  const command = [
    "$identity = [Security.Principal.WindowsIdentity]::GetCurrent()",
    "$profile = [Environment]::GetFolderPath('UserProfile')",
    "if ($identity.Name -ine ([Environment]::MachineName + '\\WDAGUtilityAccount')) { exit 1 }",
    "if ($profile -ine 'C:\\Users\\WDAGUtilityAccount') { exit 1 }",
    "if ([Environment]::GetFolderPath('ApplicationData') -ine ($profile + '\\AppData\\Roaming')) { exit 1 }",
    "exit 0",
  ].join("; ")
  const shell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
  return spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, timeout: 10_000 }).status === 0
}

/** WebView2 in Windows Sandbox does not expose the test port with a relocated USERPROFILE. */
export function readerEnvironment(isolated, system, sandboxConfirmed) {
  const guest = "C:\\Users\\WDAGUtilityAccount"
  if (sandboxConfirmed !== true || system.USERNAME !== "WDAGUtilityAccount" || system.USERPROFILE !== guest
    || system.LOCALAPPDATA !== guest + "\\AppData\\Local") return isolated
  return { ...isolated, USERPROFILE: guest }
}

/** Catch even transient losses, including a file recreated when the old build reopens. */
export function missingProfileFiles(...snapshots) {
  const missing = new Set()
  for (let index = 1; index < snapshots.length; index++) {
    const next = new Set(snapshots[index])
    for (const file of snapshots[index - 1]) {
      if (file !== BOOT_HEALTH && !next.has(file)) missing.add(file)
    }
  }
  return [...missing]
}

async function scenarioFailure(ctx) {
  const run = prepare(ctx, "F")
  const answers = path.join(ctx.runDir, "F", "asteptat.json")
  const builds = {
    seedDataOnly: ctx.seed,
    env: readerEnvironment(run.env, getEnvironment(), inSandboxBench(ctx.runDir)),
    start: (exe, env, args) => launch(exe, env, ctx.note, args),
    stop: async (app) => { killTree(app.pid); await waitFor(() => app.exited(), 10_000) },
  }
  let expected = null
  if (ctx.seed) {
    expected = await seedProfileWithBuild({ ...builds, exe: path.join(ctx.payloadOld, "Codevalanche.exe"), userData: run.userData, workDir: path.join(ctx.runDir, "F", "pus") })
    ctx.note(`the previous version made the profile and read it back: ${Object.keys(expected.conversations).length} conversations`)
  } else if (ctx.profileGenerator) {
    // C's synthetic profile, generated where the app reads it (its manifest keeps an absolute rootDir).
    powershell(`& '${ctx.profileGenerator}' -Iesire '${run.userData}'`)
    expected = takeReceipt(run.userData, path.join(ctx.runDir, "F", "profil-sintetic.json"))
    const first = await readProfileWithBuild({ ...builds, exe: path.join(ctx.payloadOld, "Codevalanche.exe"), userData: run.userData, workDir: path.join(ctx.runDir, "F", "initial") })
    // The generator does not change settings. Snapshot defaults and reserved rows only.
    expected = checkedBaseline({ ...expected, settings: first.settings }, first)
    ctx.note(`synthetic profile generated in ${run.userData}`)
  } else if (ctx.profile) {
    cpSync(ctx.profile, run.userData, { recursive: true })
    expected = ctx.expected
    if (!expectedListProblem(expected)) {
      const first = await readProfileWithBuild({ ...builds, exe: path.join(ctx.payloadOld, "Codevalanche.exe"), userData: run.userData, workDir: path.join(ctx.runDir, "F", "initial") })
      const initial = profileVerdict({ expected, actual: first })
      if (initial.state !== "kept") throw new Error(initial.problems.join("; "))
    }
  }
  // Kept for the reader of the receipt, beside the profile and never inside it.
  if (expected) writeFileSync(answers, JSON.stringify(expected, null, 1))
  if (ctx.seed) {
    // Initialize the ordinary profile in place before B sees it. Neither the journal nor
    // its path-bound writer moves between this launch, the failures and the rollback.
    const exe = path.join(ctx.payloadOld, "Codevalanche.exe")
    const reference = await launch(exe, run.env, ctx.note)
    await sleep(20_000)
    if (reference.exited()) throw new Error("the reference app closed unexpectedly")
    killTree(reference.pid)
    if (!await waitFor(() => reference.exited(), 10_000)) throw new Error("the reference app did not stop")
    const first = await readProfileWithBuild({ ...builds, exe, userData: run.userData, workDir: path.join(ctx.runDir, "F", "firstRead") })
    const initial = profileVerdict({ expected, actual: first })
    if (initial.state !== "kept") throw new Error(initial.problems.join("; "))
    ctx.note("the previous version started on the ordinary profile and its data matched before the update")
  }
  const initialFiles = profileFiles(run.userData)
  const runsBefore = readRunJournal(run.userData)
  const t0 = Date.now()
  // Two starts of the new build that die before a healthy Studio (a crash, as far as the build can tell).
  for (let start = 1; start <= 2; start += 1) {
    const app = await launch(run.exe, run.env, ctx.note)
    const counted = await waitFor(() => readHealth(run.userData)?.unhealthyStarts === start, 30_000, 20)
    killTree(app.pid)
    await waitFor(() => app.exited(), 10_000)
    ctx.note(`failed start ${start}: counted=${counted} stage=${readHealth(run.userData)?.stage}`)
  }
  const before = profileFiles(run.userData)
  const unhealthyStartsBeforeThird = readHealth(run.userData)?.unhealthyStarts ?? null
  const third = await launch(run.exe, run.env, ctx.note)
  const thirdLaunchExitedByItself = await waitFor(() => third.exited(), 30_000)
  if (!thirdLaunchExitedByItself) killTree(third.pid)
  const recordPath = path.join(run.install, EXECUTOR_RECORD)
  await waitFor(() => (run.realExecutor || existsSync(recordPath)) && readJournal(readFileSync(path.join(run.install, JOURNAL), "utf8")).state === "rolled-back", 60_000)
  const journalText = readFileSync(path.join(run.install, JOURNAL), "utf8")
  // The real executor leaves no record of its own: its journal lines after boot-failed are the record,
  // and its arguments are fixed by install_rollback_recovery.rs (pinned by the native tests).
  const executor = run.realExecutor
    ? realExecutorRun(journalText)
    : (existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, "utf8")) : null)
  const journal = readJournal(journalText)
  const installedVersionAfter = existsSync(run.exe) ? fileVersion(run.exe) : "<missing>"
  const restoredFiles = profileFiles(run.userData)
  const rolledBackAt = Date.now()
  // The previous build starts from the same folder on the same profile and rereads it.
  const old = await launch(run.exe, run.env, ctx.note)
  await sleep(20_000)
  const oldStartedAndStayed = !old.exited()
  killTree(old.pid)
  await waitFor(() => old.exited(), 10_000)
  const after = profileFiles(run.userData)
  // Then it reads that profile object by object, and the answers are compared outside it.
  const reading = expectedListProblem(expected) ? {} : await readProfileWithBuild({ ...builds, exe: run.exe, userData: run.userData, workDir: path.join(ctx.runDir, "F", "citit") })
    .then((actual) => ({ actual }), (error) => ({ readError: error.message }))
  const restored = readRunJournal(run.userData)
  const work = restartedWork(runsBefore, `${restored}\n${reading.actual?.runJournal ?? ""}`)
  const endedAfter = new Set(restartedWork(restored, "").ended)
  if (reading.actual) {
    const { projects, conversations, drafts, messages, settings } = reading.actual
    writeFileSync(path.join(ctx.runDir, "F", "citit.json"), JSON.stringify({ projects, conversations, messages, drafts, settings }, null, 1))
    ctx.note(`read ${Object.keys(projects).length} projects, ${Object.keys(conversations).length} conversations, ${Object.values(messages).flat().length} messages, ${Object.keys(drafts).length} drafts and settings from the previous version`)
  }
  const observed = {
    oldVersion: ctx.fileVersions.old,
    unhealthyStartsBeforeThird,
    thirdLaunchExitedByItself,
    executor,
    journalText,
    bootFailure: journal.bootFailure,
    journalState: journal.state,
    failureRecorded: existsSync(path.join(run.userData, BOOT_FAILURES)),
    installedVersionAfter,
    oldStartedAndStayed,
    profileFilesAtStart: initialFiles.length,
    profileFilesBefore: before.length,
    profileFilesBeforeReopen: restoredFiles.length,
    profileFilesAfter: after.length,
    profileFilesLost: missingProfileFiles(initialFiles, before, restoredFiles, after),
    profile: profileVerdict({ expected, ...reading }),
    finishedWork: { ...work, verified: work.ended.length > 0 && work.ended.every((id) => endedAfter.has(id)) && Boolean(reading.actual) },
    secondsToRollback: Math.round((rolledBackAt - t0) / 1000),
  }
  const verdict = verdictFailure(observed)
  return { id: "F", what: "eșec provocat după actualizare: revine versiunea veche și recitește profilul", ok: verdict.ok, problems: verdict.problems, observed }
}

function argValue(argv, name) {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}

async function main(argv) {
  const oldInstaller = argValue(argv, "--old")
  const newInstaller = argValue(argv, "--new")
  const root = assertIsolatedRoot(argValue(argv, "--root") ?? "")
  const scenarios = (argValue(argv, "--scenarios") ?? "N,F").split(",")
  const profile = argValue(argv, "--profile")
  const profileGenerator = argValue(argv, "--profile-generator")
  const seed = argv.includes("--seed")
  const expectedFile = argValue(argv, "--expected")
  if ([profile, seed, profileGenerator].filter(Boolean).length > 1 || (expectedFile && !profile)) throw new Error("choose one source for the test profile")
  if (profile && expectedFile) assertExternalAnswers(profile, expectedFile)
  const expected = expectedFile ? JSON.parse(readFileSync(expectedFile, "utf8")) : null
  const rehearsal = argv.includes("--rehearsal")
  if (!oldInstaller || !newInstaller) throw new Error("--old and --new installers are required")
  if (!path.isAbsolute(LOCK)) throw new Error("Local AppData is required for the Windows probe")
  if (existsSync(LOCK)) throw new Error(`the real-window lock is held: ${readFileSync(LOCK, "utf8").trim()}`)
  // A rehearsal build has its own single-instance identity: the owner's running app cannot take its launches.
  const foreign = rehearsal ? [] : foreignCodevalancheProcesses(root)
  if (foreign.length) throw new Error(`Codevalanche runs outside the probe (${foreign.map((p) => p.pid).join(", ")}); the probe would be handed to it`)
  writeFileSync(LOCK, `D ${new Date().toISOString()} update-rollback probe\n`, { flag: "wx" })
  const stamp = new Date().toISOString().replace(/[-:]/gu, "").slice(0, 15)
  const runDir = path.join(root, `run-${stamp}`)
  mkdirSync(runDir, { recursive: true })
  const log = path.join(runDir, "run.log")
  const note = (text) => { const line = `${new Date().toISOString().slice(11, 23)} ${text}`; console.log(line); appendFileSync(log, line + "\n") }
  const ownerBefore = ownerFingerprint()
  const ownerAppBefore = rehearsal ? foreignCodevalancheProcesses(root).map((p) => p.pid) : []
  const results = []
  const t0 = Date.now()
  try {
    const payloadOld = unpack(oldInstaller, path.join(root, "despachetat", path.basename(path.dirname(oldInstaller))))
    const payloadNew = unpack(newInstaller, path.join(root, "despachetat", path.basename(path.dirname(newInstaller))))
    const fileVersions = { old: fileVersion(path.join(payloadOld, "Codevalanche.exe")), new: fileVersion(path.join(payloadNew, "Codevalanche.exe")) }
    const versions = { old: journalVersion(fileVersions.old), new: journalVersion(fileVersions.new) }
    note(`old ${versions.old}, new ${versions.new}`)
    const executor = path.join(runDir, "probe-executor.exe")
    if (!rehearsal) compileExecutor(executor)
    const ctx = { runDir, payloadOld, payloadNew, versions, fileVersions, executor, note, profile, profileGenerator, seed, expected, rehearsal, installers: { old: oldInstaller, new: newInstaller } }
    if (scenarios.includes("N")) results.push(await scenarioNormal(ctx))
    if (scenarios.includes("F")) results.push(await scenarioFailure(ctx))
  } finally {
    rmSync(LOCK, { force: true })
  }
  const ownerAfter = ownerFingerprint()
  const ownerAppAfter = rehearsal ? foreignCodevalancheProcesses(root).map((p) => p.pid) : []
  const owner = ownerChanges(ownerBefore, ownerAfter, { ownerAppRunning: ownerAppBefore.length > 0 || ownerAppAfter.length > 0 })
  const ownerUntouched = owner.changed
  const ok = results.length === scenarios.length && results.every((result) => result.ok) && ownerUntouched.length === 0
  const receipt = { ok, oldInstaller, newInstaller, seconds: Math.round((Date.now() - t0) / 1000), ownerChanged: ownerUntouched, results }
  receipt.ownerNotComparable = owner.notComparable
  receipt.ownerAppPids = [...new Set([...ownerAppBefore, ...ownerAppAfter])]
  receipt.identity = rehearsal ? "rehearsal (real installers, real recovery executor)" : "production payload, stand-in executor"
  writeFileSync(path.join(runDir, "CHITANTA.json"), JSON.stringify(receipt, null, 2))
  const md = [`# Proba actualizare și revenire — ${ok ? "VERDE" : "ROȘU"}`, "", `Vechi: \`${oldInstaller}\``, `Nou: \`${newInstaller}\``, `Durată: ${receipt.seconds} s`,
    `Mașina lui Maintainer neatinsă (cheia de dezinstalare, RunOnce, cheia produsului, profilul): ${ownerUntouched.length ? "NU: " + ownerUntouched.join(", ") : "da"}`,
    ...(owner.notComparable.length ? [`Necomparabil (aplicația lui Maintainer era pornită, PID ${receipt.ownerAppPids.join(", ")}, și își scrie singură profilul): ${owner.notComparable.join(", ")}`] : []), "",
    "| Scenariu | Ce | Rezultat | Probleme |", "|---|---|---|---|",
    ...results.map((r) => `| ${r.id} | ${r.what} | ${r.ok ? "VERDE" : r.observed.profile?.state === "unverified" ? "NEVERIFICAT" : "ROȘU"} | ${(r.problems ?? []).join("; ")} |`),
    ...results.filter((r) => r.observed.finishedWork).map((r) => `\nP32, o lucrare încheiată nu repornește: ${r.observed.finishedWork.restarted.length ? "ROȘU" : r.observed.finishedWork.verified ? `VERDE (${r.observed.finishedWork.ended.length} încheiate)` : "NEVERIFICAT: lipsește dovada unei lucrări încheiate înainte și după revenire"}`)]
  writeFileSync(path.join(runDir, "CHITANTA.md"), md.join("\n") + "\n")
  note(`verdict ${ok ? "GREEN" : "RED"} -> ${runDir}`)
  return ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv.includes("--run")) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => { console.error(error.stack ?? error); process.exit(2) })
}
