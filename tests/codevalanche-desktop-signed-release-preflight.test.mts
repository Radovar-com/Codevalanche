import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  buildCodevalancheDesktopSignedReleasePreflight,
  hasCodevalancheDesktopMacTauriReleaseConfig,
  hasCodevalancheDesktopWindowsTauriReleaseConfig,
  summarizeCodevalancheDesktopSignedReleasePreflight,
} from "../lib/desktop/updates/codevalancheDesktopSignedReleasePreflight.ts"
import type { CodevalancheDesktopReleaseManifest } from "../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

const packageScripts = {
  "desktop:tauri:build:windows": "build windows",
  "desktop:tauri:rehearsal:windows": "rehearsal windows",
  "desktop:tauri:update-manifest": "manifest",
  "desktop:tauri:update-feed": "release feed",
}
const tauriConfigText = fs.readFileSync(
  path.join(process.cwd(), "desktop", "src-tauri", "tauri.conf.json"),
  "utf8",
)

function manifest(input: Partial<CodevalancheDesktopReleaseManifest> = {}): CodevalancheDesktopReleaseManifest {
  return {
    appName: "Codevalanche Desktop",
    version: "0.2.0",
    commit: "a".repeat(40),
    channel: "stable",
    generatedAt: "2026-08-30T00:00:00.000Z",
    updateSource: "tauri-native-release",
    releasesUrl: "https://updates.example.test/stable.json",
    autoUpdateReady: true,
    installer: {
      fileName: "Codevalanche-Desktop-Setup-0.2.0.exe",
      path: "C:/candidate/Codevalanche-Desktop-Setup-0.2.0.exe",
      sizeBytes: 44_000_000,
      sha512: "fixture-sha512",
    },
    blockMap: {
      fileName: "Codevalanche-Desktop-Setup-0.2.0.exe.blockmap",
      path: "C:/candidate/Codevalanche-Desktop-Setup-0.2.0.exe.blockmap",
      sizeBytes: 100,
    },
    latestYml: { fileName: "latest.yml", path: "C:/candidate/latest.yml", sizeBytes: 100 },
    ...input,
  }
}

test("the checked-in Windows config is an active Tauri NSIS release config", () => {
  assert.equal(hasCodevalancheDesktopWindowsTauriReleaseConfig(tauriConfigText), true)
  assert.equal(hasCodevalancheDesktopWindowsTauriReleaseConfig("{}"), false)
  assert.equal(hasCodevalancheDesktopWindowsTauriReleaseConfig("not-json"), false)
})

test("the current Tauri config does not fabricate a macOS package target", () => {
  assert.equal(hasCodevalancheDesktopMacTauriReleaseConfig(tauriConfigText), false)
  assert.equal(hasCodevalancheDesktopMacTauriReleaseConfig(JSON.stringify({
    bundle: { active: true, targets: ["app", "dmg"] },
  })), true)
})

test("a measured signed Windows release becomes ready only with every release gate", () => {
  const preflight = buildCodevalancheDesktopSignedReleasePreflight({
    target: "windows",
    channel: "stable",
    packageScripts,
    releaseManifest: manifest(),
    installerExists: true,
    installedSmokePassed: true,
    updateInstallFlowVerified: true,
    signingIdentity: "CN=Codevalanche Desktop",
    releaseFeedUrl: "https://updates.example.test/stable.json",
    autoUpdaterConfigured: true,
    tauriConfigText,
  })
  assert.equal(preflight.readyForSignedRelease, true)
  assert.equal(preflight.readyForAutoUpdate, true)
  assert.equal(preflight.status, "verified")
})

test("certificate deferral remains an explicit signed-release blocker", () => {
  const preflight = buildCodevalancheDesktopSignedReleasePreflight({
    target: "windows",
    channel: "stable",
    packageScripts,
    releaseManifest: manifest({ autoUpdateReady: false }),
    installerExists: true,
    installedSmokePassed: true,
    tauriConfigText,
  })
  const signing = preflight.checks.find((check) => check.id === "windows_signing_identity")
  assert.equal(preflight.readyForSignedRelease, false)
  assert.equal(signing?.status, "blocked")
  assert.match(signing?.action || "", /certificate/u)
})

test("a placeholder signing value cannot turn the gate green", () => {
  const preflight = buildCodevalancheDesktopSignedReleasePreflight({
    target: "windows",
    channel: "stable",
    packageScripts,
    releaseManifest: manifest(),
    installerExists: true,
    installedSmokePassed: true,
    signingIdentity: "true",
    releaseFeedUrl: "https://updates.example.test/stable.json",
    autoUpdaterConfigured: true,
    updateInstallFlowVerified: true,
    tauriConfigText,
  })
  assert.equal(preflight.readyForSignedRelease, false)
  assert.match(preflight.checks.find((check) => check.id === "windows_signing_identity")?.evidence.join(" ") || "", /placeholder/u)
})

test("macOS stays blocked without package scripts, targets, notarization, and installed smoke", () => {
  const preflight = buildCodevalancheDesktopSignedReleasePreflight({
    target: "macos",
    channel: "stable",
    packageScripts,
    tauriConfigText,
  })
  assert.equal(preflight.readyForSignedRelease, false)
  assert.ok(preflight.checks.some((check) => check.id === "mac_signed_build_script" && check.status === "blocked"))
  assert.ok(preflight.checks.some((check) => check.id === "mac_signed_builder_config" && check.status === "blocked"))
})

test("preflight summary is compact and secret-safe", () => {
  const preflight = buildCodevalancheDesktopSignedReleasePreflight({
    target: "windows",
    packageScripts,
    tauriConfigText,
  })
  const output = JSON.stringify({ preflight, summary: summarizeCodevalancheDesktopSignedReleasePreflight(preflight) })
  assert.match(output, /Signed release/u)
  assert.doesNotMatch(output, /sk-[A-Za-z0-9_-]+|ghp_[A-Za-z0-9_]+|API_KEY=|TOKEN=|SECRET=/iu)
})
