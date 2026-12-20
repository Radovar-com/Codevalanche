import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheDesktopUpdateStatusFromRuntimeInput,
  buildCodevalancheDesktopUpdateStatusFromFeed,
  buildCodevalancheDesktopUpdateStatusFromManifest,
  buildCodevalancheDesktopUpdateStatus,
  buildCodevalancheDesktopUpdateStatusFromEnv,
  compareCodevalancheDesktopVersions,
  parseCodevalancheDesktopUpdateFeed,
  parseCodevalancheDesktopReleaseManifest,
  sanitizeCodevalancheDesktopUpdateStatus,
} from "../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

test("compareCodevalancheDesktopVersions detects newer latest version", () => {
  assert.equal(compareCodevalancheDesktopVersions("0.1.0", "0.1.1"), 1)
  assert.equal(compareCodevalancheDesktopVersions("0.2.0", "0.1.9"), -1)
  assert.equal(compareCodevalancheDesktopVersions("v0.1.0", "0.1.0"), 0)
})

test("buildCodevalancheDesktopUpdateStatus reports available by version", () => {
  const status = buildCodevalancheDesktopUpdateStatus({
    currentVersion: "0.1.0",
    latestVersion: "0.1.1",
    currentCommit: "a",
    latestCommit: "a",
  })

  assert.equal(status.available, true)
  assert.equal(status.status, "update_available")
})

test("buildCodevalancheDesktopUpdateStatus reports available by commit", () => {
  const status = buildCodevalancheDesktopUpdateStatus({
    currentVersion: "0.1.0",
    latestVersion: "0.1.0",
    currentCommit: "a",
    latestCommit: "b",
  })

  assert.equal(status.available, true)
})

test("buildCodevalancheDesktopUpdateStatus does not report update when only current commit is unknown", () => {
  const status = buildCodevalancheDesktopUpdateStatus({
    currentVersion: "0.1.0",
    latestVersion: "0.1.0",
    currentCommit: undefined,
    latestCommit: "abc123",
  })

  assert.equal(status.currentCommit, "unknown")
  assert.equal(status.latestCommit, "abc123")
  assert.equal(status.available, false)
  assert.equal(status.status, "manual_check_only")
})

test("buildCodevalancheDesktopUpdateStatus keeps manual delivery despite an explicit auto-update input", () => {
  const status = buildCodevalancheDesktopUpdateStatus({
    currentVersion: "0.1.0",
    latestVersion: "0.1.0",
    currentCommit: "same",
    latestCommit: "same",
    autoUpdateEnabled: true,
  })

  assert.equal(status.available, false)
  assert.equal(status.autoUpdateEnabled, false)
  assert.equal(status.status, "manual_check_only")
})

test("runtime update status rejects ambient, feed, and manifest auto-update authority", async () => {
  const baseEnv = {
    CODEVALANCHE_DESKTOP_CURRENT_VERSION: "1.0.0",
    CODEVALANCHE_DESKTOP_LATEST_VERSION: "2.0.0",
  }
  const hostileInputs = [
    {
      env: {
        ...baseEnv,
        CODEVALANCHE_DESKTOP_AUTO_UPDATE_ENABLED: "1",
      },
    },
    {
      env: {
        ...baseEnv,
        CODEVALANCHE_DESKTOP_UPDATE_FEED_JSON: JSON.stringify({
          version: "2.0.0",
          autoUpdateReady: true,
          installer: { url: "https://updates.example.test/CodevalancheDesktopSetup.exe", sizeBytes: 1 },
        }),
      },
    },
    {
      env: {
        ...baseEnv,
        CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_JSON: JSON.stringify({
          appName: "Codevalanche Desktop",
          version: "2.0.0",
          commit: "manifest",
          channel: "latest",
          generatedAt: "2026-07-16T00:00:00.000Z",
          updateSource: "manifest",
          releasesUrl: "https://updates.example.test/releases",
          autoUpdateReady: true,
          installer: { fileName: "CodevalancheDesktopSetup.exe", path: "C:/updates/CodevalancheDesktopSetup.exe", sizeBytes: 1 },
        }),
      },
    },
  ]

  for (const input of hostileInputs) {
    const status = await buildCodevalancheDesktopUpdateStatusFromRuntimeInput(input)
    assert.equal(status.available, true)
    assert.equal(status.autoUpdateEnabled, false)
    assert.equal(status.status, "update_available")
  }
})

test("buildCodevalancheDesktopUpdateStatusFromEnv supports forced update flag", () => {
  const status = buildCodevalancheDesktopUpdateStatusFromEnv({
    CODEVALANCHE_DESKTOP_CURRENT_VERSION: "0.1.0",
    CODEVALANCHE_DESKTOP_UPDATE_AVAILABLE: "1",
  })

  assert.equal(status.available, true)
  assert.equal(status.status, "update_available")
})

test("runtime update status preserves the sanitized packaged build label across every source branch", async () => {
  const buildLabel = "dev.20260717-162000-48fbbdfc67fb secret=bad"
  const expectedBuildLabel = "dev.20260717-162000-48fbbdfc67fbsecretbad"
  const baseEnv = {
    CODEVALANCHE_DESKTOP_CURRENT_VERSION: "0.1.32",
    CODEVALANCHE_DESKTOP_COMMIT: "48fbbdfc",
    CODEVALANCHE_DESKTOP_BUILD_LABEL: buildLabel,
  }
  const scenarios = [
    { env: baseEnv },
    {
      env: {
        ...baseEnv,
        CODEVALANCHE_DESKTOP_UPDATE_FEED_JSON: JSON.stringify({
          buildLabel: "remote.forged",
          version: "0.1.32",
          commit: "48fbbdfc",
          installer: { url: "file:///C:/Codevalanche/CodevalancheDesktopSetup.exe", sizeBytes: 1 },
        }),
      },
    },
    {
      env: {
        ...baseEnv,
        CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_JSON: JSON.stringify({
          appName: "Codevalanche Desktop",
          buildLabel: "manifest.forged",
          version: "0.1.32",
          commit: "48fbbdfc",
          channel: "dev",
          generatedAt: "2026-07-17T00:00:00.000Z",
          updateSource: "manifest",
          releasesUrl: "file:///C:/Codevalanche/CodevalancheDesktopSetup.exe",
          autoUpdateReady: false,
          installer: { fileName: "CodevalancheDesktopSetup.exe", path: "C:/Codevalanche/CodevalancheDesktopSetup.exe", sizeBytes: 1 },
        }),
      },
    },
  ]

  for (const scenario of scenarios) {
    const status = await buildCodevalancheDesktopUpdateStatusFromRuntimeInput(scenario)
    assert.equal(status.buildLabel, expectedBuildLabel)
  }

  const unlabeled = await buildCodevalancheDesktopUpdateStatusFromRuntimeInput({
    env: { CODEVALANCHE_DESKTOP_CURRENT_VERSION: "0.1.32", CODEVALANCHE_DESKTOP_COMMIT: "48fbbdfc" },
  })
  assert.equal(Object.hasOwn(unlabeled, "buildLabel"), false)
})

test("sanitizeCodevalancheDesktopUpdateStatus removes suspicious commit characters", () => {
  const status = sanitizeCodevalancheDesktopUpdateStatus(buildCodevalancheDesktopUpdateStatus({
    buildLabel: "dev.20260717-test secret=bad",
    currentCommit: "abc123 secret=bad",
    latestCommit: "def456!",
  }))

  assert.equal(JSON.stringify(status).includes("secret=bad"), false)
  assert.equal(status.buildLabel, "dev.20260717-testsecretbad")
  assert.equal(status.currentCommit, "abc123secretbad")
  assert.equal(status.latestCommit, "def456")
})

test("parseCodevalancheDesktopReleaseManifest accepts a generated installer manifest", () => {
  const parsed = parseCodevalancheDesktopReleaseManifest({
    appName: "Codevalanche Desktop",
    version: "v0.1.1",
    commit: "abc123",
    channel: "dev",
    generatedAt: "2026-06-03T00:00:00.000Z",
    updateSource: "local-electron-builder",
    releasesUrl: "file:///C:/Codevalanche/Codevalanche%20Desktop%20Setup%200.1.1.exe",
    autoUpdateReady: false,
    installer: {
      fileName: "Codevalanche Desktop Setup 0.1.1.exe",
      path: "C:/Codevalanche/Codevalanche Desktop Setup 0.1.1.exe",
      sizeBytes: 123,
      sha512: "hash",
    },
  })

  assert.equal(parsed.ok, true)
  assert.equal(parsed.manifest.version, "0.1.1")
  assert.equal(parsed.manifest.commit, "abc123")
})

test("parseCodevalancheDesktopReleaseManifest rejects incomplete manifests", () => {
  const parsed = parseCodevalancheDesktopReleaseManifest({
    appName: "Codevalanche Desktop",
    version: "0.1.1",
  })

  assert.equal(parsed.ok, false)
  assert.match(parsed.error, /missing_installer/)
})

test("buildCodevalancheDesktopUpdateStatusFromManifest reports local installer update", () => {
  const parsed = parseCodevalancheDesktopReleaseManifest({
    appName: "Codevalanche Desktop",
    version: "0.1.1",
    commit: "abc123",
    channel: "dev",
    generatedAt: "2026-06-03T00:00:00.000Z",
    updateSource: "local-electron-builder",
    releasesUrl: "file:///C:/Codevalanche/Codevalanche%20Desktop%20Setup%200.1.1.exe",
    autoUpdateReady: false,
    installer: {
      fileName: "Codevalanche Desktop Setup 0.1.1.exe",
      path: "C:/Codevalanche/Codevalanche Desktop Setup 0.1.1.exe",
      sizeBytes: 123,
    },
  })
  assert.equal(parsed.ok, true)

  const status = buildCodevalancheDesktopUpdateStatusFromManifest({
    currentVersion: "0.1.0",
    currentCommit: "old",
    manifest: parsed.manifest,
  })

  assert.equal(status.available, true)
  assert.equal(status.latestVersion, "0.1.1")
  assert.equal(status.latestCommit, "abc123")
  assert.equal(status.updateSource, "local-electron-builder")
  assert.equal(status.autoUpdateEnabled, false)
})

test("buildCodevalancheDesktopUpdateStatusFromManifest does not report same-version local manifest as update when current commit is unknown", () => {
  const parsed = parseCodevalancheDesktopReleaseManifest({
    appName: "Codevalanche Desktop",
    version: "0.1.0",
    commit: "abc123",
    channel: "dev",
    generatedAt: "2026-06-03T00:00:00.000Z",
    updateSource: "local-electron-builder",
    releasesUrl: "file:///C:/Codevalanche/Codevalanche%20Desktop%20Setup%200.1.0.exe",
    autoUpdateReady: false,
    installer: {
      fileName: "Codevalanche Desktop Setup 0.1.0.exe",
      path: "C:/Codevalanche/Codevalanche Desktop Setup 0.1.0.exe",
      sizeBytes: 123,
    },
  })
  assert.equal(parsed.ok, true)

  const status = buildCodevalancheDesktopUpdateStatusFromManifest({
    currentVersion: "0.1.0",
    currentCommit: undefined,
    manifest: parsed.manifest,
  })

  assert.equal(status.available, false)
  assert.equal(status.status, "manual_check_only")
})

test("parseCodevalancheDesktopUpdateFeed accepts future update feed files", () => {
  const parsed = parseCodevalancheDesktopUpdateFeed({
    appName: "Codevalanche Desktop",
    version: "v0.2.0",
    commit: "feed123",
    channel: "dev",
    releasedAt: "2026-06-03T00:00:00.000Z",
    updateSource: "local-feed",
    releasesUrl: "file:///C:/Codevalanche/releases",
    autoUpdateReady: false,
    files: [
      {
        fileName: "Codevalanche Desktop Setup 0.2.0.exe",
        url: "file:///C:/Codevalanche/releases/Codevalanche%20Desktop%20Setup%200.2.0.exe",
        sizeBytes: 456,
        sha512: "hash",
      },
    ],
  })

  assert.equal(parsed.ok, true)
  assert.equal(parsed.feed.version, "0.2.0")
  assert.equal(parsed.feed.commit, "feed123")
  assert.equal(parsed.feed.downloadUrl, "file:///C:/Codevalanche/releases/Codevalanche%20Desktop%20Setup%200.2.0.exe")
  assert.equal(parsed.feed.fileName, "Codevalanche Desktop Setup 0.2.0.exe")
})

test("parseCodevalancheDesktopUpdateFeed rejects feeds without download URL", () => {
  const parsed = parseCodevalancheDesktopUpdateFeed({
    appName: "Codevalanche Desktop",
    version: "0.2.0",
  })

  assert.equal(parsed.ok, false)
  assert.match(parsed.error, /missing_download_url/)
})

test("buildCodevalancheDesktopUpdateStatusFromFeed exposes check-only update metadata", () => {
  const parsed = parseCodevalancheDesktopUpdateFeed({
    version: "0.2.0",
    commit: "feed123",
    updateSource: "local-feed",
    autoUpdateReady: false,
    installer: {
      path: "C:\\Codevalanche\\Codevalanche Desktop Setup 0.2.0.exe",
      sizeBytes: 456,
    },
  })
  assert.equal(parsed.ok, true)

  const status = buildCodevalancheDesktopUpdateStatusFromFeed({
    currentVersion: "0.1.0",
    currentCommit: "old",
    feed: parsed.feed,
  })

  assert.equal(status.available, true)
  assert.equal(status.autoUpdateEnabled, false)
  assert.equal(status.status, "update_available")
  assert.equal(status.updateSource, "local-feed")
  assert.equal(status.downloadUrl, "C:\\Codevalanche\\Codevalanche Desktop Setup 0.2.0.exe")
})

test("buildCodevalancheDesktopUpdateStatusFromFeed avoids same-version phantom update when commit is unknown", () => {
  const parsed = parseCodevalancheDesktopUpdateFeed({
    version: "0.1.0",
    commit: "feed123",
    installer: {
      url: "file:///C:/Codevalanche/Codevalanche%20Desktop%20Setup%200.1.0.exe",
      sizeBytes: 456,
    },
  })
  assert.equal(parsed.ok, true)

  const status = buildCodevalancheDesktopUpdateStatusFromFeed({
    currentVersion: "0.1.0",
    currentCommit: undefined,
    feed: parsed.feed,
  })

  assert.equal(status.available, false)
  assert.equal(status.status, "manual_check_only")
})

test("buildCodevalancheDesktopUpdateStatusFromRuntimeInput prefers feed JSON over manifest/env", async () => {
  const status = await buildCodevalancheDesktopUpdateStatusFromRuntimeInput({
    env: {
      CODEVALANCHE_DESKTOP_CURRENT_VERSION: "0.1.0",
      CODEVALANCHE_DESKTOP_COMMIT: "current",
      CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_JSON: JSON.stringify({
        appName: "Codevalanche Desktop",
        version: "9.9.9",
        commit: "manifest",
        channel: "dev",
        generatedAt: "2026-06-03T00:00:00.000Z",
        updateSource: "manifest",
        releasesUrl: "file:///manifest.exe",
        autoUpdateReady: false,
        installer: { fileName: "manifest.exe", path: "C:/manifest.exe", sizeBytes: 1 },
      }),
      CODEVALANCHE_DESKTOP_UPDATE_FEED_JSON: JSON.stringify({
        version: "0.2.0",
        commit: "feed",
        updateSource: "feed-json",
        installer: { url: "file:///feed.exe", sizeBytes: 1 },
      }),
    },
  })

  assert.equal(status.available, true)
  assert.equal(status.latestVersion, "0.2.0")
  assert.equal(status.latestCommit, "feed")
  assert.equal(status.updateSource, "feed-json")
  assert.equal(status.downloadUrl, "file:///feed.exe")
})

test("buildCodevalancheDesktopUpdateStatusFromRuntimeInput reads feed path through injected file reader", async () => {
  const status = await buildCodevalancheDesktopUpdateStatusFromRuntimeInput({
    env: {
      CODEVALANCHE_DESKTOP_CURRENT_VERSION: "0.1.0",
      CODEVALANCHE_DESKTOP_UPDATE_FEED_PATH: "C:/updates/feed.json",
    },
    readTextFile: (filePath) => {
      assert.equal(filePath, "C:/updates/feed.json")
      return JSON.stringify({
        version: "0.3.0",
        commit: "pathfeed",
        installer: { path: "C:\\updates\\Codevalanche Desktop Setup 0.3.0.exe", sizeBytes: 1 },
      })
    },
  })

  assert.equal(status.available, true)
  assert.equal(status.latestVersion, "0.3.0")
  assert.equal(status.downloadUrl, "C:\\updates\\Codevalanche Desktop Setup 0.3.0.exe")
})

test("buildCodevalancheDesktopUpdateStatusFromRuntimeInput reads feed URL through injected fetch", async () => {
  const status = await buildCodevalancheDesktopUpdateStatusFromRuntimeInput({
    env: {
      CODEVALANCHE_DESKTOP_CURRENT_VERSION: "0.1.0",
      CODEVALANCHE_DESKTOP_UPDATE_FEED_URL: "https://updates.example.test/codevalanche.json",
    },
    fetchJson: async (url) => {
      assert.equal(url, "https://updates.example.test/codevalanche.json")
      return {
        version: "0.4.0",
        commit: "urlfeed",
        files: [{ url: "https://updates.example.test/CodevalancheDesktopSetup.exe", sizeBytes: 1 }],
      }
    },
  })

  assert.equal(status.available, true)
  assert.equal(status.latestVersion, "0.4.0")
  assert.equal(status.downloadUrl, "https://updates.example.test/CodevalancheDesktopSetup.exe")
})

test("buildCodevalancheDesktopUpdateStatusFromRuntimeInput falls back safely on malformed feed", async () => {
  const status = await buildCodevalancheDesktopUpdateStatusFromRuntimeInput({
    env: {
      CODEVALANCHE_DESKTOP_CURRENT_VERSION: "0.1.0",
      CODEVALANCHE_DESKTOP_UPDATE_FEED_JSON: "{not json",
      CODEVALANCHE_DESKTOP_UPDATE_AVAILABLE: "1",
    },
  })

  assert.equal(status.available, true)
  assert.equal(status.updateSource, "manual-release")
  assert.equal(status.latestVersion, "0.1.0")
})
