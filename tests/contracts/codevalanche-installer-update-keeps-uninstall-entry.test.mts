// 28 Nov 2026: every Tauri update deleted its own Windows uninstall entry in .onInit, before the
// rollback arm read DisplayVersion from it. The update journal then said `from=` (empty), so the
// boot check could never roll a broken update back (update_boot_health.rs refuses an empty `from`)
// and a failed install could not put the old version back in Apps & Features. Seen on the owner's
// PC (1.1.77 journal) and in the rehearsal scenarios B1, F1-F5, C1, C2.
// Cause: the registry-repair helper did not recognize `uninstall.exe`, the name the Tauri template
// writes, so it judged the live install dead and planned RemoveUninstallKey.
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import test from "node:test"

const ROOT = process.cwd()
const SRC = path.join(ROOT, "desktop", "src-tauri")

/** The `-UninstallFilename` the installer really passes to the helper, read from its define. */
function installerUninstallFilename() {
  const authority = fs.readFileSync(path.join(SRC, "installer-process-authority.nsh"), "utf8")
  const match = /^!define CODEVALANCHE_DESKTOP_UNINSTALL_FILENAME "([^"]+)"/mu.exec(authority)
  assert.ok(match, "the uninstaller filename define is missing")
  return match[1]!
}

function fixtureRepairPlan(fixture: object, args: string[] = []): Record<string, unknown> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-uninstall-entry-"))
  const fixturePath = path.join(scratch, "fixture.json")
  try {
    fs.writeFileSync(fixturePath, JSON.stringify(fixture), "utf8")
    const result = spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", path.join(SRC, "installer-assets", "installer-registry-repair.ps1"),
      "-FixtureInputPath", fixturePath, ...args,
    ], { encoding: "utf8", windowsHide: true, timeout: 15_000 })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    return JSON.parse(result.stdout.trim())
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

test("the installer hands the helper the uninstaller name its template writes", () => {
  const template = fs.readFileSync(path.join(SRC, "installer-template.nsi"), "utf8")
  const written = /WriteUninstaller "\$INSTDIR\\([^"]+)"/u.exec(template)
  assert.ok(written, "the template no longer writes an uninstaller")
  assert.equal(installerUninstallFilename(), written[1])
})

for (const [label, args] of [
  ["with the name the installer passes", () => ["-UninstallFilename", installerUninstallFilename()]],
  ["with the helper's own default", () => []],
] as const) {
  test(`registry repair keeps the uninstall entry of a live Tauri install, ${label}`, { skip: process.platform !== "win32" }, () => {
    const install = path.join("C:\\", "CodevalancheUninstallEntryFixture", crypto.randomUUID(), "Codevalanche")
    const uninstaller = path.join(install, "uninstall.exe")
    // The owner's measured entry: Tauri writes UninstallString only, and no canonical install key.
    const plan = fixtureRepairPlan({
      CanonicalRegistryPath: "",
      CanonicalInstallLocation: "",
      DefaultInstallPath: path.join(path.dirname(install), "Default"),
      RequestedInstallPath: "",
      ExistingPaths: [path.join(install, "Codevalanche.exe"), uninstaller],
      UninstallEntry: { DisplayName: "Codevalanche", DisplayVersion: "1.1.77", InstallLocation: `"${install}"`, UninstallString: `"${uninstaller}"` },
    }, args())
    assert.equal(plan.RemoveUninstallKey, false, "the update would delete its own uninstall entry")
    assert.equal(plan.PreserveValidUninstall, true)
    assert.equal(plan.UninstallInstallPath, install)
  })
}

function versionInfo(productName: string, fileVersion: string, productVersion: string, parts: [number, number, number, number]) {
  const [major, minor, build, revision] = parts
  return {
    ProductName: productName, FileVersion: fileVersion, ProductVersion: productVersion,
    FileMajorPart: major, FileMinorPart: minor, FileBuildPart: build, FilePrivatePart: revision,
    ProductMajorPart: major, ProductMinorPart: minor, ProductBuildPart: build, ProductPrivatePart: revision,
  }
}

test("registry repair recovers the exact numbered build from the surviving canonical payload", { skip: process.platform !== "win32" }, () => {
  const install = path.join("C:\\", "CodevalancheUninstallEntryFixture", crypto.randomUUID())
  const executable = path.join(install, "Codevalanche.exe")
  const uninstaller = path.join(install, "uninstall.exe")
  const fixture = {
    CanonicalRegistryPath: "fixture", CanonicalInstallLocation: install,
    ExistingPaths: [executable, uninstaller],
    VersionInfoByPath: { [executable]: versionInfo("Codevalanche", "1.1.77+11", "1.1.77+11", [1, 1, 77, 11]) },
  }
  const plan = fixtureRepairPlan(fixture)
  assert.equal(plan.RepairUninstallFromCanonical, true)
  assert.equal(plan.UninstallRepairUninstaller, uninstaller)
  assert.equal(plan.UninstallRepairDisplayVersion, "1.1.77+11")

  const legacyExecutable = path.join(install, "Creator Desktop.exe")
  const legacyUninstaller = path.join(install, "Uninstall Creator Desktop.exe")
  const legacyVersion = versionInfo("Creator Desktop", "0.1.32.0", "0.1.32", [0, 1, 32, 0])
  const legacyPlan = fixtureRepairPlan({
    DefaultInstallPath: install, ExistingPaths: [legacyExecutable, legacyUninstaller],
    VersionInfoByPath: { [legacyExecutable]: legacyVersion },
  })
  assert.equal(legacyPlan.RecoverDefaultInstall, true)
  assert.equal(legacyPlan.UninstallRepairUninstaller, legacyUninstaller)
  assert.equal(legacyPlan.UninstallRepairDisplayVersion, "0.1.32")

  for (const variant of [
    { ...fixture, VersionInfoByPath: {} },
    { ...fixture, VersionInfoByPath: { [executable]: versionInfo("Codevalanche", "1.1.77", "1.1.77", [1, 1, 77, 11]) } },
    { ...fixture, ExistingPaths: [...fixture.ExistingPaths, legacyExecutable, legacyUninstaller],
      VersionInfoByPath: { ...fixture.VersionInfoByPath, [legacyExecutable]: legacyVersion } },
  ]) {
    const repair = fixtureRepairPlan(variant)
    assert.equal(repair.RepairUninstallFromCanonical, true)
    assert.equal(repair.UninstallRepairUninstaller, uninstaller)
    assert.equal(repair.UninstallRepairDisplayVersion, null)
  }
})
