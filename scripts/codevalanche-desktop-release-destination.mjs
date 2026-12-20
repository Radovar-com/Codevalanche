// GR-21: ONE release-destination identity for the feed generator, the
// publisher and the compiled client.
//
// The generator and the publisher each carried their own copy of the default
// repository literal (and only the publisher validated an override), while the
// installed shell reads a feed URL compiled from a THIRD copy in
// desktop/src-tauri/src/sidecar.rs (CODEVALANCHE_STABLE_UPDATE_FEED_URL and
// CODEVALANCHE_DEV_UPDATE_FEED_URL). A move
// of one copy (e.g. the planned Radovar destination) without the others would
// publish feeds no compiled client ever reads. This module is the single JS
// source; tests/updates/codevalanche-desktop-release-destination.test.mts pins the
// Rust constant to it, so the three can only change together.
//
// S2-UPDATE (3): builds read their feed from the Radovar-com organization (the
// compiled CODEVALANCHE_DEV_UPDATE_FEED_URL moved together with this default, as
// the ratchet requires). The personal-account repository is retired: nothing is
// published there any more.

export const CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO = "Radovar-com/codevalanche-desktop-releases"
export const CODEVALANCHE_DESKTOP_RELEASE_REPO_ENV = "CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO"

const REPO_SHAPE = /^[0-9A-Za-z](?:[0-9A-Za-z._-]{0,99})\/[0-9A-Za-z](?:[0-9A-Za-z._-]{0,99})$/u

/** The validated `owner/name` destination; throws on a malformed override. */
export function resolveCodevalancheDesktopReleaseRepo(env = process.env) {
  const releaseRepo = env[CODEVALANCHE_DESKTOP_RELEASE_REPO_ENV] || CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO
  if (!REPO_SHAPE.test(releaseRepo)) throw new Error("release repository invalid")
  return releaseRepo
}

function windowsSuffix(arch = "x64") {
  if (arch === "x64") return ""
  if (arch === "arm64") return "-arm64"
  throw new Error("unsupported_windows_architecture")
}

/**
 * The installer's name on the public release, which is what a person downloads
 * from the website (Maintainer, 27 Nov 2026: a plain name, no channel, hash or codes).
 * Stable gets `Codevalanche-Setup-<version>.exe`; other channels keep the build's
 * own file name with spaces dashed, as GitHub would otherwise dot them.
 */
export function codevalancheDesktopPublicInstallerAssetName({ channel, version, builtFileName, arch }) {
  const suffix = windowsSuffix(arch)
  if (channel === CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_CHANNEL) {
    if (!/^\d+\.\d+\.\d+$/.test(String(version))) {
      throw new Error(`[release] stable installer name needs a plain x.y.z version, got ${version}`)
    }
    return `Codevalanche-Setup-${version}${suffix}.exe`
  }
  const name = String(builtFileName).replaceAll(" ", "-")
  if (name.endsWith("-arm64.exe") !== Boolean(suffix)) throw new Error("installer_arch_mismatch")
  return name
}

/** The per-channel feed asset name the publisher uploads and clients fetch. */
export function codevalancheDesktopUpdateFeedAssetName(channel, arch) {
  return `codevalanche-desktop-update-feed-${channel}${windowsSuffix(arch)}.json`
}

/** The `releases/latest/download` feed URL for `repo` and `channel`. */
export function codevalancheDesktopLatestFeedUrl(repo, channel, arch) {
  return `https://github.com/${repo}/releases/latest/download/${codevalancheDesktopUpdateFeedAssetName(channel, arch)}`
}

// APP-03: the public channel, and the one channel that owns `releases/latest`.
//
// `releases/latest` is ONE release per repository: the newest published
// non-prerelease, whatever its channel. While dev was the only channel its feed
// could live there; with stable beside it, whichever channel published last
// would 404 the other's `releases/latest/download/<feed>` URL. So:
//   * stable keeps the `releases/latest/download` convention (its release is
//     created as a draft and published in one call, so the feed appears
//     atomically) and is the only channel the publisher marks Latest;
//   * every other channel is published with `--latest=false` and its clients
//     read the feed from a rolling per-channel prerelease (`update-feed-dev`),
//     the same pattern as the `harness-manifest` release below. A dev publish
//     therefore can never move what a stable client reads.
export const CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_CHANNEL = "stable"

/** The rolling release tag that carries a non-public channel's feed; null for stable. */
export function codevalancheDesktopChannelFeedTag(channel) {
  return channel === CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_CHANNEL ? null : `update-feed-${channel}`
}

/**
 * The feed URL a client compiled for `repo` and `channel` reads.
 * desktop/src-tauri/src/sidecar.rs compiles the default repo's stable and dev
 * values; tests/updates/codevalanche-desktop-release-destination.test.mts pins them here.
 */
export function codevalancheDesktopChannelFeedUrl(repo, channel, arch) {
  const tag = codevalancheDesktopChannelFeedTag(channel)
  return tag
    ? `https://github.com/${repo}/releases/download/${tag}/${codevalancheDesktopUpdateFeedAssetName(channel, arch)}`
    : codevalancheDesktopLatestFeedUrl(repo, channel, arch)
}

/**
 * HM-MOVE: the rolling `harness-manifest` prerelease asset URL a client compiled
 * for `repo` reads. lib/desktop/codevalancheDesktopHarnessManifest.ts compiles the
 * default repo's value; tests/agents/codevalanche-harness-manifest-radovar-source.test.mts
 * pins the two together.
 */
export function codevalancheHarnessManifestUrl(repo) {
  return `https://github.com/${repo}/releases/download/harness-manifest/codevalanche-harness-manifest.v1.json`
}
