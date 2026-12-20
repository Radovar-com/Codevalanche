// GR-21: the feed generator, the publisher and the compiled client must share
// ONE release-destination identity, so moving it (e.g. to the decided Radovar
// organisation) is necessarily a coordinated change. These tests pin:
//   * the Rust-compiled dev feed URL equals the URL derived from the shared
//     default destination (one cannot move without the other);
//   * neither script keeps a private copy of the default literal;
//   * the generator validates an override exactly like the publisher, instead
//     of writing a feed with an unusable/foreign destination.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO,
  CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_CHANNEL,
  codevalancheDesktopChannelFeedUrl,
  codevalancheDesktopLatestFeedUrl,
  codevalancheDesktopPublicInstallerAssetName,
  resolveCodevalancheDesktopReleaseRepo,
} from "../../scripts/codevalanche-desktop-release-destination.mjs"
import {
  CODEVALANCHE_DESKTOP_DEFAULT_BUILD_CHANNEL,
  resolveCodevalancheDesktopBuildChannel,
} from "../../scripts/codevalanche-desktop-tauri-release-binding.mjs"

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
const read = (relative: string) => readFileSync(path.join(repoRoot, relative), "utf8")

// APP-03: stable and dev both compile a feed URL; each must equal the one the
// publisher uploads to (stable: releases/latest; dev: the rolling
// update-feed-dev prerelease, so a dev publish never moves the stable feed).
test("the compiled client's stable and dev feed URLs are derived from the shared release destination", () => {
  const sidecar = read("desktop/src-tauri/src/sidecar.rs")
  for (const [constant, channel] of [["CODEVALANCHE_STABLE_UPDATE_FEED_URL", "stable"], ["CODEVALANCHE_DEV_UPDATE_FEED_URL", "dev"]] as const) {
    const match = new RegExp(`pub const ${constant}: &str =\\s*"([^"]+)";`, "u").exec(sidecar)
    assert.ok(match, `${constant} not found in sidecar.rs`)
    assert.equal(match[1], codevalancheDesktopChannelFeedUrl(CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO, channel))
  }
})

test("APP-03: the stable feed is the exact releases/latest URL on Radovar-com; dev never uses releases/latest", () => {
  assert.equal(CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_CHANNEL, "stable")
  assert.equal(
    codevalancheDesktopChannelFeedUrl(CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO, "stable"),
    "https://github.com/Radovar-com/codevalanche-desktop-releases/releases/latest/download/codevalanche-desktop-update-feed-stable.json",
  )
  assert.equal(
    codevalancheDesktopChannelFeedUrl(CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO, "stable"),
    codevalancheDesktopLatestFeedUrl(CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO, "stable"),
  )
  assert.equal(
    codevalancheDesktopChannelFeedUrl(CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO, "dev"),
    "https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/update-feed-dev/codevalanche-desktop-update-feed-dev.json",
  )
  for (const channel of ["dev", "alpha", "beta", "latest"]) {
    assert.doesNotMatch(codevalancheDesktopChannelFeedUrl(CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO, channel), /\/releases\/latest\//u, channel)
  }
})

test("APP-03: a build that names no channel is stable; dev only when named explicitly", () => {
  assert.equal(CODEVALANCHE_DESKTOP_DEFAULT_BUILD_CHANNEL, "stable")
  assert.equal(resolveCodevalancheDesktopBuildChannel({}), "stable")
  assert.equal(resolveCodevalancheDesktopBuildChannel({ CODEVALANCHE_DESKTOP_RELEASE_CHANNEL: "" }), "stable")
  assert.equal(resolveCodevalancheDesktopBuildChannel({ CODEVALANCHE_DESKTOP_RELEASE_CHANNEL: "dev" }), "dev")
  assert.throws(() => resolveCodevalancheDesktopBuildChannel({ CODEVALANCHE_DESKTOP_RELEASE_CHANNEL: "nightly" }), /release_channel_invalid/u)
  // Every build-time writer of the channel goes through the one resolver: no
  // private `|| "dev"` default survives in any of them.
  for (const script of [
    "scripts/build-codevalanche-desktop-tauri-windows.mjs",
    "scripts/write-codevalanche-desktop-build-info.mjs",
    "scripts/write-codevalanche-desktop-update-manifest.mjs",
  ]) {
    const source = read(script)
    assert.match(source, /resolveCodevalancheDesktopBuildChannel\(process\.env\)/u, script)
    assert.doesNotMatch(source, /RELEASE_CHANNEL \|\| "dev"/u, script)
  }
  // The owner's local build is the one place that names dev, and only as its
  // explicit, overridable parameter.
  const ownerBuild = read("scripts/build-codevalanche-consolidated-local.ps1")
  assert.match(ownerBuild, /\[ValidateSet\('dev','stable'\)\]\[string\]\$Channel = 'dev'/u)
  assert.match(ownerBuild, /\$env:CODEVALANCHE_DESKTOP_RELEASE_CHANNEL = \$Channel/u)
})

test("APP-03: no updater path names the retired personal-account repository", () => {
  for (const file of [
    "desktop/src-tauri/src/sidecar.rs",
    "scripts/codevalanche-desktop-release-destination.mjs",
    "scripts/write-codevalanche-desktop-update-feed.mjs",
    "scripts/publish-codevalanche-desktop-public-release.mjs",
    "scripts/build-codevalanche-desktop-tauri-windows.mjs",
    "lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts",
    "lib/desktop/updates/codevalancheDesktopUpdateStatus.ts",
    "lib/desktop/codevalancheDesktopHarnessManifest.ts",
    ".github/workflows/release.yml",
  ]) {
    assert.doesNotMatch(read(file), /example-dev/u, file)
  }
})

test("generator and publisher resolve the destination through the shared module only", () => {
  for (const script of ["scripts/write-codevalanche-desktop-update-feed.mjs", "scripts/publish-codevalanche-desktop-public-release.mjs"]) {
    const source = read(script)
    assert.match(source, /resolveCodevalancheDesktopReleaseRepo\(process\.env\)/u, `${script} must use the shared resolver`)
    assert.equal(source.includes(CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO), false, `${script} keeps a private copy of the default destination`)
  }
})

test("the shared resolver keeps the default and the publisher's override validation", () => {
  assert.equal(resolveCodevalancheDesktopReleaseRepo({}), CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO)
  assert.equal(resolveCodevalancheDesktopReleaseRepo({ CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO: "Radovar-com/codevalanche-desktop-releases" }), "Radovar-com/codevalanche-desktop-releases")
  for (const bad of ["owner/name/extra", "owner", "/name", "owner/", "own er/name", "https://github.com/owner/name"]) {
    assert.throws(() => resolveCodevalancheDesktopReleaseRepo({ CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO: bad }), /release repository invalid/u, bad)
  }
})

test("the feed generator refuses a malformed destination instead of writing a feed for it", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "codevalanche-release-destination-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dist = path.join(root, "dist"); mkdirSync(dist)
  const commit = "0123456789abcdef0123456789abcdef01234567"
  const bytes = Buffer.alloc(1024, 0x42)
  const installerPath = path.join(dist, "Codevalanche Setup.exe"); writeFileSync(installerPath, bytes)
  const installer = { fileName: "Codevalanche Setup.exe", path: installerPath, sizeBytes: bytes.length, sha512: createHash("sha512").update(bytes).digest("base64") }
  writeFileSync(path.join(dist, "m.json"), JSON.stringify({ appName: "Codevalanche", version: "0.2.9500", artifactVersion: "0.2.9500-dev-0123456789ab", commit, channel: "dev", installer }))
  writeFileSync(path.join(dist, "r.json"), JSON.stringify({ schema: "codevalanche.desktop.tauri-build-receipt@1", shell: "tauri", rehearsal: false, releaseBindable: true, commit, version: "0.2.9500", channel: "dev", installer }))
  const feedPath = path.join(dist, "feed.json")
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) if (typeof value === "string") env[key] = value
  for (const key of ["CODEVALANCHE_DESKTOP_RELEASE_SIGNER_IDENTITY_PATH", "CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256", "CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256"]) delete env[key]
  Object.assign(env, { CODEVALANCHE_DESKTOP_DIST_DIR: dist, CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH: path.join(dist, "m.json"), CODEVALANCHE_DESKTOP_TAURI_BUILD_RECEIPT_PATH: path.join(dist, "r.json"), CODEVALANCHE_DESKTOP_UPDATE_FEED_PATH: feedPath, CODEVALANCHE_DESKTOP_RELEASE_CHANNEL: "dev" })
  const run = (repo: string) => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", path.join(repoRoot, "scripts/write-codevalanche-desktop-update-feed.mjs")], { cwd: repoRoot, encoding: "utf8", windowsHide: true, env: { ...env, CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO: repo } })
  const bad = run("owner/name/extra")
  assert.notEqual(bad.status, 0, "a malformed destination must be refused")
  assert.match(bad.stderr, /release repository invalid/u)
  assert.throws(() => readFileSync(feedPath), "no feed may be written for a malformed destination")
  const good = run("Radovar-com/codevalanche-desktop-releases")
  assert.equal(good.status, 0, good.stderr)
  const feed = JSON.parse(readFileSync(feedPath, "utf8"))
  assert.equal(feed.releasesUrl, "https://github.com/Radovar-com/codevalanche-desktop-releases/releases")
  assert.ok(String(feed.installer?.url).startsWith("https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/v0.2.9500-dev-0123456789ab/"))
})

test("the website download has a plain name on stable: Codevalanche-Setup-<version>.exe, no channel, hash or codes (Maintainer, 27 Nov 2026)", () => {
  assert.equal(
    codevalancheDesktopPublicInstallerAssetName({ channel: "stable", version: "1.1.77", builtFileName: "Codevalanche-Desktop-Setup-1.1.77-stable-9b10c4b30c02.exe" }),
    "Codevalanche-Setup-1.1.77.exe",
  )
  assert.throws(() => codevalancheDesktopPublicInstallerAssetName({ channel: "stable", version: "1.1.76+1", builtFileName: "x.exe" }), /plain x\.y\.z/u)
  assert.equal(
    codevalancheDesktopPublicInstallerAssetName({ channel: "dev", version: "0.2.0-dev.1", builtFileName: "Codevalanche Setup dev.exe" }),
    "Codevalanche-Setup-dev.exe",
  )
  for (const script of ["scripts/write-codevalanche-desktop-update-feed.mjs", "scripts/publish-codevalanche-desktop-public-release.mjs"]) {
    assert.match(read(script), /codevalancheDesktopPublicInstallerAssetName\(/u, `${script} names the asset through the shared rule`)
  }
})
