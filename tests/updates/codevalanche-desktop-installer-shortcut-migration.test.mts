import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

const repoRoot = process.cwd()
const cleanupScript = path.join(repoRoot, "desktop/src-tauri/installer-assets/installer-legacy-shortcut-cleanup.ps1")

function runPowerShell(script: string, env: Record<string, string> = {}) {
  return spawnSync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy", "Bypass",
    "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
  ], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    windowsHide: true,
    timeout: 15_000,
  })
}

function createShortcut(shortcutPath: string, targetPath: string) {
  const result = runPowerShell(String.raw`
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($env:CODEVALANCHE_TEST_SHORTCUT)
$shortcut.TargetPath = $env:CODEVALANCHE_TEST_TARGET
$shortcut.Save()
`, {
    CODEVALANCHE_TEST_SHORTCUT: shortcutPath,
    CODEVALANCHE_TEST_TARGET: targetPath,
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
}

test("NSIS legacy shortcut cleanup removes only dead recognized Creator targets", {
  skip: process.platform !== "win32",
}, () => {
  assert.equal(fs.existsSync(cleanupScript), true, "installer legacy shortcut cleanup script is missing")
  const root = fs.mkdtempSync(path.join(repoRoot, "scratchpad", "legacy-shortcuts-"))
  const desktopPath = path.join(root, "Desktop")
  const appDataPath = path.join(root, "Roaming")
  const localAppDataPath = path.join(root, "Local")
  const installPath = path.join(localAppDataPath, "Programs", "Codevalanche")
  const startMenuPath = path.join(appDataPath, "Microsoft", "Windows", "Start Menu", "Programs")
  const legacyRoot = path.join(localAppDataPath, "Programs", "Creator Desktop")
  const arbitraryRoot = path.join(root, "Unrelated")
  for (const directory of [desktopPath, startMenuPath, legacyRoot, installPath, arbitraryRoot]) {
    fs.mkdirSync(directory, { recursive: true })
  }

  const deadUnderLegacyRoot = path.join(legacyRoot, "Electron.exe")
  const exactLegacyExecutable = path.join(installPath, "Creator Desktop.exe")
  const arbitraryDeadTarget = path.join(arbitraryRoot, "Creator Desktop.exe")
  const liveLegacyTarget = path.join(legacyRoot, "Creator Desktop.exe")
  fs.writeFileSync(liveLegacyTarget, "live fixture", "utf8")

  const deadElectronLink = path.join(desktopPath, "Electron.lnk")
  const exactCreatorLink = path.join(startMenuPath, "Creator Desktop.lnk")
  const arbitraryCreatorLink = path.join(desktopPath, "Creator Desktop.lnk")
  const liveElectronLink = path.join(startMenuPath, "Electron.lnk")
  createShortcut(deadElectronLink, deadUnderLegacyRoot)
  createShortcut(exactCreatorLink, exactLegacyExecutable)
  createShortcut(arbitraryCreatorLink, arbitraryDeadTarget)
  createShortcut(liveElectronLink, liveLegacyTarget)

  try {
    const result = spawnSync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle", "Hidden",
      "-ExecutionPolicy", "Bypass",
      "-File", cleanupScript,
    ], {
      encoding: "utf8",
      env: {
        ...process.env,
        CODEVALANCHE_DESKTOP_LEGACY_SHORTCUT_DESKTOP: desktopPath,
        CODEVALANCHE_DESKTOP_LEGACY_SHORTCUT_APPDATA: appDataPath,
        CODEVALANCHE_DESKTOP_LEGACY_SHORTCUT_LOCALAPPDATA: localAppDataPath,
        CODEVALANCHE_DESKTOP_LEGACY_SHORTCUT_INSTALL_ROOT: installPath,
      },
      windowsHide: true,
      timeout: 15_000,
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.equal(fs.existsSync(deadElectronLink), false, "dead Electron shortcut under the old install root survived")
    assert.equal(fs.existsSync(exactCreatorLink), false, "shortcut to the exact legacy executable survived")
    assert.equal(fs.existsSync(arbitraryCreatorLink), true, "an arbitrary user shortcut was deleted")
    assert.equal(fs.existsSync(liveElectronLink), true, "a live legacy shortcut was deleted")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// PORTED at the 2026-08-30 Electron deletion: the shipped installer is the
// Tauri NSIS build. The guarded cleanup macro lives in
// installer-process-authority.nsh and is inserted by installer-hooks.nsh's
// post-install section — the same staging-then-cleanup order the Electron
// customInstall had.
test("NSIS stages guarded legacy shortcut cleanup after creating the current shortcuts", () => {
  const authority = fs.readFileSync(
    path.join(repoRoot, "desktop/src-tauri/installer-process-authority.nsh"),
    "utf8",
  )
  const hooks = fs.readFileSync(path.join(repoRoot, "desktop/src-tauri/installer-hooks.nsh"), "utf8")
  assert.match(authority, /!macro codevalancheDesktopRemoveStaleLegacyShortcuts/u)
  assert.match(authority, /installer-legacy-shortcut-cleanup\.ps1/u)
  assert.match(hooks, /!insertmacro codevalancheDesktopRemoveStaleLegacyShortcuts/u)
  for (const source of [authority, hooks]) {
    assert.doesNotMatch(source, /Delete "\$DESKTOP\\(?:Electron|Creator Desktop)\.lnk"/u)
  }
})
