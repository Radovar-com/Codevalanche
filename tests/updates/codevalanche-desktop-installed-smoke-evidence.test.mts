import assert from "node:assert/strict"
import test from "node:test"

import {
  doesCodevalancheDesktopInstalledSmokeEvidenceMatchManifest,
  parseCodevalancheDesktopInstalledSmokeEvidence,
  type CodevalancheDesktopInstalledSmokeEvidence,
} from "../../lib/desktop/codevalancheDesktopInstalledSmokeEvidence.ts"
import type { CodevalancheDesktopReleaseManifest } from "../../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

function manifest(input: Partial<CodevalancheDesktopReleaseManifest> = {}): CodevalancheDesktopReleaseManifest {
  return {
    appName: "Codevalanche Desktop",
    version: "0.1.0",
    commit: "abc123",
    channel: "dev",
    generatedAt: "2026-06-04T00:00:00.000Z",
    updateSource: "local-electron-builder",
    releasesUrl: "file:///C:/Codevalanche/dist-electron/Codevalanche%20Desktop%20Setup%200.1.0.exe",
    autoUpdateReady: false,
    installer: {
      fileName: "Codevalanche Desktop Setup 0.1.0.exe",
      path: "C:/Codevalanche/dist-electron/Codevalanche Desktop Setup 0.1.0.exe",
      sizeBytes: 288000000,
      sha512: "hash",
    },
    ...input,
  }
}

function evidence(input: Partial<CodevalancheDesktopInstalledSmokeEvidence> = {}): CodevalancheDesktopInstalledSmokeEvidence {
  return {
    format: "codevalanche-desktop-installed-smoke.v1",
    ok: true,
    appName: "Codevalanche Desktop",
    version: "0.1.0",
    commit: "abc123",
    channel: "dev",
    generatedAt: "2026-06-04T00:01:00.000Z",
    installer: {
      fileName: "Codevalanche Desktop Setup 0.1.0.exe",
      path: "C:/Codevalanche/dist-electron/Codevalanche Desktop Setup 0.1.0.exe",
      sizeBytes: 288000000,
      sha512: "hash",
    },
    launch: {
      baseUrl: "http://127.0.0.1:3297",
      startPath: "/studio",
      checks: ["installed_launch", "health", "studio_auth", "diagnostics"],
    },
    ...input,
  }
}

test("parseCodevalancheDesktopInstalledSmokeEvidence accepts valid evidence", () => {
  const parsed = parseCodevalancheDesktopInstalledSmokeEvidence(evidence())

  assert.equal(parsed.ok, true)
  if (parsed.ok) {
    assert.equal(parsed.evidence.format, "codevalanche-desktop-installed-smoke.v1")
    assert.equal(parsed.evidence.launch.startPath, "/studio")
  }
})

test("parseCodevalancheDesktopInstalledSmokeEvidence rejects malformed evidence", () => {
  const parsed = parseCodevalancheDesktopInstalledSmokeEvidence({
    format: "codevalanche-desktop-installed-smoke.v1",
    ok: true,
  })

  assert.equal(parsed.ok, false)
  if (!parsed.ok) {
    assert.match(parsed.error, /missing_appName/)
    assert.match(parsed.error, /missing_installer/)
    assert.match(parsed.error, /missing_launch/)
  }
})

test("installed smoke evidence matches the current release manifest", () => {
  assert.equal(
    doesCodevalancheDesktopInstalledSmokeEvidenceMatchManifest({
      evidence: evidence(),
      manifest: manifest(),
    }),
    true,
  )
})

test("installed smoke evidence rejects stale installer metadata", () => {
  assert.equal(
    doesCodevalancheDesktopInstalledSmokeEvidenceMatchManifest({
      evidence: evidence({ installer: { ...evidence().installer, sha512: "old-hash" } }),
      manifest: manifest(),
    }),
    false,
  )
  assert.equal(
    doesCodevalancheDesktopInstalledSmokeEvidenceMatchManifest({
      evidence: evidence({ commit: "old" }),
      manifest: manifest(),
    }),
    false,
  )
})

test("installed smoke evidence requires the installed launch checks", () => {
  assert.equal(
    doesCodevalancheDesktopInstalledSmokeEvidenceMatchManifest({
      evidence: evidence({ launch: { ...evidence().launch, checks: ["health"] } }),
      manifest: manifest(),
    }),
    false,
  )
})

test("installed smoke evidence JSON is secret safe", () => {
  const json = JSON.stringify(evidence())

  assert.doesNotMatch(json, /sk-[A-Za-z0-9_-]+|ghp_[A-Za-z0-9_]+|API_KEY=|TOKEN=|SECRET=/i)
})
