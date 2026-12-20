import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  buildCodevalancheDesktopMvpReadinessReport,
  getCodevalancheDesktopMvpReadinessRequirement,
  getCodevalancheDesktopNextMvpReadinessActions,
} from "../../lib/desktop/codevalancheDesktopMvpReadiness.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

test("MVP readiness report marks MVP0 verified while keeping later MVPs honest", () => {
  const report = buildCodevalancheDesktopMvpReadinessReport()
  const mvp0 = report.milestones.find((milestone) => milestone.milestone === "mvp0")

  assert.ok(mvp0)
  assert.equal(mvp0.ready, true)
  assert.equal(mvp0.status, "verified")
  assert.equal(mvp0.blocked, 0)
  assert.equal(mvp0.partial, 0)
  assert.ok(mvp0.verified >= 9)
  assert.equal(mvp0.nextActions.length, 0)
  assert.ok(mvp0.nextActions.every((action) => !/installed-app smoke/i.test(action)))
})

test("MVP readiness report exposes the external-agent smoke evidence", () => {
  const report = buildCodevalancheDesktopMvpReadinessReport()
  const requirement = getCodevalancheDesktopMvpReadinessRequirement(report, "mvp0.external_agent_sandbox_run")
  const configRequirement = getCodevalancheDesktopMvpReadinessRequirement(report, "mvp0.external_agent_config")

  assert.ok(requirement)
  assert.equal(requirement.status, "verified")
  assert.ok(configRequirement)
  assert.equal(configRequirement.status, "verified")
  assert.ok(configRequirement.evidence.includes("desktop/native/rust/codevalanche-ai-connections/src/configured/verification.rs"))
})

test("MVP readiness report tracks MVP2 as verified while keeping MVP3 honest", () => {
  const report = buildCodevalancheDesktopMvpReadinessReport()
  const mvp2 = report.milestones.find((milestone) => milestone.milestone === "mvp2")
  const mvp3 = report.milestones.find((milestone) => milestone.milestone === "mvp3")
  const settingsRequirement = getCodevalancheDesktopMvpReadinessRequirement(report, "mvp1.daily_driver_settings")
  const browserTerminalRequirement = getCodevalancheDesktopMvpReadinessRequirement(report, "mvp1.browser_terminal_panels")
  const installerMetadataRequirement = getCodevalancheDesktopMvpReadinessRequirement(report, "mvp3.installer_icon_metadata")
  const releaseRequirement = getCodevalancheDesktopMvpReadinessRequirement(report, "mvp3.signed_installer_update_feed")
  const diagnosticsRequirement = getCodevalancheDesktopMvpReadinessRequirement(report, "mvp3.secret_safe_diagnostics")
  const macRequirement = getCodevalancheDesktopMvpReadinessRequirement(report, "mvp3.mac_packaging")

  assert.ok(settingsRequirement)
  assert.ok(browserTerminalRequirement)
  assert.ok(mvp2)
  assert.ok(mvp3)
  assert.ok(installerMetadataRequirement)
  assert.ok(releaseRequirement)
  assert.ok(diagnosticsRequirement)
  assert.ok(macRequirement)
  assert.equal(settingsRequirement.status, "verified")
  assert.ok(settingsRequirement.evidence.includes("desktop/domains/settings/src/lib.rs"))
  assert.ok(settingsRequirement.evidence.includes("desktop/native/rust/codevalanche-ai-connections/src/configured/route.rs"))
  assert.ok(settingsRequirement.evidence.includes("lib/desktop/settings/codevalancheDesktopSettingsClient.ts"))
  assert.ok(settingsRequirement.evidence.includes("desktop/native/rust/codevalanche-ai-connections/src/configured/runtime_view.rs"))
  assert.ok(settingsRequirement.evidence.includes("app/studio/_components/CodevalancheStudioConversationSidebar.tsx"))
  assert.ok(settingsRequirement.evidence.includes("app/studio/_components/codevalancheDesktopSettingsPanelModel.ts"))
  assert.ok(browserTerminalRequirement.evidence.includes("app/studio/_components/CodevalancheStudioPaneContent.tsx"))
  assert.ok(browserTerminalRequirement.evidence.includes("app/studio/_components/CodevalancheStudioBrowserPanel.tsx"))
  assert.ok(browserTerminalRequirement.evidence.includes("app/studio/_components/CodevalancheStudioBrowserPanelView.tsx"))
  assert.ok(!browserTerminalRequirement.evidence.includes("app/api/codevalanche-desktop/browser/sessions/route.ts"))
  assert.ok(!browserTerminalRequirement.evidence.includes("lib/desktop/codevalancheDesktopBrowserSessionsClient.ts"))
  assert.ok(browserTerminalRequirement.evidence.includes("app/studio/_components/CodevalancheStudioPtyTerminalSurface.tsx"))
  assert.ok(browserTerminalRequirement.evidence.includes("tests/chat/codevalanche-studio-terminal-find-bar-mounted.test.mts"))
  assert.equal(browserTerminalRequirement.status, "verified")
  assert.equal(mvp2.ready, true)
  assert.equal(mvp2.status, "verified")
  assert.equal(mvp3.ready, false)
  assert.equal(mvp3.status, "partial")
  assert.equal(installerMetadataRequirement.status, "verified")
  assert.ok(installerMetadataRequirement.evidence.includes("desktop/src-tauri/app-icons/icon.ico"))
  assert.ok(installerMetadataRequirement.evidence.includes("desktop/src-tauri/installer-template.nsi"))
  assert.ok(installerMetadataRequirement.evidence.includes("desktop/src-tauri/tauri.conf.json bundle metadata"))
  assert.equal(installerMetadataRequirement.nextAction, null)
  assert.equal(releaseRequirement.status, "partial")
  assert.ok(releaseRequirement.evidence.includes("lib/desktop/updates/codevalancheDesktopReleaseReadiness.ts"))
  assert.ok(releaseRequirement.evidence.includes("lib/desktop/updates/codevalancheDesktopSignedReleasePreflight.ts"))
  assert.ok(releaseRequirement.evidence.includes("lib/desktop/updates/codevalancheDesktopReleaseEvidenceBundle.ts"))
  assert.ok(releaseRequirement.evidence.includes("lib/desktop/updates/codevalancheDesktopUpdateInstallEvidence.ts"))
  assert.ok(releaseRequirement.evidence.includes("tests/codevalanche-desktop-release-readiness.test.mts"))
  assert.ok(releaseRequirement.evidence.includes("tests/codevalanche-desktop-signed-release-preflight.test.mts"))
  assert.ok(releaseRequirement.evidence.includes("tests/updates/codevalanche-desktop-supply-chain-release.test.mts"))
  assert.ok(releaseRequirement.evidence.includes("tests/codevalanche-desktop-update-install-evidence.test.mts"))
  assert.ok(releaseRequirement.evidence.includes("npm run desktop:tauri:build:windows"))
  assert.ok(releaseRequirement.evidence.includes("scripts/build-codevalanche-desktop-tauri-windows.mjs"))
  assert.ok(releaseRequirement.evidence.includes("desktop/src-tauri/src/commands/authorities/update.rs"))
  assert.equal(diagnosticsRequirement.status, "verified")
  // The Node route layer is gone: the redaction rules and the export route are native.
  assert.ok(diagnosticsRequirement.evidence.includes("desktop/native/rust/codevalanche-native-host/src/desktop_diagnostic_redaction.rs"))
  assert.ok(diagnosticsRequirement.evidence.includes("lib/desktop/diagnostics/codevalancheDiagnosticsRedaction.ts"))
  assert.ok(diagnosticsRequirement.evidence.includes("tests/diagnostics/codevalanche-diagnostics-redaction.test.mts"))
  assert.ok(diagnosticsRequirement.evidence.includes("desktop/src-tauri/src/native_route_diagnostic_export.rs"))
  assert.ok(diagnosticsRequirement.evidence.includes("desktop/src-tauri/src/native_route_diagnostic_export_tests.rs"))
  assert.ok(!diagnosticsRequirement.evidence.some((item) => item.startsWith("app/api/")), "no retired Node route is diagnostics evidence")
  for (const item of diagnosticsRequirement.evidence) {
    assert.ok(existsSync(path.join(repoRoot, item)), `diagnostics evidence ${item} exists`)
  }
  assert.ok(diagnosticsRequirement.evidence.includes("desktop/src-tauri/src/logging.rs"))
  assert.ok(diagnosticsRequirement.evidence.includes("desktop/src-tauri/tests/main_log_persistence.rs"))
  assert.ok(macRequirement.evidence.includes(".github/workflows/codevalanche-desktop-crossplatform-build.yml macos-runtime-proof"))
  assert.ok(macRequirement.evidence.includes("desktop/src-tauri/tests/oscrypt_format_compatibility.rs"))
})

test("MVP readiness report supports explicit evidence overrides for release candidates", () => {
  const report = buildCodevalancheDesktopMvpReadinessReport({
    overrides: [
      {
        id: "mvp0.external_agent_config",
        status: "verified",
        evidence: ["manual RC setup pass"],
        nextAction: null,
      },
    ],
  })
  const mvp0 = report.milestones.find((milestone) => milestone.milestone === "mvp0")

  assert.ok(mvp0)
  assert.equal(mvp0.ready, true)
  assert.equal(mvp0.status, "verified")
})

test("MVP readiness next actions prioritize remaining partial work before planned later work", () => {
  const report = buildCodevalancheDesktopMvpReadinessReport()
  const actions = getCodevalancheDesktopNextMvpReadinessActions(report, 4)

  assert.equal(actions.length, 2)
  assert.doesNotMatch(actions.join("\n"), /provider endpoints|secret setup|external CLI command/i)
  assert.doesNotMatch(actions.join("\n"), /plugin\/automation provider contract|extension run contract|registry/i)
  assert.ok(actions.some((action) => /signing identity|hosted release feed|update-install smoke/i.test(action)))
  assert.ok(actions.some((action) => /Mac packaging/i.test(action)))
  assert.ok(actions.every((action) => !/sk-|ghp_|API_KEY=/i.test(action)))
})

test("MVP readiness JSON does not contain raw secret patterns", () => {
  const report = buildCodevalancheDesktopMvpReadinessReport()

  assert.doesNotMatch(JSON.stringify(report), /sk-[A-Za-z0-9_-]+|ghp_[A-Za-z0-9_]+|API_KEY=|TOKEN=|SECRET=/i)
})

test("the desktop MVP has no retired portal trees or dangling source and test references", () => {
  for (const dir of ["agent", "dashboard", "home", "projects", "profile", "settings"]) {
    assert.equal(existsSync(path.join(repoRoot, "app", dir)), false, dir)
  }
  for (const requirement of buildCodevalancheDesktopMvpReadinessReport().requirements) {
    for (const item of requirement.evidence) {
      // Generated rehearsal files live in the installer output, outside the checkout.
      const source = item.split(" ")[0]
      if (/^(app|desktop|lib|scripts|tests)\//.test(source)) {
        assert.ok(existsSync(path.join(repoRoot, source)), requirement.id + " " + source)
      }
    }
  }
})
