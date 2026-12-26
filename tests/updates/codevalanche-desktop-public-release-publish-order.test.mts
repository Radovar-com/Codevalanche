// The publish script must never leave a window in which
// `releases/latest/download/<feed>.json` resolves to a release whose assets are
// not there yet.
//
// Measured 2026-09-04 (COMPUTER-USE-TEST-20260904.md, Round 7, D28): the app
// launched 40 s after a release was created and before its assets were
// uploaded, the feed answered HTTP 404, and the failed-check notice stayed for
// the whole session. The release must therefore be created as a DRAFT — which
// `releases/latest` does not see at all — and published exactly once, after the
// last asset has landed.
//
// The script is driven for real: a fake `gh` on the documented
// CODEVALANCHE_DESKTOP_GH_EXECUTABLE seam records every invocation in order.
//
// APP-03: `releases/latest` now belongs to the STABLE channel. A dev release is
// still drafted, filled and published in that order, but published with
// `--latest=false`, and its clients read the feed from the rolling
// `update-feed-dev` prerelease, refreshed as the very last step. The dev tests
// below were updated for that tail; the draft-then-publish order is unchanged.

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { writeCleanDefenderScanReceiptFixture } from "../_helpers/codevalancheDesktopDefenderReceiptFixture.mjs"
import { writeGreenDailyProbeReceiptFixtures } from "../_helpers/codevalancheDailyProbeReceiptFixture.mjs"

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
const publishScript = path.join(repoRoot, "scripts", "publish-codevalanche-desktop-public-release.mjs")

const RELEASE_REPO = "example-owner/codevalanche-desktop-releases"
const COMMIT = "0123456789abcdef0123456789abcdef01234567"
const PACKAGE_VERSION = "0.2.0"
const ARTIFACT_VERSION = "0.2.0-dev.20260904-120000-abcdefabcdef"
const RELEASE_TAG = `v${ARTIFACT_VERSION}`
const INSTALLER_FILE_NAME = "Codevalanche Setup 0.2.0.exe"
const ASSET_FILE_NAME = "Codevalanche-Setup-0.2.0.exe"

const FAKE_GH_SOURCE = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"

const args = process.argv.slice(2)
appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + "\\n", "utf8")

// Uploaded assets, as GitHub reports them: name and SHA-256 digest.
const assetsPath = process.env.FAKE_GH_LOG + ".assets.json"
const assets = existsSync(assetsPath) ? JSON.parse(readFileSync(assetsPath, "utf8")) : {}
if (args[0] === "release" && args[1] === "upload") {
  const name = path.basename(args[3])
  let digest = "sha256:" + createHash("sha256").update(readFileSync(args[3])).digest("hex")
  if (process.env.FAKE_GH_CORRUPT_ASSET === name) digest = "sha256:" + "0".repeat(64)
  if (process.env.FAKE_GH_DROP_ASSET !== name) assets[name] = digest
  writeFileSync(assetsPath, JSON.stringify(assets), "utf8")
  process.exit(0)
}
if (args[0] === "release" && args[1] === "view" && args.includes("assets")) {
  process.stdout.write(JSON.stringify({ assets: Object.entries(assets).map(([name, digest]) => ({ name, digest })) }))
  process.exit(0)
}

if (args[0] === "release" && args[1] === "view") {
  const statePath = process.env.FAKE_GH_RELEASE_STATE
  const state = statePath && existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : null
  if (!state) {
    process.stderr.write("release not found\\n")
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(state))
  process.exit(0)
}
if (args[0] === "api") {
  const source = JSON.parse(process.env.FAKE_GH_PUBLIC_SOURCE)
  if (!source.status) { process.stderr.write("HTTP 404: Not Found\\n"); process.exit(1) }
  process.stdout.write(args[1].includes("/check-runs?") ? source.check : args[1].includes("/compare/") ? source.status : JSON.stringify({ version: source.version }))
  process.exit(0)
}
if (args[0] === "release" && args[1] === "download" && process.env.FAKE_GH_LIVE_FEED) {
  process.stdout.write(process.env.FAKE_GH_LIVE_FEED)
  process.exit(0)
}
process.exit(0)
`

const FAKE_GIT_SOURCE = `
process.stdout.write("")
process.exit(0)
`

type PublishRun = {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly calls: readonly (readonly string[])[]
  readonly distDir: string
}

function runPublish(input: {
  existingRelease?: { tagName: string; isDraft: boolean } | null
  enforceFeedTrustGate?: boolean
  channel?: "dev" | "stable"
  dryRun?: boolean
  liveFeed?: { version: string; commit: string }
  publicSource?: { status?: string; version?: string; check?: string }
  ownerWaiver?: Record<string, unknown>
  feedFileName?: string
  extraAssets?: (distDir: string) => { name: string; path: string; sha256: string }[]
  corruptAsset?: string
  dropAsset?: string
} = {}): PublishRun {
  const channel = input.channel ?? "dev"
  // Dev publishes the stamped artifact version; stable the plain version.
  const feedVersion = channel === "dev" ? ARTIFACT_VERSION : PACKAGE_VERSION
  const releaseTag = `v${feedVersion}`
  const root = mkdtempSync(path.join(tmpdir(), "codevalanche-publish-order-"))
  const distDir = path.join(root, "dist-tauri")
  mkdirSync(distDir, { recursive: true })

  const fakeGh = path.join(root, "fake-gh.mjs")
  const fakeGit = path.join(root, "fake-git.mjs")
  writeFileSync(fakeGh, FAKE_GH_SOURCE, "utf8")
  writeFileSync(fakeGit, FAKE_GIT_SOURCE, "utf8")
  const ghLog = path.join(root, "gh-calls.jsonl")
  writeFileSync(ghLog, "", "utf8")

  const releaseStatePath = path.join(root, "release-state.json")
  if (input.existingRelease) writeFileSync(releaseStatePath, JSON.stringify(input.existingRelease), "utf8")

  const installerPath = path.join(distDir, INSTALLER_FILE_NAME)
  const installerBytes = Buffer.alloc(4096, 0x41)
  writeFileSync(installerPath, installerBytes)
  writeCleanDefenderScanReceiptFixture(distDir, installerPath)
  writeGreenDailyProbeReceiptFixtures(distDir, COMMIT)
  const sha512 = createHash("sha512").update(installerBytes).digest("base64")
  const installer = {
    fileName: INSTALLER_FILE_NAME,
    path: installerPath,
    sizeBytes: installerBytes.byteLength,
    sha512,
  }

  const blockMapPath = path.join(distDir, `${INSTALLER_FILE_NAME}.blockmap`)
  const latestYmlPath = path.join(distDir, "latest.yml")
  writeFileSync(blockMapPath, "blockmap", "utf8")
  writeFileSync(latestYmlPath, "version: 0.2.0\n", "utf8")

  const manifestPath = path.join(distDir, "creator-desktop-update-manifest.json")
  const receiptPath = path.join(distDir, "codevalanche-desktop-tauri-build-receipt.json")
  const feedPath = path.join(distDir, input.feedFileName ?? `codevalanche-desktop-update-feed-${channel}.json`)

  writeFileSync(manifestPath, JSON.stringify({
    appName: "Codevalanche",
    version: PACKAGE_VERSION,
    artifactVersion: ARTIFACT_VERSION,
    commit: COMMIT,
    channel,
    generatedAt: "2026-09-04T12:00:00.000Z",
    updateSource: "public-release-feed",
    releasesUrl: `https://github.com/${RELEASE_REPO}/releases`,
    autoUpdateReady: true,
    installer,
    blockMap: { fileName: path.basename(blockMapPath), path: blockMapPath, sizeBytes: 8 },
    latestYml: { fileName: "latest.yml", path: latestYmlPath, sizeBytes: 16 },
  }, null, 2), "utf8")

  writeFileSync(receiptPath, JSON.stringify({
    schema: "codevalanche.desktop.tauri-build-receipt@1",
    shell: "tauri",
    rehearsal: false,
    releaseBindable: true,
    commit: COMMIT,
    version: PACKAGE_VERSION,
    channel,
    installer,
  }, null, 2), "utf8")

  writeFileSync(feedPath, JSON.stringify({
    appName: "Codevalanche",
    version: feedVersion,
    commit: COMMIT,
    channel,
    generatedAt: "2026-09-04T12:00:00.000Z",
    updateSource: "public-release-feed",
    releasesUrl: `https://github.com/${RELEASE_REPO}/releases`,
    autoUpdateReady: true,
    rolloutStage: "general",
    installer: {
      fileName: ASSET_FILE_NAME,
      url: `https://github.com/${RELEASE_REPO}/releases/download/${releaseTag}/${ASSET_FILE_NAME}`,
      sizeBytes: installer.sizeBytes,
      sha512: installer.sha512,
    },
  }, null, 2), "utf8")

  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value
  }
  delete env.CODEVALANCHE_DESKTOP_RELEASE_SIGNER_IDENTITY_PATH
  delete env.CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256
  delete env.CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256
  Object.assign(env, {
    CODEVALANCHE_DESKTOP_DIST_DIR: distDir,
    CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH: manifestPath,
    CODEVALANCHE_DESKTOP_TAURI_BUILD_RECEIPT_PATH: receiptPath,
    CODEVALANCHE_DESKTOP_UPDATE_FEED_PATH: feedPath,
    CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO: RELEASE_REPO,
    CODEVALANCHE_DESKTOP_RELEASE_CHANNEL: channel,
    CODEVALANCHE_DESKTOP_PUBLISH_ALLOW_DIRTY: "1",
    CODEVALANCHE_DESKTOP_GH_EXECUTABLE: process.execPath,
    CODEVALANCHE_DESKTOP_GH_EXECUTABLE_ARGS: JSON.stringify([fakeGh]),
    CODEVALANCHE_DESKTOP_GIT_EXECUTABLE: process.execPath,
    CODEVALANCHE_DESKTOP_GIT_EXECUTABLE_ARGS: JSON.stringify([fakeGit]),
    FAKE_GH_LOG: ghLog,
    FAKE_GH_PUBLIC_SOURCE: JSON.stringify({ status: "ahead", version: PACKAGE_VERSION, check: "success", ...input.publicSource }),
    FAKE_GH_RELEASE_STATE: releaseStatePath,
    // B1: these order tests use an unsigned feed against a substituted gh, so
    // they run as a loud rehearsal past the feed trust gate (proven below).
    CODEVALANCHE_DESKTOP_PUBLISH_REHEARSAL_SKIP_FEED_TRUST_GATE: "1",
  })
  delete env.CODEVALANCHE_DESKTOP_PUBLISH_OWNER_READINESS_WAIVER_PATH
  if (input.ownerWaiver) {
    const waiverPath = path.join(root, "owner-readiness-waiver.json")
    writeFileSync(waiverPath, JSON.stringify({
      schema: "codevalanche.desktop.owner-readiness-waiver@1",
      channel,
      version: feedVersion,
      sourceCommit: COMMIT,
      installerSha256: createHash("sha256").update(installerBytes).digest("hex"),
      owner: "Maintainer",
      decidedAt: "2026-10-20T20:20:56Z",
      reason: "launch without the readiness authority",
      skipped: ["production-readiness index"],
      ...input.ownerWaiver,
    }), "utf8")
    env.CODEVALANCHE_DESKTOP_PUBLISH_OWNER_READINESS_WAIVER_PATH = waiverPath
  }
  delete env.CODEVALANCHE_DESKTOP_PUBLISH_EXTRA_ASSETS_PATH
  delete env.FAKE_GH_CORRUPT_ASSET
  delete env.FAKE_GH_DROP_ASSET
  if (input.extraAssets) {
    const listPath = path.join(root, "extra-assets.json")
    writeFileSync(listPath, JSON.stringify({ assets: input.extraAssets(distDir) }), "utf8")
    env.CODEVALANCHE_DESKTOP_PUBLISH_EXTRA_ASSETS_PATH = listPath
  }
  if (input.corruptAsset) env.FAKE_GH_CORRUPT_ASSET = input.corruptAsset
  if (input.dropAsset) env.FAKE_GH_DROP_ASSET = input.dropAsset
  if (input.liveFeed) env.FAKE_GH_LIVE_FEED = JSON.stringify(input.liveFeed)
  else delete env.FAKE_GH_LIVE_FEED
  if (input.enforceFeedTrustGate) delete env.CODEVALANCHE_DESKTOP_PUBLISH_REHEARSAL_SKIP_FEED_TRUST_GATE
  delete env.CODEVALANCHE_DESKTOP_PUBLISH_DRY_RUN
  delete env.CODEVALANCHE_DESKTOP_PRODUCTION_READINESS_INDEX_PATH

  const result = spawnSync(process.execPath, [
    "--experimental-strip-types",
    "--experimental-specifier-resolution=node",
    "--no-warnings",
    publishScript,
    ...(input.dryRun ? ["--dry-run"] : []),
  ], { cwd: repoRoot, encoding: "utf8", env, windowsHide: true })

  const calls = readFileSync(ghLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[])

  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", calls, distDir }
}

const DEV_FEED_TAG = "update-feed-dev"
const isUpload = (call: readonly string[]) => call[0] === "release" && call[1] === "upload"
const isDevFeedUpload = (call: readonly string[]) => isUpload(call)
  && call[2] === DEV_FEED_TAG
  && call.some((arg) => arg.endsWith("#codevalanche-desktop-update-feed-dev.json") || arg.endsWith("codevalanche-desktop-update-feed-dev.json"))

function describe(call: readonly string[]): string {
  return call.join(" ")
}

test("a new release is created as a draft, every asset is uploaded, and it is published last", () => {
  const run = runPublish()
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)

  const create = run.calls.find((call) => call[0] === "release" && call[1] === "create")
  assert.ok(create, `no release create in:\n${run.calls.map(describe).join("\n")}`)
  assert.ok(
    create.includes("--draft"),
    `the release must be created as a draft, got: ${describe(create)}`,
  )

  const publishIndex = run.calls.findIndex(
    (call) => call[0] === "release" && call[1] === "edit" && call.includes("--draft=false"),
  )
  assert.notEqual(
    publishIndex,
    -1,
    `the draft is never published:\n${run.calls.map(describe).join("\n")}`,
  )
  // A dev release must never become Latest: that is the stable feed's URL.
  assert.ok(run.calls[publishIndex]!.includes("--latest=false"), describe(run.calls[publishIndex]!))
  assert.equal(run.calls[publishIndex]!.includes("--latest"), false, describe(run.calls[publishIndex]!))
  // After the versioned release is public, only the rolling dev feed is touched,
  // and its feed upload is the last call of all.
  for (const call of run.calls.slice(publishIndex + 1)) {
    assert.ok(call.includes(DEV_FEED_TAG), `after publishing, only ${DEV_FEED_TAG} may be touched: ${describe(call)}`)
  }
  const createFeedRelease = run.calls.find((call) => call[1] === "create" && call[2] === DEV_FEED_TAG)
  assert.ok(createFeedRelease?.includes("--prerelease") && createFeedRelease.includes("--latest=false"), describe(createFeedRelease ?? []))
  assert.ok(isDevFeedUpload(run.calls[run.calls.length - 1]!), `the rolling dev feed must be uploaded last:\n${run.calls.map(describe).join("\n")}`)

  const uploadIndexes = run.calls
    .map((call, index) => (isUpload(call) && call[2] === RELEASE_TAG ? index : -1))
    .filter((index) => index !== -1)
  assert.equal(uploadIndexes.length, 4, `installer, blockmap, latest.yml and feed: ${uploadIndexes.length}`)
  for (const index of uploadIndexes) {
    assert.ok(index < publishIndex, "no asset may be uploaded after the release is published")
  }
  // The feed stays the last asset: even for the re-upload case below, which
  // cannot be made atomic, the discoverable document lands last.
  const lastUpload = run.calls[uploadIndexes[uploadIndexes.length - 1]]!
  assert.ok(
    lastUpload.some((arg) => arg.includes("codevalanche-desktop-update-feed-dev.json")),
    `the feed must be the last asset uploaded, got: ${describe(lastUpload)}`,
  )
})

test("a re-run finishes an unpublished draft instead of creating a second release", () => {
  const run = runPublish({ existingRelease: { tagName: RELEASE_TAG, isDraft: true } })
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
  assert.equal(
    run.calls.some((call) => call[0] === "release" && call[1] === "create"),
    false,
    "an existing draft must not be created again",
  )
  const publish = run.calls.filter((call) => call[0] === "release" && call[1] === "edit")
  assert.deepEqual(
    publish,
    [["release", "edit", RELEASE_TAG, "--repo", RELEASE_REPO, "--draft=false", "--latest=false"]],
    `the draft must be published once, never as Latest:\n${run.calls.map(describe).join("\n")}`,
  )
  const publishIndex = run.calls.indexOf(publish[0]!)
  assert.ok(
    run.calls.slice(0, publishIndex).every((call) => !isUpload(call) || call[2] === RELEASE_TAG),
    "only the versioned release is filled before it is published",
  )
  assert.ok(isDevFeedUpload(run.calls[run.calls.length - 1]!), describe(run.calls[run.calls.length - 1]!))
})

test("a re-run onto an already public release re-uploads in place and never returns it to draft", () => {
  const run = runPublish({ existingRelease: { tagName: RELEASE_TAG, isDraft: false } })
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
  assert.equal(
    run.calls.some((call) => call[0] === "release" && call[1] === "create"),
    false,
    "an existing release must not be created again",
  )
  // Returning a public release to draft would point `releases/latest` at an
  // OLDER release for the length of the re-run: the same window of lies, the
  // other way round.
  assert.equal(
    run.calls.some((call) => call[0] === "release" && call[1] === "edit"),
    false,
    `a public release must not be edited back into a draft:\n${run.calls.map(describe).join("\n")}`,
  )
  const last = run.calls[run.calls.length - 1]!
  assert.ok(isDevFeedUpload(last), `the feed must still be the last thing uploaded, got: ${describe(last)}`)
})

test("APP-03: a stable release is the one published as Latest, and touches no rolling feed release", () => {
  // Stable requires production-readiness evidence, so the order is read from a
  // dry run, which records the exact gh calls a real publish makes.
  const run = runPublish({ channel: "stable", dryRun: true })
  assert.equal(run.calls.length, 0, `a dry run must not invoke gh at all:\n${run.calls.map(describe).join("\n")}`)
  const plan = JSON.parse(readFileSync(path.join(run.distDir, "publish-dry-run", "stable", "publish-plan.json"), "utf8"))
  const calls = (plan.ghCalls as string[][]).map((call) => call.slice(1))
  const create = calls.find((call) => call[1] === "create")!
  assert.equal(create[2], "v0.2.0")
  assert.ok(create.includes("--draft") && !create.includes("--prerelease"), describe(create))
  const last = calls[calls.length - 1]!
  assert.deepEqual(last, ["release", "edit", "v0.2.0", "--repo", RELEASE_REPO, "--draft=false", "--latest"])
  assert.equal(calls.some((call) => call.some((arg) => arg.startsWith("update-feed-"))), false)
  assert.equal(plan.markedLatest, true)
  assert.equal(plan.channelFeedTag, null)
  assert.equal(plan.clientFeedUrl, `https://github.com/${RELEASE_REPO}/releases/latest/download/codevalanche-desktop-update-feed-stable.json`)
})

test("APP-03: the dry run sends nothing, writes the would-be feed and asset list, and names its blockers", () => {
  const run = runPublish({ channel: "stable", dryRun: true, enforceFeedTrustGate: true })
  assert.equal(run.status, 2, `${run.stdout}\n${run.stderr}`)
  assert.equal(run.calls.length, 0, "a dry run must not invoke gh, not even to read")
  const planDir = path.join(run.distDir, "publish-dry-run", "stable")
  const plan = JSON.parse(readFileSync(path.join(planDir, "publish-plan.json"), "utf8"))
  assert.equal(plan.ready, false)
  // An unsigned feed and missing readiness evidence are exactly what a real
  // stable publish would stop at.
  assert.ok(plan.blockers.some((line: string) => /update_feed_publication_key_not_compiled|update_feed_trust_empty/u.test(line)), plan.blockers.join("\n"))
  assert.ok(plan.blockers.some((line: string) => /publication_readiness_missing/u.test(line)), plan.blockers.join("\n"))
  assert.equal(plan.feedSigned, false)
  assert.deepEqual(
    plan.assets.map((asset: { name: string }) => asset.name),
    [ASSET_FILE_NAME, `${ASSET_FILE_NAME}.blockmap`, "latest.yml", "codevalanche-desktop-update-feed-stable.json"],
  )
  assert.ok(plan.assets.every((asset: { sha256: string; sizeBytes: number }) => /^[a-f0-9]{64}$/u.test(asset.sha256) && asset.sizeBytes > 0))
  assert.ok(existsSync(path.join(planDir, "codevalanche-desktop-update-feed-stable.json")))
  // No staged installer copy is made in a rehearsal.
  assert.equal(existsSync(path.join(run.distDir, ASSET_FILE_NAME)), false)
})

test("B1: without the rehearsal escape the publisher refuses an untrusted feed before any GitHub call", async () => {
  // With an empty compiled trust list the refusal is the empty trust; once the
  // owner's key is compiled (16 Oct 2026) it is the unsigned test feed.
  const { CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS } = await import("../../lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts")
  const run = runPublish({ enforceFeedTrustGate: true })
  assert.notEqual(run.status, 0, `${run.stdout}
${run.stderr}`)
  assert.match(run.stderr, CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS.length === 0
    ? /update_feed_trust_empty/u
    : /update_feed_publication_key_not_compiled[\s\S]*update_feed_unsigned/u)
  assert.deepEqual(run.calls.filter((call) => call[0] === "release" && call[1] !== "view"), [])
})

// Owner 20 Oct 2026: simple numbering from 1.0.0, each EXE its own higher
// number. A version the live feed already offers (or a lower one) would reach
// no client, so it is refused before any GitHub write.
test("a version not above the channel's live feed is refused before anything is created or uploaded", () => {
  const isWrite = (call: readonly string[]) => call[0] === "release" && !["view", "download"].includes(call[1]!)
  for (const liveFeed of [
    { version: "0.2.0-dev.20260905-120000-abcdefabcdef", commit: COMMIT.replace(/^0/u, "f") },
    { version: "1.0.0", commit: COMMIT.replace(/^0/u, "f") },
    { version: ARTIFACT_VERSION, commit: COMMIT.replace(/^0/u, "f") },
  ]) {
    const run = runPublish({ liveFeed })
    assert.notEqual(run.status, 0, liveFeed.version)
    assert.match(run.stderr, /version_not_advanced/u, liveFeed.version)
    assert.deepEqual(run.calls.filter(isWrite), [], `no GitHub write for ${liveFeed.version}`)
  }
  // The live feed is read where dev clients read it: the rolling feed release.
  const read = runPublish({ liveFeed: { version: "0.1.9", commit: COMMIT } })
  assert.equal(read.status, 0, `${read.stdout}
${read.stderr}`)
  assert.deepEqual(read.calls[0], ["release", "download", DEV_FEED_TAG, "--repo", RELEASE_REPO, "--pattern", "codevalanche-desktop-update-feed-dev.json", "--output", "-"])
  // The same version from the same commit is a re-run of this publish.
  const rerun = runPublish({ liveFeed: { version: ARTIFACT_VERSION, commit: COMMIT }, existingRelease: { tagName: RELEASE_TAG, isDraft: false } })
  assert.equal(rerun.status, 0, `${rerun.stdout}
${rerun.stderr}`)
})

// Owner 20 Oct 2026: the first stable releases ship on a written owner waiver
// instead of the readiness authority. The waiver is loud, never reads as
// qualified, and binds one exact release.
test("an owner waiver bound to this exact stable release publishes it as Latest, loudly unqualified", () => {
  const run = runPublish({ channel: "stable", ownerWaiver: {} })
  assert.equal(run.status, 0, `${run.stdout}
${run.stderr}`)
  assert.match(run.stderr, /OWNER WAIVER: stable 0\.2\.0 is published WITHOUT production-readiness qualification/u)
  assert.match(run.stdout, /publication qualification: owner-waived-unqualified \(stable\)/u)
  assert.deepEqual(run.calls[run.calls.length - 1], ["release", "edit", "v0.2.0", "--repo", RELEASE_REPO, "--draft=false", "--latest"])
})

test("an owner waiver for another installer, commit, version or channel is refused before any GitHub write", () => {
  const isWrite = (call: readonly string[]) => call[0] === "release" && !["view", "download"].includes(call[1]!)
  for (const [label, override] of [
    ["installer", { installerSha256: "f".repeat(64) }],
    ["commit", { sourceCommit: COMMIT.replace(/^0/u, "f") }],
    ["version", { version: "9.9.9" }],
    ["channel", { channel: "beta" }],
    ["skipped", { skipped: [] }],
  ] as const) {
    const run = runPublish({ channel: "stable", ownerWaiver: override })
    assert.notEqual(run.status, 0, label)
    assert.match(run.stderr, /owner_waiver_/u, label)
    assert.deepEqual(run.calls.filter(isWrite), [], `no GitHub write for a ${label} mismatch`)
  }
  // Dev is unqualified by design and has no use for a waiver.
  const dev = runPublish({ channel: "dev", ownerWaiver: {} })
  assert.equal(dev.status, 0, `${dev.stdout}
${dev.stderr}`)
  assert.doesNotMatch(dev.stderr, /OWNER WAIVER/u)
})

// 20 Oct 2026: `gh release upload file#name` only sets a display label, so a
// feed signed under a versioned file name went up under that name and stable
// clients read 404. The asset must be uploaded from a file with the exact name.
test("a feed whose local file has another name is uploaded under the exact asset name clients fetch", () => {
  const run = runPublish({ channel: "stable", ownerWaiver: {}, feedFileName: "codevalanche-desktop-update-feed-stable-0.2.0.json" })
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
  const feedUpload = run.calls.filter(isUpload).find((call) => call.some((arg) => /update-feed-stable/u.test(arg)))!
  const source = feedUpload[3]!
  assert.equal(source.includes("#"), false, describe(feedUpload))
  assert.equal(path.basename(source), "codevalanche-desktop-update-feed-stable.json", describe(feedUpload))
})

// 1.1.86 (Windows + Linux): the Linux package and its checksums go onto the
// DRAFT with the Windows assets, before the feed, and the draft is published
// only after GitHub's SHA-256 of every asset equals the local bytes.
function linuxAssets(distDir: string) {
  const deb = path.join(distDir, "codevalanche_0.2.0-1_amd64.deb")
  writeFileSync(deb, Buffer.alloc(2048, 0x42))
  const sums = path.join(distDir, "SHA256SUMS.txt")
  writeFileSync(sums, "sums\n", "utf8")
  const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex")
  return [
    { name: "codevalanche_0.2.0-1_amd64.deb", path: deb, sha256: sha(deb) },
    { name: "SHA256SUMS.txt", path: sums, sha256: sha(sums) },
  ]
}

test("extra platform assets are uploaded onto the draft before the feed, and every digest is checked before it is published", () => {
  const run = runPublish({ channel: "stable", ownerWaiver: {}, extraAssets: linuxAssets })
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
  const names = run.calls.filter(isUpload).map((call) => path.basename(call[3]!))
  assert.deepEqual(names, [ASSET_FILE_NAME, `${ASSET_FILE_NAME}.blockmap`, "latest.yml", "codevalanche_0.2.0-1_amd64.deb", "SHA256SUMS.txt", "codevalanche-desktop-update-feed-stable.json"])
  const check = run.calls.findIndex((call) => call[1] === "view" && call.includes("assets"))
  const publish = run.calls.findIndex((call) => call[1] === "edit" && call.includes("--draft=false"))
  assert.ok(check > run.calls.findLastIndex(isUpload) && check < publish, run.calls.map(describe).join("\n"))
  assert.match(run.stdout, /verified on v0\.2\.0: .*codevalanche_0\.2\.0-1_amd64\.deb, SHA256SUMS\.txt/u)
  assert.deepEqual(run.calls[run.calls.length - 1], ["release", "edit", "v0.2.0", "--repo", RELEASE_REPO, "--draft=false", "--latest"])
})

test("an asset GitHub holds with other bytes, or does not hold, keeps the release a draft", () => {
  for (const [label, input] of [
    ["different deb", { corruptAsset: "codevalanche_0.2.0-1_amd64.deb" }],
    ["different installer", { corruptAsset: ASSET_FILE_NAME }],
    ["missing feed", { dropAsset: "codevalanche-desktop-update-feed-stable.json" }],
  ] as const) {
    const run = runPublish({ channel: "stable", ownerWaiver: {}, extraAssets: linuxAssets, ...input })
    assert.notEqual(run.status, 0, label)
    assert.match(run.stderr, /release_asset_(digest_mismatch|missing)/u, label)
    assert.equal(run.calls.some((call) => call[1] === "edit"), false, `${label}: the draft must not be published`)
  }
})

test("an extra asset whose local bytes are not the named SHA-256 is refused before any GitHub call", () => {
  const run = runPublish({
    channel: "stable",
    ownerWaiver: {},
    extraAssets: (distDir) => linuxAssets(distDir).map((asset) => ({ ...asset, sha256: "a".repeat(64) })),
  })
  assert.notEqual(run.status, 0)
  assert.match(run.stderr, /extra_asset_bytes_mismatch/u)
  assert.deepEqual(run.calls.filter((call) => call[0] === "release" && !["view", "download"].includes(call[1]!)), [])
})

test("a public version whose source is not already public, with the same number, is refused before any GitHub write", () => {
  for (const [publicSource, reason] of [
    [{ status: "diverged" }, /public_source_missing/u],
    [{ status: "behind" }, /public_source_missing/u],
    [{ version: "0.1.9" }, /public_source_version_mismatch: .* is 0\.1\.9, not 0\.2\.0/u],
    [{ status: "" }, /public_source_unreadable: /u],
    [{ check: "failure" }, /public_source_check_not_green: quality at .* is failure/u],
    [{ check: "success in_progress" }, /public_source_check_not_green: /u],
    [{ check: "" }, /public_source_check_not_green: quality at .* is missing/u],
  ] as const) {
    const run = runPublish({ channel: "stable", ownerWaiver: {}, publicSource })
    assert.notEqual(run.status, 0, JSON.stringify(publicSource))
    assert.match(run.stderr, reason)
    assert.deepEqual(run.calls.filter((call) => call[0] !== "api"), [])
  }
})
