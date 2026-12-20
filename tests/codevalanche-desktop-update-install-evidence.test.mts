import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  buildCodevalancheDesktopUpdateInstallEvidence,
  doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest,
  parseCodevalancheDesktopUpdateInstallEvidence,
  type CodevalancheDesktopUpdateInstallEvidence,
} from "../lib/desktop/updates/codevalancheDesktopUpdateInstallEvidence.ts"
import type { CodevalancheDesktopReleaseManifest } from "../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

const root = process.cwd()

function manifest(input: Partial<CodevalancheDesktopReleaseManifest> = {}): CodevalancheDesktopReleaseManifest {
  return {
    appName: "Codevalanche Desktop",
    version: "0.1.1",
    commit: "new123",
    channel: "dev",
    generatedAt: "2026-06-04T00:00:00.000Z",
    updateSource: "electron-updater",
    releasesUrl: "https://updates.example.com/codevalanche/latest.yml",
    autoUpdateReady: true,
    installer: {
      fileName: "Codevalanche Desktop Setup 0.1.1.exe",
      path: "C:/Codevalanche/dist-electron/Codevalanche Desktop Setup 0.1.1.exe",
      sizeBytes: 288000000,
      sha512: "new-hash",
    },
    ...input,
  }
}

function evidence(input: Partial<CodevalancheDesktopUpdateInstallEvidence> = {}): CodevalancheDesktopUpdateInstallEvidence {
  return {
    format: "codevalanche-desktop-update-install-smoke.v1",
    ok: true,
    appName: "Codevalanche Desktop",
    fromVersion: "0.1.0",
    toVersion: "0.1.1",
    fromCommit: "old123",
    toCommit: "new123",
    channel: "dev",
    generatedAt: "2026-06-04T00:01:00.000Z",
    releaseFeedUrl: "https://updates.example.com/codevalanche/latest.yml",
    installer: {
      fileName: "Codevalanche Desktop Setup 0.1.1.exe",
      path: "C:/Codevalanche/dist-electron/Codevalanche Desktop Setup 0.1.1.exe",
      sizeBytes: 288000000,
      sha512: "new-hash",
    },
    launch: {
      baseUrl: "http://127.0.0.1:3297",
      startPath: "/studio",
      checks: ["update_detected", "download_started", "install_completed", "post_update_launch", "studio_auth"],
    },
    ...input,
  }
}

test("parseCodevalancheDesktopUpdateInstallEvidence accepts valid evidence", () => {
  const parsed = parseCodevalancheDesktopUpdateInstallEvidence(evidence())

  assert.equal(parsed.ok, true)
  if (parsed.ok) {
    assert.equal(parsed.evidence.format, "codevalanche-desktop-update-install-smoke.v1")
    assert.equal(parsed.evidence.toVersion, "0.1.1")
  }
})

test("parseCodevalancheDesktopUpdateInstallEvidence rejects malformed evidence", () => {
  const parsed = parseCodevalancheDesktopUpdateInstallEvidence({
    format: "codevalanche-desktop-update-install-smoke.v1",
    ok: true,
  })

  assert.equal(parsed.ok, false)
  if (!parsed.ok) {
    assert.match(parsed.error, /missing_appName/)
    assert.match(parsed.error, /missing_installer/)
    assert.match(parsed.error, /missing_launch/)
  }
})

test("update install evidence matches the current release manifest", () => {
  assert.equal(
    doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest({
      evidence: evidence(),
      manifest: manifest(),
      releaseFeedUrl: "https://updates.example.com/codevalanche/latest.yml",
    }),
    true,
  )
})

test("buildCodevalancheDesktopUpdateInstallEvidence creates evidence that matches the manifest", () => {
  const built = buildCodevalancheDesktopUpdateInstallEvidence({
    manifest: manifest(),
    fromVersion: "0.1.0",
    fromCommit: "old123",
    releaseFeedUrl: "https://updates.example.com/codevalanche/latest.yml",
    launchBaseUrl: "http://127.0.0.1:3297",
    generatedAt: "2026-06-04T00:01:00.000Z",
  })

  assert.equal(built.toVersion, "0.1.1")
  assert.equal(built.toCommit, "new123")
  assert.equal(
    doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest({
      evidence: built,
      manifest: manifest(),
      releaseFeedUrl: "https://updates.example.com/codevalanche/latest.yml",
    }),
    true,
  )
})

test("buildCodevalancheDesktopUpdateInstallEvidence refuses fake transitions and local feeds", () => {
  assert.throws(
    () => buildCodevalancheDesktopUpdateInstallEvidence({
      manifest: manifest(),
      fromVersion: "0.1.1",
      fromCommit: "new123",
      releaseFeedUrl: "https://updates.example.com/codevalanche/latest.yml",
      launchBaseUrl: "http://127.0.0.1:3297",
    }),
    /invalid_fromVersion.*invalid_fromCommit/,
  )
  assert.throws(
    () => buildCodevalancheDesktopUpdateInstallEvidence({
      manifest: manifest({ releasesUrl: "https://localhost:3000/latest.yml" }),
      fromVersion: "0.1.0",
      fromCommit: "old123",
      launchBaseUrl: "http://127.0.0.1:3297",
    }),
    /release_feed_url_must_be_hosted_https/,
  )
})

test("update install evidence rejects stale target metadata", () => {
  assert.equal(
    doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest({
      evidence: evidence({ toCommit: "old-target" }),
      manifest: manifest(),
    }),
    false,
  )
  assert.equal(
    doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest({
      evidence: evidence({ installer: { ...evidence().installer, sha512: "old-hash" } }),
      manifest: manifest(),
    }),
    false,
  )
})

test("update install evidence requires an actual version and commit transition", () => {
  assert.equal(
    doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest({
      evidence: evidence({ fromVersion: "0.1.1" }),
      manifest: manifest(),
    }),
    false,
  )
  assert.equal(
    doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest({
      evidence: evidence({ fromCommit: "new123" }),
      manifest: manifest(),
    }),
    false,
  )
})

test("update install evidence requires post-update launch checks", () => {
  assert.equal(
    doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest({
      evidence: evidence({ launch: { ...evidence().launch, checks: ["update_detected"] } }),
      manifest: manifest(),
    }),
    false,
  )
})

test("update install evidence JSON is secret safe", () => {
  const json = JSON.stringify(evidence())

  assert.doesNotMatch(json, /sk-[A-Za-z0-9_-]+|ghp_[A-Za-z0-9_]+|API_KEY=|TOKEN=|SECRET=/i)
})

test("active release strategy and signed-preflight scripts consume update install evidence path", () => {
  const productScript = fs.readFileSync(path.join(root, "scripts/check-codevalanche-desktop-product-strategy.mts"), "utf8")
  const preflightScript = fs.readFileSync(path.join(root, "scripts/check-codevalanche-desktop-signed-release-preflight.mts"), "utf8")

  for (const script of [productScript, preflightScript]) {
    assert.match(script, /CODEVALANCHE_DESKTOP_UPDATE_INSTALL_EVIDENCE_PATH/)
    assert.match(script, /codevalanche-desktop-update-install-smoke\.json/)
    assert.match(script, /parseCodevalancheDesktopUpdateInstallEvidence/)
    assert.match(script, /doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest/)
  }
})

test("package scripts expose update install smoke evidence writer", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
  const script = fs.readFileSync(path.join(root, "scripts/write-codevalanche-desktop-update-install-smoke.mts"), "utf8")

  assert.match(pkg.scripts["desktop:tauri:update-install-smoke"], /write-codevalanche-desktop-update-install-smoke\.mts/)
  assert.match(script, /CODEVALANCHE_DESKTOP_UPDATE_INSTALL_FROM_VERSION/)
  assert.match(script, /CODEVALANCHE_DESKTOP_UPDATE_INSTALL_FROM_COMMIT/)
  assert.match(script, /doesCodevalancheDesktopUpdateInstallEvidenceMatchManifest/)
  assert.match(script, /codevalanche-desktop-update-install-smoke\.json/)
})
