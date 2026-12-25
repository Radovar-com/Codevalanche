import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  synchronizeGeneratedTextFile,
  withRestoredFileBytes,
  writePayloadPathBudget,
} from "../../scripts/codevalanche-desktop-tauri-build-files.mjs"
import {
  assertCodevalancheDesktopTauriReleaseBinding,
  resolveCodevalancheDesktopTauriReleaseBindingState,
} from "../../scripts/codevalanche-desktop-tauri-release-binding.mjs"
import { verifyCodevalancheDesktopNsisArtifact } from "../../scripts/verify-codevalanche-desktop-nsis-artifact.mjs"
import { writeCleanDefenderScanReceiptFixture } from "../_helpers/codevalancheDesktopDefenderReceiptFixture.mjs"
import { writeGreenDailyProbeReceiptFixtures } from "../_helpers/codevalancheDailyProbeReceiptFixture.mjs"

const HEAD = "a".repeat(40)
const SHA512 = Buffer.alloc(64, 7).toString("base64")
const repoRoot = fileURLToPath(new URL("../..", import.meta.url))

test("NSIS release verification ignores dirty submodule worktrees but still binds the superproject", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-nsis-submodule-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const child = path.join(root, "child")
  const parent = path.join(root, "parent")
  const output = path.join(root, "output")
  const installerName = "Codevalanche-Desktop-Setup-0.2.0-dev.bound.exe"

  await mkdir(child)
  git(child, "init")
  git(child, "config", "user.name", "Release Test")
  git(child, "config", "user.email", "release-test@example.invalid")
  await writeFile(path.join(child, "payload.txt"), "committed\n", "utf8")
  git(child, "add", "payload.txt")
  git(child, "commit", "-m", "child baseline")

  await mkdir(parent)
  git(parent, "init")
  git(parent, "config", "user.name", "Release Test")
  git(parent, "config", "user.email", "release-test@example.invalid")
  git(parent, "-c", "protocol.file.allow=always", "submodule", "add", child, "nested")
  git(parent, "commit", "-am", "parent baseline")
  const head = git(parent, "rev-parse", "HEAD")
  await writeFile(path.join(parent, "nested", "payload.txt"), "dirty child only\n", "utf8")

  await mkdir(output)
  await writeFile(path.join(output, installerName), "installer-bytes", "utf8")
  const report = verifyCodevalancheDesktopNsisArtifact({
    outputRoot: output,
    expectedName: installerName,
    expectedHead: head,
    repoRoot: parent,
  })

  assert.equal(report.ok, true, report.errors.join(", "))
  assert.deepEqual(report.errors, [])
})

test("unpacked staging replaces a configured stale payload with current build bytes", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-unpacked-stale-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cargoOutputRoot = path.join(root, "cargo", "release")
  const configuredStageParent = path.join(root, "configured")
  await mkdir(path.join(cargoOutputRoot, "resources"), { recursive: true })
  await mkdir(configuredStageParent, { recursive: true })
  await writeFile(path.join(cargoOutputRoot, "codevalanche.exe"), "current-executable", "utf8")
  await writeFile(path.join(cargoOutputRoot, "resources", "current.txt"), "current-resource", "utf8")
  await writeFile(path.join(configuredStageParent, "stale.txt"), "stale-resource", "utf8")

  const stage = await loadUnpackedStager()
  const stagedRoot = stage({ cargoOutputRoot, stageParent: configuredStageParent })

  assert.notEqual(path.resolve(stagedRoot), path.resolve(configuredStageParent))
  assert.equal(await readFile(path.join(stagedRoot, "Codevalanche.exe"), "utf8"), "current-executable")
  assert.equal(await readFile(path.join(stagedRoot, "resources", "current.txt"), "utf8"), "current-resource")
  await assert.rejects(readFile(path.join(stagedRoot, "stale.txt"), "utf8"), /ENOENT/u)
})

test("unpacked staging gives concurrent invocations disjoint roots", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-unpacked-isolation-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cargoOutputRoot = path.join(root, "cargo", "release")
  const stageParent = path.join(root, "staging")
  await mkdir(path.join(cargoOutputRoot, "resources"), { recursive: true })
  await writeFile(path.join(cargoOutputRoot, "codevalanche.exe"), "current-executable", "utf8")
  await writeFile(path.join(cargoOutputRoot, "resources", "current.txt"), "current-resource", "utf8")

  const stage = await loadUnpackedStager()
  const first = stage({ cargoOutputRoot, stageParent })
  const second = stage({ cargoOutputRoot, stageParent })

  assert.notEqual(path.resolve(first), path.resolve(second))
  assert.equal(await readFile(path.join(first, "resources", "current.txt"), "utf8"), "current-resource")
  assert.equal(await readFile(path.join(second, "resources", "current.txt"), "utf8"), "current-resource")
})

test("public publisher supports controlled git and gh process boundaries without ambient network access", async (t) => {
  const fixture = await createPublisherFixture(t)
  const result = runPublisher(fixture)

  assert.equal(result.status, 0, result.stderr)
  const calls = (await readFile(fixture.ghLogPath, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  // Owner 20 Oct 2026 (each EXE its own higher number): the first call is the
  // read-only look at the channel's live feed, then the release lookup.
  assert.deepEqual(calls[0]?.slice(0, 3), ["release", "download", "update-feed-dev"])
  assert.equal(calls[1]?.[0], "release")
  assert.equal(calls[1]?.[1], "view")
  // The feed is still the last ASSET to land on the versioned release, and
  // publishing the draft is the last call that touches it: until that edit
  // returns no client can see the release.
  // APP-03: a dev release is published with --latest=false (releases/latest
  // belongs to stable), and only then is the rolling update-feed-dev release,
  // which dev clients read, refreshed with the same feed as the very last call.
  const publishIndex = calls.findIndex((call) => call[0] === "release" && call[1] === "edit")
  assert.notEqual(publishIndex, -1, "the draft is published")
  assert.ok(calls[publishIndex].includes("--draft=false"), "the edit takes the release out of draft")
  assert.ok(calls[publishIndex].includes("--latest=false"), "a dev release never becomes Latest")
  const ghUploads = calls.slice(0, publishIndex).filter((call) => call[0] === "release" && call[1] === "upload")
  assert.equal(ghUploads.at(-1)?.[3], fixture.feedPath, "the feed is still the last asset uploaded")
  assert.ok(calls.slice(publishIndex + 1).every((call) => call[2] === "update-feed-dev"), "after publishing only the rolling dev feed is touched")
  assert.deepEqual(calls.at(-1)?.slice(0, 4), ["release", "upload", "update-feed-dev", fixture.feedPath], "the rolling dev feed is refreshed last")
})

test("public publisher never reuses stale bytes under the feed asset alias", async (t) => {
  const fixture = await createPublisherFixture(t)
  await writeFile(fixture.assetPath, "stale-installer-bytes", "utf8")

  const result = runPublisher(fixture)

  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(await readFile(fixture.assetPath), await readFile(fixture.installerPath))
})

test("public publisher binds the complete feed to the chosen release destination", async (t) => {
  const cases: Array<{
    label: string
    mutate: (feed: Record<string, any>) => void
    env?: Record<string, string>
    error: RegExp
  }> = [
    {
      label: "channel",
      mutate: (feed) => { feed.channel = "stable" },
      error: /feed channel.*release channel/u,
    },
    {
      label: "rollout stage",
      mutate: (feed) => { feed.rolloutStage = "early" },
      error: /rollout stage invalid/u,
    },
    {
      label: "installer file name",
      mutate: (feed) => { feed.installer.fileName = "other.exe" },
      error: /installer file name/u,
    },
    {
      label: "installer size",
      mutate: (feed) => { feed.installer.sizeBytes += 1 },
      error: /installer bytes/u,
    },
    {
      label: "installer hash",
      mutate: (feed) => { feed.installer.sha512 = Buffer.alloc(64, 9).toString("base64") },
      error: /installer bytes/u,
    },
    {
      label: "repository URL",
      mutate: (feed) => { feed.installer.url = feed.installer.url.replace("release-owner", "other-owner") },
      error: /installer URL/u,
    },
    {
      label: "releases URL",
      mutate: (feed) => { feed.releasesUrl = feed.releasesUrl.replace("release-owner", "other-owner") },
      error: /releases URL/u,
    },
    {
      label: "release tag URL",
      mutate: (feed) => { feed.installer.url = feed.installer.url.replace("v0.2.0", "v9.9.9") },
      error: /installer URL/u,
    },
    {
      label: "asset URL",
      mutate: (feed) => { feed.installer.url = feed.installer.url.replace(/[^/]+$/u, "other.exe") },
      error: /installer URL/u,
    },
    {
      label: "unsafe repository destination",
      mutate: () => {},
      env: { CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO: "release-owner/release-assets/extra" },
      error: /release repository invalid/u,
    },
    {
      label: "unsafe release tag",
      mutate: () => {},
      env: { CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_TAG: "v0.2.0/other" },
      error: /release tag invalid/u,
    },
  ]

  for (const entry of cases) {
    const fixture = await createPublisherFixture(t)
    const feed = structuredClone(fixture.feed) as Record<string, any>
    entry.mutate(feed)
    await writeFile(fixture.feedPath, `${JSON.stringify(feed, null, 2)}\n`, "utf8")

    const result = runPublisher(fixture, entry.env)

    assert.notEqual(result.status, 0, `${entry.label} unexpectedly reached upload`)
    assert.match(result.stderr, entry.error, entry.label)
  }
})

test("Tauri CLI scratch edits restore the exact tracked bytes on success and failure", async (t) => {
  const root = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(path.join(os.tmpdir(), "codevalanche-tauri-files-")))
  t.after(async () => import("node:fs/promises").then(({ rm }) => rm(root, { recursive: true, force: true })))
  const file = path.join(root, "Cargo.toml")
  const original = Buffer.from("[package]\r\nversion = \"0.2.0\"\r\n", "utf8")
  await writeFile(file, original)

  await withRestoredFileBytes(file, async () => {
    await writeFile(file, "[package]\nversion = \"9.9.9\"\n", "utf8")
  })
  assert.deepEqual(await readFile(file), original)

  await assert.rejects(
    withRestoredFileBytes(file, async () => {
      await writeFile(file, "broken\n", "utf8")
      throw new Error("synthetic_tauri_failure")
    }),
    /synthetic_tauri_failure/u,
  )
  assert.deepEqual(await readFile(file), original)

  const missing = path.join(root, "missing.toml")
  await assert.rejects(
    withRestoredFileBytes(missing, async () => {
      throw new Error("synthetic_missing_file_failure")
    }),
    /synthetic_missing_file_failure/u,
  )
})

test("generated Tauri includes preserve checkout line endings and skip equivalent rewrites", async (t) => {
  const root = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(path.join(os.tmpdir(), "codevalanche-tauri-generated-")))
  t.after(async () => import("node:fs/promises").then(({ rm }) => rm(root, { recursive: true, force: true })))
  const file = path.join(root, "payload-path-budget.generated.nsh")
  const original = Buffer.from("; generated\r\n!define BUDGET 79\r\n", "utf8")
  await writeFile(file, original)

  const equivalent = synchronizeGeneratedTextFile(file, "; generated\n!define BUDGET 79\n")
  assert.deepEqual(equivalent, { changed: false, lineEnding: "\r\n" })
  assert.deepEqual(await readFile(file), original)

  const changed = synchronizeGeneratedTextFile(file, "; generated\n!define BUDGET 80\n")
  assert.deepEqual(changed, { changed: true, lineEnding: "\r\n" })
  assert.equal((await readFile(file, "utf8")), "; generated\r\n!define BUDGET 80\r\n")
})

test("the NSIS path budget changes only when the longest payload path length changes", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-tauri-path-budget-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const payload = path.join(root, "payload")
  const include = path.join(root, "payload-path-budget.generated.nsh")
  await mkdir(payload)
  await writeFile(path.join(payload, "chunk-a.js"), "first asset")
  const first = writePayloadPathBudget(payload, include)
  const original = await readFile(include)
  assert.equal(first.generatedFileChanged, true)

  await rename(path.join(payload, "chunk-a.js"), path.join(payload, "chunk-b.js"))
  const equivalent = writePayloadPathBudget(payload, include)
  assert.equal(equivalent.deepestRelative, "chunk-b.js")
  assert.equal(equivalent.generatedFileChanged, false)
  assert.deepEqual(await readFile(include), original)

  await rename(path.join(payload, "chunk-b.js"), path.join(payload, "chunk-longer.js"))
  const longer = writePayloadPathBudget(payload, include)
  assert.equal(longer.generatedFileChanged, true)
  assert.equal(longer.maxInstallRoot, first.maxInstallRoot - 5)
  assert.match(await readFile(include, "utf8"), /MAX_INSTALL_ROOT_LENGTH 243/u)
})

test("dirty and rehearsal Tauri builds are never release-bindable", () => {
  assert.deepEqual(
    resolveCodevalancheDesktopTauriReleaseBindingState({ rehearsal: false, allowDirtyLocalBuild: false }),
    { releaseBindable: true },
  )
  assert.deepEqual(
    resolveCodevalancheDesktopTauriReleaseBindingState({ rehearsal: true, allowDirtyLocalBuild: false }),
    { releaseBindable: false },
  )
  assert.deepEqual(
    resolveCodevalancheDesktopTauriReleaseBindingState({ rehearsal: false, allowDirtyLocalBuild: true }),
    { releaseBindable: false },
  )
})

test("public release metadata must match one exact release-bindable Tauri build receipt", () => {
  const manifest = validManifest()
  const receipt = validReceipt()

  assert.deepEqual(
    assertCodevalancheDesktopTauriReleaseBinding({ manifest, receipt }),
    {
      commit: HEAD,
      version: "0.2.0",
      buildLabel: "dev.bound",
      channel: "dev",
      installer: manifest.installer,
    },
  )

  const invalidCases: Array<[string, Record<string, unknown>, RegExp]> = [
    ["rehearsal receipt", { ...receipt, rehearsal: true, releaseBindable: false }, /release_receipt_not_bindable/u],
    ["short manifest commit", { ...manifest, commit: "abc123" }, /release_manifest_commit_invalid/u],
    ["different commit", { ...receipt, commit: "b".repeat(40) }, /release_commit_mismatch/u],
    ["different version", { ...receipt, version: "0.2.1" }, /release_version_mismatch/u],
    ["different label", { ...receipt, buildLabel: "dev.other" }, /release_build_label_mismatch/u],
    ["different channel", { ...receipt, channel: "stable" }, /release_channel_mismatch/u],
    [
      "different installer bytes",
      { ...receipt, installer: { ...receipt.installer, sha512: Buffer.alloc(64, 8).toString("base64") } },
      /release_installer_sha512_mismatch/u,
    ],
  ]

  for (const [label, mutated, error] of invalidCases) {
    const input = label.includes("manifest")
      ? { manifest: mutated, receipt }
      : { manifest, receipt: mutated }
    assert.throws(() => assertCodevalancheDesktopTauriReleaseBinding(input), error, label)
  }

  for (const invalidChannel of ["nightly", "Stable", " stable "]) {
    assert.throws(
      () => assertCodevalancheDesktopTauriReleaseBinding({
        manifest: { ...manifest, channel: invalidChannel },
        receipt: { ...receipt, channel: invalidChannel },
      }),
      /release_channel_invalid/u,
      `channel ${JSON.stringify(invalidChannel)} must not enter a release binding`,
    )
  }
})

test("standalone build-info generation records the full Git commit", async (t) => {
  const root = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(path.join(os.tmpdir(), "codevalanche-build-info-")))
  t.after(async () => import("node:fs/promises").then(({ rm }) => rm(root, { recursive: true, force: true })))
  const outputPath = path.join(root, "build-info.json")
  const result = spawnSync(process.execPath, ["scripts/write-codevalanche-desktop-build-info.mjs"], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      CODEVALANCHE_DESKTOP_BUILD_INFO_PATH: outputPath,
      CODEVALANCHE_DESKTOP_COMMIT: "",
    },
    windowsHide: true,
  })
  assert.equal(result.status, 0, result.stderr)
  const buildInfo = JSON.parse(await readFile(outputPath, "utf8"))
  assert.match(buildInfo.commit, /^[0-9a-f]{40}$/u)
  assert.equal(buildInfo.processSupervisor.gitSha, buildInfo.commit)
})

test("update manifests reject a build-info commit different from the requested release commit", async (t) => {
  const root = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(path.join(os.tmpdir(), "codevalanche-update-manifest-")))
  t.after(async () => import("node:fs/promises").then(({ rm }) => rm(root, { recursive: true, force: true })))
  const installerName = "Codevalanche-Desktop-Setup-0.2.0-dev.bound.exe"
  const buildInfoPath = path.join(root, "build-info.json")
  await writeFile(path.join(root, installerName), "installer-bytes", "utf8")
  await writeFile(path.join(root, "latest.yml"), `sha512: ${SHA512}\n`, "utf8")
  await writeFile(buildInfoPath, `${JSON.stringify({
    version: "0.2.0",
    buildLabel: "dev.bound",
    commit: HEAD,
    channel: "dev",
  })}\n`, "utf8")

  const result = spawnSync(process.execPath, ["scripts/write-codevalanche-desktop-update-manifest.mjs"], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      CODEVALANCHE_DESKTOP_BUILD_INFO_PATH: buildInfoPath,
      CODEVALANCHE_DESKTOP_COMMIT: "b".repeat(40),
      CODEVALANCHE_DESKTOP_CURRENT_VERSION: "0.2.0",
      CODEVALANCHE_DESKTOP_BUILD_LABEL: "dev.bound",
      CODEVALANCHE_DESKTOP_INSTALLER_NAME: installerName,
      CODEVALANCHE_DESKTOP_DIST_DIR: root,
    },
    windowsHide: true,
  })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /update_manifest_build_info_commit_mismatch/u)
})

test("the public update feed refuses metadata without its exact Tauri build receipt", async (t) => {
  const root = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(path.join(os.tmpdir(), "codevalanche-update-feed-")))
  t.after(async () => import("node:fs/promises").then(({ rm }) => rm(root, { recursive: true, force: true })))
  const manifestPath = path.join(root, "creator-desktop-update-manifest.json")
  const feedPath = path.join(root, "feed.json")
  await writeFile(manifestPath, `${JSON.stringify(validManifest())}\n`, "utf8")

  const missingReceipt = runUpdateFeed(root, manifestPath, feedPath)
  assert.notEqual(missingReceipt.status, 0)
  assert.match(missingReceipt.stderr, /update-feed.*build receipt missing/u)

  await writeFile(
    path.join(root, "codevalanche-desktop-tauri-build-receipt.json"),
    `${JSON.stringify(validReceipt())}\n`,
    "utf8",
  )
  const valid = runUpdateFeed(root, manifestPath, feedPath)
  assert.equal(valid.status, 0, valid.stderr)
  const feed = JSON.parse(await readFile(feedPath, "utf8"))
  assert.equal(feed.commit, HEAD)
  assert.equal(feed.channel, "dev")

  const wrongChannel = runUpdateFeed(root, manifestPath, feedPath, "stable")
  assert.notEqual(wrongChannel.status, 0)
  assert.match(wrongChannel.stderr, /release_channel_mismatch/u)
})

test("release metadata writers reject channels outside the product allowlist", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-release-channel-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const buildInfoPath = path.join(root, "build-info.json")
  const buildInfo = spawnSync(process.execPath, ["scripts/write-codevalanche-desktop-build-info.mjs"], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      CODEVALANCHE_DESKTOP_BUILD_INFO_PATH: buildInfoPath,
      CODEVALANCHE_DESKTOP_RELEASE_CHANNEL: "nightly",
    },
    windowsHide: true,
  })
  assert.notEqual(buildInfo.status, 0)
  assert.match(buildInfo.stderr, /release_channel_invalid/u)

  const installerName = "Codevalanche-Desktop-Setup-0.2.0-dev.bound.exe"
  await writeFile(path.join(root, installerName), "installer-bytes", "utf8")
  await writeFile(path.join(root, "latest.yml"), `sha512: ${SHA512}\n`, "utf8")
  const manifest = spawnSync(process.execPath, ["scripts/write-codevalanche-desktop-update-manifest.mjs"], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      CODEVALANCHE_DESKTOP_BUILD_INFO_PATH: path.join(root, "missing-build-info.json"),
      CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH: path.join(root, "manifest.json"),
      CODEVALANCHE_DESKTOP_COMMIT: HEAD,
      CODEVALANCHE_DESKTOP_CURRENT_VERSION: "0.2.0",
      CODEVALANCHE_DESKTOP_BUILD_LABEL: "dev.bound",
      CODEVALANCHE_DESKTOP_INSTALLER_NAME: installerName,
      CODEVALANCHE_DESKTOP_DIST_DIR: root,
      CODEVALANCHE_DESKTOP_RELEASE_CHANNEL: "nightly",
    },
    windowsHide: true,
  })
  assert.notEqual(manifest.status, 0)
  assert.match(manifest.stderr, /release_channel_invalid/u)
})

function validManifest() {
  return {
    appName: "Codevalanche",
    version: "0.2.0",
    buildLabel: "dev.bound",
    commit: HEAD,
    channel: "dev",
    installer: {
      fileName: "Codevalanche-Desktop-Setup-0.2.0-dev.bound.exe",
      sizeBytes: 4096,
      sha512: SHA512,
    },
  }
}

function validReceipt() {
  return {
    schema: "codevalanche.desktop.tauri-build-receipt@1",
    shell: "tauri",
    payloadProfile: "full",
    rehearsal: false,
    releaseBindable: true,
    commit: HEAD,
    version: "0.2.0",
    buildLabel: "dev.bound",
    channel: "dev",
    installer: {
      fileName: "Codevalanche-Desktop-Setup-0.2.0-dev.bound.exe",
      sizeBytes: 4096,
      sha512: SHA512,
    },
  }
}

function runUpdateFeed(distDir: string, manifestPath: string, feedPath: string, channel?: string) {
  return spawnSync(process.execPath, ["scripts/write-codevalanche-desktop-update-feed.mjs"], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      CODEVALANCHE_DESKTOP_DIST_DIR: distDir,
      CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH: manifestPath,
      CODEVALANCHE_DESKTOP_UPDATE_FEED_PATH: feedPath,
      ...(channel ? { CODEVALANCHE_DESKTOP_RELEASE_CHANNEL: channel } : {}),
    },
    windowsHide: true,
  })
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  }).trim()
}

async function loadUnpackedStager(): Promise<(input: {
  cargoOutputRoot: string
  stageParent: string
}) => string> {
  const moduleUrl = pathToFileURL(path.join(repoRoot, "scripts", "codevalanche-desktop-tauri-unpacked-staging.mjs")).href
  let candidate: unknown
  try {
    candidate = (await import(moduleUrl)).stageCodevalancheDesktopTauriUnpackedPayload
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error
  }
  assert.equal(
    typeof candidate,
    "function",
    "the build needs one real stager that always copies current cargo output into an invocation-owned root",
  )
  return candidate as (input: { cargoOutputRoot: string; stageParent: string }) => string
}

async function createPublisherFixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-publisher-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const installerFileName = "Codevalanche Desktop Setup 0.2.0.exe"
  const assetFileName = installerFileName.replaceAll(" ", "-")
  const installerPath = path.join(root, installerFileName)
  const manifestPath = path.join(root, "creator-desktop-update-manifest.json")
  const receiptPath = path.join(root, "codevalanche-desktop-tauri-build-receipt.json")
  const feedPath = path.join(root, "codevalanche-desktop-update-feed-dev.json")
  const ghLogPath = path.join(root, "gh-calls.ndjson")
  const fakeGhPath = path.join(root, "fake-gh.mjs")
  const fakeGitPath = path.join(root, "fake-git.mjs")
  const releaseRepo = "release-owner/release-assets"
  const releaseTag = "v0.2.0"
  const installerBytes = Buffer.from("current-installer-bytes", "utf8")
  const installerSha512 = createHash("sha512").update(installerBytes).digest("base64")
  await writeFile(installerPath, installerBytes)
  writeCleanDefenderScanReceiptFixture(root, installerPath)
  writeGreenDailyProbeReceiptFixtures(root, HEAD)
  // Like GitHub, the fake keeps each uploaded asset's SHA-256 and reports it when
  // the publisher reads the release's assets back before publishing (step 4a).
  await writeFile(fakeGhPath, [
    'import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"',
    'import { createHash } from "node:crypto"',
    'import path from "node:path"',
    'const a = process.argv.slice(2)',
    'appendFileSync(process.env.CODEVALANCHE_TEST_GH_LOG, `${JSON.stringify(a)}\\n`, "utf8")',
    'const store = `${process.env.CODEVALANCHE_TEST_GH_LOG}.assets.json`',
    'const assets = existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : {}',
    'if (a[0] === "release" && a[1] === "upload") { (assets[a[2]] ??= {})[path.basename(a[3])] = createHash("sha256").update(readFileSync(a[3])).digest("hex"); writeFileSync(store, JSON.stringify(assets)) }',
    'if (a[0] === "release" && a[1] === "view" && a.at(-1) === "assets") process.stdout.write(JSON.stringify({ assets: Object.entries(assets[a[2]] ?? {}).map(([name, sha256]) => ({ name, digest: `sha256:${sha256}` })) }))',
    "",
  ].join("\n"), "utf8")
  await writeFile(fakeGitPath, "process.stdout.write(\"\")\n", "utf8")
  const manifest = {
    ...validManifest(),
    generatedAt: "2026-08-31T00:00:00.000Z",
    installer: {
      fileName: installerFileName,
      path: installerPath,
      sizeBytes: installerBytes.length,
      sha512: installerSha512,
    },
  }
  const receipt = {
    ...validReceipt(),
    installer: {
      fileName: installerFileName,
      path: installerPath,
      sizeBytes: installerBytes.length,
      sha512: installerSha512,
    },
  }
  const feed = {
    appName: "Codevalanche",
    version: manifest.version,
    commit: manifest.commit,
    channel: manifest.channel,
    generatedAt: manifest.generatedAt,
    updateSource: "public-github-releases",
    releasesUrl: `https://github.com/${releaseRepo}/releases`,
    autoUpdateReady: true,
    rolloutStage: "general",
    installer: {
      url: `https://github.com/${releaseRepo}/releases/download/${releaseTag}/${encodeURIComponent(assetFileName)}`,
      fileName: assetFileName,
      sizeBytes: installerBytes.length,
      sha512: installerSha512,
    },
  }
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8")
  await writeFile(feedPath, `${JSON.stringify(feed, null, 2)}\n`, "utf8")
  return {
    root,
    installerPath,
    assetPath: path.join(root, assetFileName),
    manifestPath,
    receiptPath,
    feedPath,
    ghLogPath,
    fakeGhPath,
    fakeGitPath,
    releaseRepo,
    releaseTag,
    feed,
  }
}

function runPublisher(fixture: Awaited<ReturnType<typeof createPublisherFixture>>, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, ["scripts/publish-codevalanche-desktop-public-release.mjs"], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      CODEVALANCHE_DESKTOP_PUBLISH_ALLOW_DIRTY: "1",
      CODEVALANCHE_DESKTOP_DIST_DIR: fixture.root,
      CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH: fixture.manifestPath,
      CODEVALANCHE_DESKTOP_TAURI_BUILD_RECEIPT_PATH: fixture.receiptPath,
      CODEVALANCHE_DESKTOP_UPDATE_FEED_PATH: fixture.feedPath,
      CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO: fixture.releaseRepo,
      CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_TAG: fixture.releaseTag,
      CODEVALANCHE_DESKTOP_RELEASE_CHANNEL: "dev",
      CODEVALANCHE_DESKTOP_GH_EXECUTABLE: process.execPath,
      CODEVALANCHE_DESKTOP_GH_EXECUTABLE_ARGS: JSON.stringify([fixture.fakeGhPath]),
      CODEVALANCHE_DESKTOP_GIT_EXECUTABLE: process.execPath,
      CODEVALANCHE_DESKTOP_GIT_EXECUTABLE_ARGS: JSON.stringify([fixture.fakeGitPath]),
      CODEVALANCHE_TEST_GH_LOG: fixture.ghLogPath,
      CODEVALANCHE_DESKTOP_PUBLISH_REHEARSAL_SKIP_FEED_TRUST_GATE: "1",
      ...env,
    },
    windowsHide: true,
  })
}
