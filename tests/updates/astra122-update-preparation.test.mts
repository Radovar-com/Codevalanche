import assert from "node:assert/strict"
import test from "node:test"
import { codevalancheDesktopUpdatePlatform } from "../../lib/desktop/platform/updates.ts"
import { buildCodevalancheDesktopReleaseReadiness } from "../../lib/desktop/updates/codevalancheDesktopReleaseReadiness.ts"

for (const platform of ["darwin", "macos"] as const) {
  test(`${platform}: packaging proof cannot claim an implemented automatic installer`, () => {
    const policy = codevalancheDesktopUpdatePlatform(platform)
    const readiness = buildCodevalancheDesktopReleaseReadiness({
      target: "macos",
      packageScripts: { "desktop:tauri:build:macos": "fixture" },
      macNotarizationConfigured: true,
      macSmokePassed: true,
      autoUpdaterConfigured: true,
      updateInstallFlowVerified: true,
    })
    assert.equal(readiness.readyForManualRelease, true)
    assert.equal(readiness.readyForAutoUpdate, false)
    assert.equal(policy.automaticInstallAvailable, false)
    const install = readiness.requirements.find(({ id }) => id === "auto_update_install")
    assert.equal(install?.status, "planned")
    assert.match(install?.nextAction ?? "", /Mac.*install/i)
  })
}

test("Windows retains its installer capability; Linux has no prepared release target", () => {
  assert.equal(codevalancheDesktopUpdatePlatform("win32").automaticInstallAvailable, true)
  assert.equal(codevalancheDesktopUpdatePlatform("windows").automaticInstallAvailable, true)
  assert.equal(codevalancheDesktopUpdatePlatform("linux").automaticInstallAvailable, false)
  assert.equal(codevalancheDesktopUpdatePlatform("linux").releaseTarget, null)
})
