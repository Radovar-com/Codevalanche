// Emits the PUBLIC update feed JSON for one built release.
//
// Owner decision 2026-08-29 (the WO-NEXT-WORKING-RELEASE R4 follow-up): the
// installed client reads a public JSON feed published as a GitHub release
// asset; no credential is involved anywhere. This script derives the feed from
// the update manifest the build already wrote
// (scripts/write-codevalanche-desktop-update-manifest.mjs), so the feed can
// never disagree with the artifact it points at: fileName, sizeBytes and
// sha512 all come from the manifest, and the sha512 is what the Rust
// downloader verifies before any byte is promoted.
//
// The download URL points at the versioned release tag (not "latest"), so a
// feed that has been fetched keeps naming exactly one artifact even if a newer
// release is published while the download runs.
//
// -- SIGNER IDENTITY (added 2026-09-03) -------------------------------------
// A PINNED client compares `signerSubjectSha256` / `signerThumbprintSha256` in
// this feed against the pins its shell was built with, and refuses the whole
// feed when they disagree. Until now no producer wrote those two fields, so a
// pinned channel could not be delivered at all (WORKER3-COMPLEMENT-31-20260903
// §5.2).
//
// This script stamps them, and ONLY when an explicit signing identity is
// supplied (see scripts/codevalanche-desktop-feed-signer-identity.mjs). With no
// identity the emitted feed is byte-identical to what it has always been, which
// is what keeps the shipped unsigned dev channel exactly where it is.
//
// Stamping is not a declaration: the installer named by the manifest is
// re-probed with the product's own Authenticode leaf, and the feed is refused
// unless that leaf IS the declared signer. There is deliberately no flag that
// stands in for the probe, and placeholder digests are refused before it.

import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  CODEVALANCHE_DESKTOP_RELEASE_CHANNELS,
  assertCodevalancheDesktopTauriReleaseBinding,
  normalizeCodevalancheDesktopReleaseChannel,
} from "./codevalanche-desktop-tauri-release-binding.mjs"
import {
  corroborateCodevalancheDesktopInstallerSigner,
  readCodevalancheDesktopFeedSignerIdentity,
} from "./codevalanche-desktop-feed-signer-identity.mjs"
import { readCodevalancheProcessSupervisorAuthenticodeIdentity } from "./prepare-codevalanche-process-supervisor-package.mjs"
import { stampCodevalancheDesktopUpdateFeedSignerIdentity } from "../lib/desktop/updates/codevalancheDesktopUpdateFeedSignerIdentity.ts"
import {
  codevalancheDesktopPublicInstallerAssetName,
  codevalancheDesktopUpdateFeedAssetName,
  resolveCodevalancheDesktopReleaseRepo,
} from "./codevalanche-desktop-release-destination.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const distDir = process.env.CODEVALANCHE_DESKTOP_DIST_DIR || path.join(repoRoot, "dist-tauri")
const manifestPath = process.env.CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH
  || path.join(distDir, "creator-desktop-update-manifest.json")
const buildReceiptPath = process.env.CODEVALANCHE_DESKTOP_TAURI_BUILD_RECEIPT_PATH
  || path.join(distDir, "codevalanche-desktop-tauri-build-receipt.json")
let releaseRepo
try {
  releaseRepo = resolveCodevalancheDesktopReleaseRepo(process.env)
} catch {
  throw new Error("[update-feed] release repository invalid")
}

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
if (!existsSync(buildReceiptPath)) {
  throw new Error(`[update-feed] build receipt missing: ${buildReceiptPath}`)
}
const buildReceipt = JSON.parse(readFileSync(buildReceiptPath, "utf8"))
const releaseBinding = assertCodevalancheDesktopTauriReleaseBinding({ manifest, receipt: buildReceipt })
const channel = normalizeCodevalancheDesktopReleaseChannel(
  process.env.CODEVALANCHE_DESKTOP_RELEASE_CHANNEL || releaseBinding.channel,
)
if (channel !== releaseBinding.channel) throw new Error("[update-feed] release_channel_mismatch")
// An explicit path may stage a scratch file. It must never redirect a
// restored build to the other architecture's or another channel's live name.
const feedAsset = codevalancheDesktopUpdateFeedAssetName(channel, manifest.arch)
const feedPath = process.env.CODEVALANCHE_DESKTOP_UPDATE_FEED_PATH || path.join(distDir, feedAsset)
const outputName = path.basename(feedPath).replace(/[. ]+$/u, "").toLowerCase()
if (outputName !== feedAsset && CODEVALANCHE_DESKTOP_RELEASE_CHANNELS.some((candidate) =>
  ["x64", "arm64"].some((arch) => codevalancheDesktopUpdateFeedAssetName(candidate, arch) === outputName)
)) {
  throw new Error("[update-feed] release_feed_destination_mismatch")
}
if (!manifest.version) throw new Error("[update-feed] manifest has no version")
if (!manifest.installer?.fileName) throw new Error("[update-feed] manifest has no installer fileName")
if (!manifest.installer?.sha512) {
  throw new Error("[update-feed] manifest has no installer sha512 — the client refuses to promote an unverifiable artifact")
}
if (!(manifest.installer.sizeBytes > 0)) throw new Error("[update-feed] manifest has no installer sizeBytes")

// Every dev build carries the same `version` (0.2.0); what tells them apart is
// the artifact version with the build stamp. Publishing the bare version would
// make every dev release compare equal to the running one and never be
// offered, and would collide on the same release tag. Other channels keep the
// plain version.
const feedVersion = channel === "dev" && typeof manifest.artifactVersion === "string" && manifest.artifactVersion.trim()
  ? manifest.artifactVersion.trim()
  : manifest.version
const releaseTag = process.env.CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_TAG || `v${feedVersion}`
// The publisher uploads the installer under this public name (plain on stable),
// and the feed must reference exactly that.
const assetFileName = codevalancheDesktopPublicInstallerAssetName({
  channel,
  version: feedVersion,
  builtFileName: manifest.installer.fileName,
  arch: manifest.arch,
})

const feed = {
  arch: manifest.arch,
  appName: manifest.appName,
  version: feedVersion,
  commit: manifest.commit,
  channel,
  generatedAt: manifest.generatedAt,
  updateSource: "public-github-releases",
  releasesUrl: `https://github.com/${releaseRepo}/releases`,
  autoUpdateReady: true,
  rolloutStage: (process.env.CODEVALANCHE_DESKTOP_ROLLOUT_STAGE || "general").trim().toLowerCase(),
  installer: {
    url: `https://github.com/${releaseRepo}/releases/download/${releaseTag}/${encodeURIComponent(assetFileName)}`,
    fileName: assetFileName,
    sizeBytes: manifest.installer.sizeBytes,
    sha512: manifest.installer.sha512,
  },
}

if (!["canary", "staged", "general"].includes(feed.rolloutStage)) {
  throw new Error(`[update-feed] invalid rollout stage: ${feed.rolloutStage}`)
}

// The identity is resolved for THIS channel, so a stable certificate cannot be
// stamped onto a dev feed by leaving an environment variable set.
const signerIdentity = readCodevalancheDesktopFeedSignerIdentity({ channel })
if (signerIdentity.kind === "refused") {
  throw new Error(`[update-feed] ${signerIdentity.code}: ${signerIdentity.detail}`)
}
let stampedFeed = feed
if (signerIdentity.kind === "identity") {
  const installerPath = manifest.installer?.path
  if (!installerPath || !existsSync(installerPath)) {
    throw new Error(
      "[update-feed] feed_signer_installer_missing: a signer identity was supplied but the manifest"
      + ` installer is not on disk (${installerPath || "no path"}); the identity cannot be corroborated`,
    )
  }
  const corroborated = corroborateCodevalancheDesktopInstallerSigner({
    installerPath,
    identity: signerIdentity.identity,
    readIdentity: readCodevalancheProcessSupervisorAuthenticodeIdentity,
  })
  if (corroborated.kind === "refused") {
    throw new Error(`[update-feed] ${corroborated.code}: ${corroborated.detail}`)
  }
  stampedFeed = stampCodevalancheDesktopUpdateFeedSignerIdentity(feed, signerIdentity.identity)
}

writeFileSync(feedPath, `${JSON.stringify(stampedFeed, null, 2)}\n`, "utf8")
console.log(`[update-feed] Wrote ${feedPath} -> ${feed.installer.url}`)
console.log(
  signerIdentity.kind === "identity"
    ? `[update-feed] signer identity stamped from ${signerIdentity.source}`
      + ` (subject ${signerIdentity.identity.subjectSha256.slice(0, 12)}…,`
      + ` thumbprint ${signerIdentity.identity.thumbprintSha256.slice(0, 12)}…)`
    : "[update-feed] no signer identity supplied — unsigned channel feed, unchanged",
)
