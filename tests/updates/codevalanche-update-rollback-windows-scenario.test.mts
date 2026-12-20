// P31 (execuție 36): the pieces of the isolated Windows update-and-rollback probe
// (scripts/codevalanche-update-rollback-windows-scenario.mjs) that do not need a real app window.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  ASIDE,
  EXECUTOR,
  EXECUTOR_RECORD,
  JOURNAL,
  PAYLOAD_ORDER,
  REHEARSAL_UNINSTALL_KEY,
  STUB_EXECUTOR_SOURCE,
  assertIsolatedRoot,
  committedJournal,
  journalVersion,
  ownerChanges,
  readJournal,
  realExecutorRun,
  rehearsalUninstallString,
  seenValuesMissing,
  verdictFailure,
} from "../../scripts/codevalanche-update-rollback-windows-scenario.mjs"
import { parseRollbackJournal } from "../../scripts/codevalanche-tauri-install-rollback-scenarios.mjs"

test("the probe journals versions the way the installer does", () => {
  assert.equal(journalVersion("1.1.78.2"), "1.1.78+2")
  assert.equal(journalVersion("1.1.79.0"), "1.1.79")
  assert.throws(() => journalVersion("1.1.78"))
})

test("the laid-out journal is a committed update for both readers, previous version kept", () => {
  const text = committedJournal({ from: "1.1.78+1", to: "1.1.78+2", mutex: "Local\\Codevalanche.Installer.probe.1" })
  const ours = readJournal(text)
  const rehearsal = parseRollbackJournal(text)
  for (const journal of [ours, rehearsal]) {
    assert.equal(journal.state, "committed")
    assert.equal(journal.from, "1.1.78+1")
    assert.equal(journal.to, "1.1.78+2")
    assert.equal(journal.mutex, "Local\\Codevalanche.Installer.probe.1")
  }
  // The new build's third launch reopens it exactly as update_boot_health.rs appends.
  assert.equal(readJournal(text + "boot-failure=first-paint:no_healthy_start\r\nboot-failed\r\narmed\r\n").state, "armed")
  assert.throws(() => committedJournal({ from: "", to: "1", mutex: "m" }), /from/u)
})

test("the probe refuses a root inside the reference profile, temp or install", () => {
  const env = { APPDATA: "C:\\Users\\o\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\o\\AppData\\Local", TEMP: "C:\\Users\\o\\AppData\\Local\\Temp", USERPROFILE: "C:\\Users\\o" }
  assert.throws(() => assertIsolatedRoot("C:\\Users\\o\\AppData\\Roaming\\x", env))
  assert.throws(() => assertIsolatedRoot("C:\\Users\\o\\AppData\\Local\\Programs\\Creator Desktop\\Codevalanche", env))
  assert.throws(() => assertIsolatedRoot("C:\\Users", env), "a root above the profile is refused too")
  assert.equal(assertIsolatedRoot("E:\\work\\fixtures\\36-d-actualizare", env), path.resolve("E:\\work\\fixtures\\36-d-actualizare"))
})

test("scenario F is green only when every link of the chain was observed", () => {
  const good = {
    oldVersion: "1.1.78.1", unhealthyStartsBeforeThird: 2, thirdLaunchExitedByItself: true,
    executor: { args: "/S /ROLLBACK /R" }, journalText: "committed\r\nboot-failure=x:y\r\nboot-failed\r\narmed\r\nrolled-back\r\n",
    bootFailure: "x:y", failureRecorded: true, installedVersionAfter: "1.1.78.1", oldStartedAndStayed: true, profileFilesLost: [],
  }
  assert.deepEqual(verdictFailure(good), { ok: true, problems: [] })
  for (const [key, value] of Object.entries({ unhealthyStartsBeforeThird: 1, thirdLaunchExitedByItself: false, executor: null, bootFailure: "", failureRecorded: false, installedVersionAfter: "1.1.78.2", oldStartedAndStayed: false, profileFilesLost: ["settings.json"] })) {
    assert.equal(verdictFailure({ ...good, [key]: value }).ok, false, `${key} broken must turn the scenario red`)
  }
})

test("the synthetic profile counts as kept only when every value the person must see is still on disk", () => {
  const seen = { projectName: "Proiect sintetic", draftBody: "cuvinte nescrise încă: ă î ș ț 🚀", projectListed: true }
  const kept = JSON.stringify({ name: "Proiect sintetic", draft: { body: "cuvinte nescrise încă: ă î ș ț 🚀" } })
  assert.deepEqual(seenValuesMissing(kept, seen), [])
  assert.deepEqual(seenValuesMissing(JSON.stringify({ name: "Proiect sintetic" }), seen), ["draftBody"])
  const verdict = verdictFailure({
    oldVersion: "1", unhealthyStartsBeforeThird: 2, thirdLaunchExitedByItself: true, executor: { args: "/S /ROLLBACK /R" },
    journalText: "boot-failed", bootFailure: "x", failureRecorded: true, installedVersionAfter: "1", oldStartedAndStayed: true,
    profileFilesLost: [], seenMissing: ["draftBody"],
  })
  assert.equal(verdict.ok, false)
})

test("the stand-in executor restores the previous payload, the executable last, and journals rolled-back", { skip: process.platform !== "win32" }, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "cv-d36-executor-"))
  try {
    const install = path.join(root, "install")
    const aside = path.join(install, ASIDE)
    mkdirSync(path.join(aside, "resources"), { recursive: true })
    mkdirSync(path.join(install, "resources"), { recursive: true })
    writeFileSync(path.join(aside, "resources", "which.txt"), "old")
    writeFileSync(path.join(install, "resources", "which.txt"), "new")
    writeFileSync(path.join(aside, "Codevalanche.exe"), "old-exe")
    writeFileSync(path.join(install, "Codevalanche.exe"), "new-exe")
    writeFileSync(path.join(install, JOURNAL), committedJournal({ from: "1.1.78+1", to: "1.1.78+2", mutex: "m" }) + "boot-failure=first-paint:no_healthy_start\r\nboot-failed\r\narmed\r\n")
    const source = path.join(root, "executor.cs")
    writeFileSync(source, STUB_EXECUTOR_SOURCE)
    const executor = path.join(aside, EXECUTOR)
    const compiled = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `Add-Type -TypeDefinition ([IO.File]::ReadAllText('${source}')) -OutputAssembly '${executor}' -OutputType ConsoleApplication -ReferencedAssemblies System.Core`], { encoding: "utf8" })
    assert.equal(compiled.status, 0, compiled.stderr)
    const run = spawnSync(executor, ["/S", "/ROLLBACK", "/R"], { encoding: "utf8" })
    assert.equal(run.status, 3, "exit 3 = rolled back, as the installer")
    assert.equal(readFileSync(path.join(install, "resources", "which.txt"), "utf8"), "old")
    assert.equal(readFileSync(path.join(install, "Codevalanche.exe"), "utf8"), "old-exe")
    assert.ok(existsSync(path.join(install, ".cvfail", "Codevalanche.exe")), "the failed build is parked, not deleted")
    const journal = readFileSync(path.join(install, JOURNAL), "utf8")
    const order = PAYLOAD_ORDER.filter((item) => journal.includes(`rb=${item}`))
    assert.deepEqual(order, ["resources", "Codevalanche.exe"], "the executable is restored last")
    assert.equal(readJournal(journal).state, "rolled-back")
    assert.match(journal, /^reason=boot-failed:first-paint:no_healthy_start$/mu)
    assert.equal(JSON.parse(readFileSync(path.join(install, EXECUTOR_RECORD), "utf8")).args, "/S /ROLLBACK /R")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("the rehearsal staging plan fills every staged package the build reuses, each shipped file once", async () => {
  const { stagingPlan, NATIVE_SPLIT } = await import("../../scripts/stage-codevalanche-rehearsal-payload-from-installer.mjs")
  const { CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP } = await import("../../scripts/codevalanche-desktop-tauri-payload.mjs")
  const plan = stagingPlan() as { from: string; to: string; kind: string; skip?: string[] }[]
  const staged = Object.keys(CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP).filter((source) => source.startsWith("../../.creator/"))
  const targets = new Set(plan.map((step) => step.to.split(path.sep).join("/")))
  for (const source of staged.filter((source) => !source.endsWith("/") || CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP[source] !== "resources/native/")) {
    assert.ok([...targets].some((target) => target.endsWith(source.slice(6).replace(/\/$/u, ""))), `${source} is not staged`)
  }
  assert.equal(Object.keys(NATIVE_SPLIT).length, staged.filter((source) => CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP[source] === "resources/native/").length)
  const whisper = plan.find((step) => step.from === "resources/runtime/whisper-server/")
  assert.ok(whisper?.skip?.includes("vcruntime140.dll"), "a VC runtime file staged elsewhere is not copied twice")
  assert.ok(plan.some((step) => step.from === "resources/app/studio-static/"), "the static Studio export is staged")
})

test("a rehearsal scenario clears only the rehearsal identity's earlier install, found under its own key", async () => {
  const { CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY, CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY } =
    await import("../../scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs")
  assert.ok(REHEARSAL_UNINSTALL_KEY.endsWith(String.raw`\Uninstall\ `.trim() + CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY.uninstallKeyGuid))
  assert.ok(!REHEARSAL_UNINSTALL_KEY.includes(CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY.uninstallKeyGuid))
  const reg = [
    "",
    REHEARSAL_UNINSTALL_KEY,
    String.raw`    UninstallString    REG_SZ    "E:\Probe\run\F\install\uninstall.exe"`,
    "",
  ].join("\r\n")
  assert.equal(rehearsalUninstallString(reg), String.raw`E:\Probe\run\F\install\uninstall.exe`)
  assert.equal(rehearsalUninstallString("ERROR: The system was unable to find the specified registry key or value."), null)
  const source = readFileSync(new URL("../../scripts/codevalanche-update-rollback-windows-scenario.mjs", import.meta.url), "utf8")
  assert.match(source, /const env = isolatedEnv\(runDir\)\s+clearRehearsalInstall\(note\)\s+const runInstaller/u)
})

test("the real recovery program is read from its CRLF journal lines after the last boot-failed", () => {
  // Captured from the 5 Dec 2026 rehearsal run (real installer A 1.1.78+2, B 1.1.78+3, real executor).
  const captured = [
    String.raw`from=1.1.78+2`,
    String.raw`to=1.1.78+3`,
    String.raw`mutex=Local\Codevalanche.Installer.35004.12077859`,
    String.raw`armed`,
    String.raw`provider=absent`,
    String.raw`revoked`,
    String.raw`moving=Codevalanche.exe`,
    String.raw`moved=Codevalanche.exe`,
    String.raw`moving=uninstall.exe`,
    String.raw`moved=uninstall.exe`,
    String.raw`moving=THIRD-PARTY-NOTICES.txt`,
    String.raw`moved=THIRD-PARTY-NOTICES.txt`,
    String.raw`moving=codevalanche-agent-process-host.exe`,
    String.raw`moved=codevalanche-agent-process-host.exe`,
    String.raw`moving=codevalanche-claude-permission-bridge.exe`,
    String.raw`moved=codevalanche-claude-permission-bridge.exe`,
    String.raw`moving=resources`,
    String.raw`moved=resources`,
    String.raw`writing`,
    String.raw`committed`,
    String.raw`boot-failure=starting:no_healthy_start`,
    String.raw`boot-failed`,
    String.raw`armed`,
    String.raw`rb=begin`,
    String.raw`rb=resources`,
    String.raw`rb=provider`,
    String.raw`rb=registry`,
    String.raw`rb=exe`,
    String.raw`reason=interrupted:boot-failed`,
    String.raw`provider=absent`,
    String.raw`residue=`,
    String.raw`rolled-back`,
    String.raw`notice=relaunch-suppressed`,
    String.raw``,
  ]
  assert.deepEqual(realExecutorRun(captured.join("\r\n")), { args: "/S /ROLLBACK /R", source: "journal" })
  assert.deepEqual(realExecutorRun(captured.join("\n")), { args: "/S /ROLLBACK /R", source: "journal" })
  const beforeFailure = captured.slice(0, captured.indexOf("boot-failed"))
  assert.equal(realExecutorRun(beforeFailure.join("\r\n")), null)
  const begunNotFinished = captured.slice(0, captured.indexOf("rb=exe") + 1)
  assert.equal(realExecutorRun(begunNotFinished.join("\r\n")), null)
})

test("with the owner's app open, only his own profile is not comparable; every other owner key must stay identical", () => {
  const before = { uninstall: "u", runOnce: "r", productKey: "p", profile: "a", rehearsalProfile: "none" }
  assert.deepEqual(ownerChanges(before, { ...before, profile: "b" }, { ownerAppRunning: true }), { changed: [], notComparable: ["profile"] })
  assert.deepEqual(ownerChanges(before, { ...before, profile: "b" }), { changed: ["profile"], notComparable: [] })
  assert.deepEqual(ownerChanges(before, { ...before, uninstall: "x", rehearsalProfile: "made" }, { ownerAppRunning: true }), { changed: ["uninstall", "rehearsalProfile"], notComparable: [] })
})
