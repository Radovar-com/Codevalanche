import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  buildCodevalancheDesktopReleaseReadiness,
  buildCodevalancheDesktopReleaseReadinessFromPackage,
  summarizeCodevalancheDesktopReleaseReadiness,
} from "../lib/desktop/updates/codevalancheDesktopReleaseReadiness.ts"
import type { CodevalancheDesktopReleaseManifest } from "../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

const packageScripts = {
  "desktop:tauri:build:windows": "build windows",
  "desktop:tauri:rehearsal:windows": "smoke installed",
  "desktop:tauri:update-manifest": "manifest",
  "desktop:tauri:update-feed": "release feed",
  "desktop:build:mac": "legacy mac",
}

const macPackageScripts = {
  ...packageScripts,
  "desktop:tauri:build:macos": "build tauri macos",
}

function manifest(input: Partial<CodevalancheDesktopReleaseManifest> = {}): CodevalancheDesktopReleaseManifest {
  return {
    appName: "Codevalanche Desktop",
    version: "0.1.0",
    commit: "abc123",
    channel: "dev",
    generatedAt: "2026-06-04T00:00:00.000Z",
    updateSource: "tauri-native-release",
    releasesUrl: "file:///C:/Codevalanche/dist-tauri/Codevalanche-Desktop-Setup-0.1.0.exe",
    autoUpdateReady: false,
    installer: {
      fileName: "Codevalanche-Desktop-Setup-0.1.0.exe",
      path: "C:/Codevalanche/dist-tauri/Codevalanche-Desktop-Setup-0.1.0.exe",
      sizeBytes: 288000000,
      sha512: "hash",
    },
    blockMap: {
      fileName: "Codevalanche-Desktop-Setup-0.1.0.exe.blockmap",
      path: "C:/Codevalanche/dist-tauri/Codevalanche-Desktop-Setup-0.1.0.exe.blockmap",
      sizeBytes: 270000,
    },
    latestYml: {
      fileName: "latest.yml",
      path: "C:/Codevalanche/dist-tauri/latest.yml",
      sizeBytes: 350,
    },
    ...input,
  }
}

test("release readiness marks current unsigned Windows build as manual-ready but not auto-update-ready", () => {
  const readiness = buildCodevalancheDesktopReleaseReadiness({
    packageScripts,
    releaseManifest: manifest(),
    installerExists: true,
    installedSmokePassed: true,
  })

  assert.equal(readiness.target, "windows")
  assert.equal(readiness.readyForManualRelease, true)
  assert.equal(readiness.readyForAutoUpdate, false)
  assert.equal(readiness.status, "partial")
  assert.ok(readiness.nextActions.some((action) => /Windows code signing|certificate subject|certificate thumbprint/i.test(action)))
  assert.ok(readiness.nextActions.some((action) => /HTTPS update URL/i.test(action)))
  assert.ok(readiness.nextActions.some((action) => /updater/i.test(action)))
})

test("release readiness verifies signed hosted Windows auto-update pipeline", () => {
  const readiness = buildCodevalancheDesktopReleaseReadiness({
    packageScripts,
    releaseManifest: manifest({
      releasesUrl: "https://updates.example.test/codevalanche-desktop/stable.json",
      autoUpdateReady: true,
    }),
    installerExists: true,
    installedSmokePassed: true,
    signingIdentity: "CN=Codevalanche Desktop",
    releaseFeedUrl: "https://updates.example.test/codevalanche-desktop/stable.json",
    autoUpdaterConfigured: true,
    updateInstallFlowVerified: true,
  })

  assert.equal(readiness.readyForManualRelease, true)
  assert.equal(readiness.readyForAutoUpdate, true)
  assert.equal(readiness.status, "verified")
  assert.deepEqual(readiness.nextActions, [])
})

test("release readiness rejects placeholder Windows signing identity for auto-update", () => {
  const readiness = buildCodevalancheDesktopReleaseReadiness({
    packageScripts,
    releaseManifest: manifest({
      releasesUrl: "https://updates.example.test/codevalanche-desktop/stable.json",
      autoUpdateReady: true,
    }),
    installerExists: true,
    installedSmokePassed: true,
    signingIdentity: "true",
    releaseFeedUrl: "https://updates.example.test/codevalanche-desktop/stable.json",
    autoUpdaterConfigured: true,
    updateInstallFlowVerified: true,
  })
  const signingRequirement = readiness.requirements.find((requirement) => requirement.id === "code_signing")

  assert.equal(readiness.readyForAutoUpdate, false)
  assert.ok(signingRequirement)
  assert.equal(signingRequirement.status, "planned")
  assert.match(signingRequirement.evidence.join(" "), /placeholder/)
})

test("release readiness refuses file URLs as auto-update feed proof", () => {
  const readiness = buildCodevalancheDesktopReleaseReadiness({
    packageScripts,
    releaseManifest: manifest({
      autoUpdateReady: true,
    }),
    installerExists: true,
    installedSmokePassed: true,
    signingIdentity: "CN=Codevalanche Desktop",
    autoUpdaterConfigured: true,
    updateInstallFlowVerified: true,
  })

  const feedRequirement = readiness.requirements.find((requirement) => requirement.id === "release_feed")
  const autoRequirement = readiness.requirements.find((requirement) => requirement.id === "auto_update_install")

  assert.ok(feedRequirement)
  assert.equal(feedRequirement.status, "planned")
  assert.ok(autoRequirement)
  assert.equal(autoRequirement.status, "planned")
  assert.equal(readiness.readyForAutoUpdate, false)
})

test("release readiness reports incomplete manifest metadata before publication", () => {
  const incomplete = manifest({
    installer: {
      fileName: "Codevalanche Desktop Setup 0.1.0.exe",
      path: "C:/Codevalanche/dist-tauri/Codevalanche-Desktop-Setup-0.1.0.exe",
      sizeBytes: 288000000,
    },
    blockMap: undefined,
    latestYml: undefined,
  })
  const readiness = buildCodevalancheDesktopReleaseReadiness({
    packageScripts,
    releaseManifest: incomplete,
    installerExists: true,
    installedSmokePassed: true,
  })
  const manifestRequirement = readiness.requirements.find((requirement) => requirement.id === "release_manifest")

  assert.ok(manifestRequirement)
  assert.equal(manifestRequirement.status, "partial")
  assert.ok(manifestRequirement.nextAction?.includes("latest.yml"))
})

test("release readiness from package JSON handles missing scripts safely", () => {
  const readiness = buildCodevalancheDesktopReleaseReadinessFromPackage({
    packageJson: { scripts: {} },
    releaseManifest: manifest(),
    installerExists: false,
    installedSmokePassed: false,
  })

  assert.equal(readiness.readyForManualRelease, false)
  assert.ok(readiness.nextActions.some((action) => /Build the Windows installer/i.test(action)))
  assert.ok(readiness.nextActions.some((action) => /installed-app smoke/i.test(action)))
})

test("mac release readiness stays planned until macOS packaging is actually verified", () => {
  const readiness = buildCodevalancheDesktopReleaseReadiness({
    target: "macos",
    packageScripts,
  })

  assert.equal(readiness.target, "macos")
  assert.equal(readiness.readyForManualRelease, false)
  assert.equal(readiness.readyForAutoUpdate, false)
  assert.ok(readiness.nextActions.some((action) => /Mac-specific Tauri package script/i.test(action)))
  assert.ok(readiness.nextActions.some((action) => /Apple Developer/i.test(action)))
})

test("mac release readiness verifies macOS packaging only with explicit script, notarization, and smoke", () => {
  const readiness = buildCodevalancheDesktopReleaseReadiness({
    target: "macos",
    packageScripts: macPackageScripts,
    macNotarizationConfigured: true,
    macSmokePassed: true,
  })

  assert.equal(readiness.readyForManualRelease, true)
  assert.equal(readiness.readyForAutoUpdate, false)
  assert.equal(readiness.status, "partial")
  assert.deepEqual(readiness.nextActions, ["Implement and verify the Mac automatic install flow before enabling automatic updates."])
})

test("mac release readiness treats a generic Tauri build script as insufficient final Mac proof", () => {
  const readiness = buildCodevalancheDesktopReleaseReadiness({
    target: "macos",
    packageScripts: { ...packageScripts, "desktop:tauri:build": "generic Tauri build" },
    macNotarizationConfigured: true,
    macSmokePassed: true,
  })

  const scriptRequirement = readiness.requirements.find((requirement) => requirement.id === "mac_build_script")

  assert.ok(scriptRequirement)
  assert.equal(scriptRequirement.status, "partial")
  assert.equal(readiness.readyForAutoUpdate, false)
})

test("release readiness summary is compact and secret safe", () => {
  const readiness = buildCodevalancheDesktopReleaseReadiness({
    packageScripts,
    releaseManifest: manifest(),
    installerExists: true,
    installedSmokePassed: true,
    signingIdentity: "CN=Codevalanche Desktop",
  })
  const summary = summarizeCodevalancheDesktopReleaseReadiness(readiness)
  const json = JSON.stringify({ readiness, summary })

  assert.ok(summary.some((line) => /Auto-update: not ready/.test(line)))
  assert.doesNotMatch(json, /sk-[A-Za-z0-9_-]+|ghp_[A-Za-z0-9_]+|API_KEY=|TOKEN=|SECRET=/i)
})
