// Publishes ONE built release to the PUBLIC artifacts repository.
//
// The release repository is separate from the source repository. This script uploads
// exactly four kinds of artifact — the installer, its blockmap, latest.yml and
// the JSON update feed — to a GitHub release on the public artifacts repo, so
// that
//   releases/latest/download/codevalanche-desktop-update-feed-<channel>.json
// (the URL baked into packaged clients) resolves to it once the release is
// the latest.
//
// The release is created as a DRAFT, every asset is uploaded onto it, and the
// draft is published LAST — one call, after the last byte has landed. A draft
// does not exist as far as `releases/latest` is concerned, so the previous
// complete release keeps answering for the whole upload.
//
// Measured 2026-09-04 (COMPUTER-USE-TEST-20260904.md, Round 7, D28): with the
// release created public first and the assets uploaded afterwards, an app that
// launched 40 s into that window read HTTP 404 from the feed URL and showed a
// failed update check for the rest of its session. The feed is still the LAST
// asset uploaded, so a re-upload onto an already-public release (the only case
// that cannot be made atomic) narrows that window to the feed alone.
//
// R1 discipline from the 0.1.24 incident: refuses a dirty worktree unless the
// caller explicitly acknowledges with CODEVALANCHE_DESKTOP_PUBLISH_ALLOW_DIRTY=1
// (for publishing an already-built artifact from a checkout that moved on).
// Auth: the ambient gh keyring login; GH_TOKEN is deliberately cleared so a
// stale exported token cannot shadow it (see the gh-token-shadow trap).
//
// -- SIGNER IDENTITY (added 2026-09-03) -------------------------------------
// The feed writer stamps `signerSubjectSha256` / `signerThumbprintSha256` when
// an explicit signing identity is supplied. This script is the second,
// independent look at that stamp, and it is fail-closed in BOTH directions:
//
//   * an identity supplied and the feed NOT stamped (or stamped with different
//     digests) is a refusal - the two steps disagree about who signed;
//   * a feed stamped and NO identity supplied is also a refusal, because a
//     publish that cannot corroborate the stamp would be uploading an authority
//     claim it never checked.
//
// A feed with no stamp and no identity supplied publishes exactly as before.
// That is the shipped unsigned dev channel and it is untouched.
//
// -- CHANNELS AND `releases/latest` (APP-03) ---------------------------------
// `releases/latest` is one release per repository. Only a STABLE release is
// published as Latest (`--latest`); every other channel is published with
// `--latest=false`, so a dev publish can never take `releases/latest` away from
// the stable feed every user reads. A non-stable channel's clients read their
// feed from the rolling `update-feed-<channel>` prerelease, which this script
// refreshes LAST, after the versioned release is public
// (scripts/codevalanche-desktop-release-destination.mjs).
//
// -- DRY RUN (rehearsal) -----------------------------------------------------
//   node --experimental-strip-types scripts/publish-codevalanche-desktop-public-release.mjs --dry-run
// (or CODEVALANCHE_DESKTOP_PUBLISH_DRY_RUN=1) runs every local check above and
// below, but calls `gh` NOT AT ALL: no read, no write, nothing pushed. It writes
// <dist>/publish-dry-run/<channel>/ with the would-be feed (named as the client
// fetches it) and publish-plan.json: destination, tag, Latest flag, the assets
// in upload order with size and SHA-256, the exact gh commands in order, the
// feed URL clients read, and every BLOCKER a real publish would stop at
// (unsigned feed, missing readiness evidence, dirty tree). Exit 0 = a real
// publish would proceed; exit 2 = blockers listed.

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  assertCanonicalCodevalancheDesktopReleaseChannel,
  assertCodevalancheDesktopTauriReleaseBinding,
  normalizeCodevalancheDesktopReleaseChannel,
} from "./codevalanche-desktop-tauri-release-binding.mjs"
import {
  corroborateCodevalancheDesktopInstallerSigner,
  readCodevalancheDesktopFeedSignerIdentity,
} from "./codevalanche-desktop-feed-signer-identity.mjs"
import { readCodevalancheProcessSupervisorAuthenticodeIdentity } from "./prepare-codevalanche-process-supervisor-package.mjs"
import { readCodevalancheDesktopUpdateFeedSignerIdentity } from "../lib/desktop/updates/codevalancheDesktopUpdateFeedSignerIdentity.ts"
import { assessCodevalancheDesktopPublicationQualification } from "./release/publication-qualification.mjs"
import { assessCodevalancheDesktopOwnerReadinessWaiver } from "./release/owner-readiness-waiver.mjs"
import {
  CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_CHANNEL,
  codevalancheDesktopChannelFeedTag,
  codevalancheDesktopChannelFeedUrl,
  codevalancheDesktopPublicInstallerAssetName,
  codevalancheDesktopUpdateFeedAssetName,
  resolveCodevalancheDesktopReleaseRepo,
} from "./codevalanche-desktop-release-destination.mjs"
import { assertCodevalancheDesktopUpdateFeedPublicationTrust } from "./release/update-feed-trust-gate.mjs"
import { dailyProbePublicationProblems } from "./release/daily-probe-gate.mjs"
import { publicSourceCalls, publicSourceProblem } from "./release/public-source-gate.mjs"
import { DEFENDER_SCAN_RECEIPT_FILE_NAME, defenderScanReceiptProblems } from "./release/defender-installer-scan.mjs"
import { compareCodevalancheDesktopVersions } from "../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const dryRun = process.argv.slice(2).includes("--dry-run") || process.env.CODEVALANCHE_DESKTOP_PUBLISH_DRY_RUN === "1"
// Dry run: what a real publish would stop at, collected instead of thrown.
const blockers = []
const block = (message) => {
  if (!dryRun) throw new Error(message)
  blockers.push(message)
  console.error(`[publish] DRY RUN blocker: ${message}`)
}
const plannedGhCalls = []
const distDir = process.env.CODEVALANCHE_DESKTOP_DIST_DIR || path.join(repoRoot, "dist-tauri")
const manifestPath = process.env.CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH
  || path.join(distDir, "creator-desktop-update-manifest.json")
const buildReceiptPath = process.env.CODEVALANCHE_DESKTOP_TAURI_BUILD_RECEIPT_PATH
  || path.join(distDir, "codevalanche-desktop-tauri-build-receipt.json")
let releaseRepo
try {
  releaseRepo = resolveCodevalancheDesktopReleaseRepo(process.env)
} catch {
  throw new Error("[publish] release repository invalid")
}
const ghBoundary = resolveProcessBoundary("CODEVALANCHE_DESKTOP_GH_EXECUTABLE", "gh")
const gitBoundary = resolveProcessBoundary("CODEVALANCHE_DESKTOP_GIT_EXECUTABLE", "git")

const gh = (args, opts = {}) => {
  if (dryRun) {
    // Nothing leaves the machine: a would-be read answers "not found", which
    // plans the full create path.
    plannedGhCalls.push(["gh", ...args])
    if (args[0] === "release" && args[1] === "view") throw new Error("dry run: not queried")
    return ""
  }
  return execFileSync(ghBoundary.executable, [...ghBoundary.prefixArgs, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GH_TOKEN: "" },
    ...opts,
  }).trim()
}

const git = (args) => execFileSync(gitBoundary.executable, [...gitBoundary.prefixArgs, ...args], {
  cwd: repoRoot,
  encoding: "utf8",
}).trim()

if (git(["status", "--porcelain", "--ignore-submodules=dirty"]) && process.env.CODEVALANCHE_DESKTOP_PUBLISH_ALLOW_DIRTY !== "1") {
  block("[publish] refusing to publish from a dirty worktree (set CODEVALANCHE_DESKTOP_PUBLISH_ALLOW_DIRTY=1 only for an already-built artifact)")
}

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
if (!existsSync(buildReceiptPath)) {
  throw new Error(`[publish] build receipt missing: ${buildReceiptPath}`)
}
const buildReceipt = JSON.parse(readFileSync(buildReceiptPath, "utf8"))
const releaseBinding = assertCodevalancheDesktopTauriReleaseBinding({ manifest, receipt: buildReceipt })
const channel = normalizeCodevalancheDesktopReleaseChannel(
  process.env.CODEVALANCHE_DESKTOP_RELEASE_CHANNEL || releaseBinding.channel,
)
if (channel !== releaseBinding.channel) throw new Error("[publish] release_channel_mismatch")
// Every dev build carries the same package version (0.2.0); the artifact
// version with the build stamp is what tells them apart, and it is what the
// feed writer already publishes as `feed.version`. The release tag, the title
// and the feed check below all follow the same value, so a dev publish cannot
// refuse its own feed (measured 2026-09-02: "feed version 0.2.0-dev.… does not
// match manifest version 0.2.0" after an otherwise complete build).
const version = channel === "dev" && typeof manifest.artifactVersion === "string" && manifest.artifactVersion.trim()
  ? manifest.artifactVersion.trim()
  : manifest.version
if (!version) throw new Error("[publish] manifest has no version")
const releaseTag = process.env.CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_TAG || `v${version}`
if (!/^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$/u.test(releaseTag)) {
  throw new Error("[publish] release tag invalid")
}

const installerPath = manifest.installer?.path
if (!installerPath || !existsSync(installerPath)) {
  throw new Error(`[publish] installer missing: ${installerPath}`)
}
if (statSync(installerPath).size !== releaseBinding.installer.sizeBytes) {
  throw new Error("[publish] installer size no longer matches the release-bound receipt")
}
const installerSha512 = createHash("sha512").update(readFileSync(installerPath)).digest("base64")
if (installerSha512 !== releaseBinding.installer.sha512) {
  throw new Error("[publish] installer bytes no longer match the release-bound receipt")
}
// Maintainer, 2 Nov 2026: an unsigned installer is only published after Windows
// Defender scanned exactly these bytes, recently, with recent signatures, and
// found nothing. There is no override: rescan instead.
const defenderReceiptPath = process.env.CODEVALANCHE_DESKTOP_DEFENDER_SCAN_RECEIPT_PATH
  || path.join(distDir, DEFENDER_SCAN_RECEIPT_FILE_NAME)
{
  const defenderReceipt = existsSync(defenderReceiptPath) ? JSON.parse(readFileSync(defenderReceiptPath, "utf8")) : null
  const installerSha256 = createHash("sha256").update(readFileSync(installerPath)).digest("hex")
  const problems = defenderScanReceiptProblems(defenderReceipt, { installerSha256 })
  if (problems.length) {
    block(`[publish] Windows Defender scan required (${problems.join(", ")}): run node scripts/release/defender-installer-scan.mjs --installer "${installerPath}" --receipt "${defenderReceiptPath}"`)
  } else {
    console.log(`[publish] Windows Defender: clean scan of these bytes at ${defenderReceipt.scannedAt} (signatures ${defenderReceipt.tool?.signatureVersion ?? "?"})`)
  }
}
// Maintainer, 23 Dec 2026: the everyday functions were tried in the built app on both platforms, on this
// exact commit. The Linux build leaves its receipt in dist-tauri-linux; copy it beside the installer
// when that build ran on another machine.
for (const problem of await dailyProbePublicationProblems({ repoRoot, commit: releaseBinding.commit, folders: [distDir, path.join(repoRoot, "dist-tauri-linux")] })) block(`[publish] ${problem}`)
const feedPath = process.env.CODEVALANCHE_DESKTOP_UPDATE_FEED_PATH
  || path.join(distDir, `codevalanche-desktop-update-feed-${channel}.json`)
if (!existsSync(feedPath)) {
  throw new Error(`[publish] feed missing (run scripts/write-codevalanche-desktop-update-feed.mjs first): ${feedPath}`)
}
const feed = JSON.parse(readFileSync(feedPath, "utf8"))
if (feed.version !== version) {
  throw new Error(`[publish] feed version ${feed.version} does not match manifest version ${version}`)
}
if (feed.commit !== releaseBinding.commit) {
  throw new Error(`[publish] feed commit ${feed.commit} does not match release commit ${releaseBinding.commit}`)
}
assertCanonicalCodevalancheDesktopReleaseChannel(feed.channel)
if (feed.channel !== channel) {
  throw new Error(`[publish] feed channel ${feed.channel} does not match release channel ${channel}`)
}
if (!["canary", "staged", "general"].includes(feed.rolloutStage)) {
  throw new Error("[publish] feed rollout stage invalid")
}
if (feed.releasesUrl !== `https://github.com/${releaseRepo}/releases`) {
  throw new Error("[publish] feed releases URL does not match the chosen release repository")
}
const assetFileName = feed.installer?.fileName
if (!assetFileName) throw new Error("[publish] feed has no installer fileName")
const expectedAssetFileName = codevalancheDesktopPublicInstallerAssetName({
  channel,
  version,
  builtFileName: releaseBinding.installer.fileName,
})
if (
  assetFileName !== expectedAssetFileName
  || path.basename(assetFileName) !== assetFileName
) throw new Error("[publish] feed installer file name does not match the release-bound installer")
if (
  feed.installer.sizeBytes !== releaseBinding.installer.sizeBytes
  || feed.installer.sha512 !== releaseBinding.installer.sha512
) throw new Error("[publish] feed installer bytes do not match the release-bound receipt")
const expectedInstallerUrl = `https://github.com/${releaseRepo}/releases/download/${releaseTag}/${encodeURIComponent(assetFileName)}`
if (feed.installer.url !== expectedInstallerUrl) {
  throw new Error("[publish] feed installer URL does not match the chosen release destination")
}

// The signer identity, checked before a single byte is uploaded.
const declaredIdentity = readCodevalancheDesktopFeedSignerIdentity({ channel })
if (declaredIdentity.kind === "refused") {
  throw new Error(`[publish] ${declaredIdentity.code}: ${declaredIdentity.detail}`)
}
const feedIdentity = readCodevalancheDesktopUpdateFeedSignerIdentity(feed)
if (feedIdentity.kind === "refused") {
  throw new Error(`[publish] feed ${feedIdentity.code}: ${feedIdentity.detail}`)
}
if (declaredIdentity.kind === "identity") {
  if (feedIdentity.kind !== "identity") {
    throw new Error(
      "[publish] feed_signer_identity_missing: a signing identity was supplied but the feed carries no"
      + " signer identity; re-run scripts/write-codevalanche-desktop-update-feed.mjs with the same identity",
    )
  }
  if (
    feedIdentity.identity.subjectSha256 !== declaredIdentity.identity.subjectSha256
    || feedIdentity.identity.thumbprintSha256 !== declaredIdentity.identity.thumbprintSha256
  ) {
    throw new Error("[publish] feed_signer_identity_mismatch: the feed names a different signer than the supplied identity")
  }
  // Re-probe here too. The feed was written by an earlier step, possibly in an
  // earlier session; what is about to be uploaded is THIS installer.
  const corroborated = corroborateCodevalancheDesktopInstallerSigner({
    installerPath,
    identity: declaredIdentity.identity,
    readIdentity: readCodevalancheProcessSupervisorAuthenticodeIdentity,
  })
  if (corroborated.kind === "refused") {
    throw new Error(`[publish] ${corroborated.code}: ${corroborated.detail}`)
  }
} else if (feedIdentity.kind === "identity") {
  throw new Error(
    "[publish] feed_signer_identity_uncorroborated: the feed carries a signer identity but none was supplied"
    + " to this step, so the claim cannot be checked; set CODEVALANCHE_DESKTOP_RELEASE_SIGNER_IDENTITY_PATH"
    + " (or the SIGNER_SUBJECT/THUMBPRINT_SHA256 pair) to the same identity the feed was stamped with",
  )
}

const blockMapPath = manifest.blockMap?.path
const latestYmlPath = manifest.latestYml?.path
// Other platforms' packages of the same release (1.1.86: the Linux .deb and the
// SHA256SUMS list), named in a JSON file with the exact asset name and SHA-256
// each must have. Checked here, before any GitHub call; uploaded onto the draft
// before the feed, so the release is never public without them.
const extraAssets = readExtraAssets(process.env.CODEVALANCHE_DESKTOP_PUBLISH_EXTRA_ASSETS_PATH)
// Override for publishing an already-built release whose notes the checkout has
// since regenerated for a newer build.
const notesPath = process.env.CODEVALANCHE_DESKTOP_RELEASE_NOTES_PATH
  || path.join(repoRoot, "desktop", "src-tauri", "build-info", "release-notes.generated.md")

// 0. CVX-029/SCL-15: a non-dev promotion consumes the production-readiness
// authority HERE, before any GitHub mutation, bound to this commit and these
// installer bytes. Dev stays an explicitly unqualified route.
let publicationQualification
try {
  let readinessReport = null
  const installerSha256 = createHash("sha256").update(readFileSync(installerPath)).digest("hex")
  const indexPath = process.env.CODEVALANCHE_DESKTOP_PRODUCTION_READINESS_INDEX_PATH
  const waiverPath = process.env.CODEVALANCHE_DESKTOP_PUBLISH_OWNER_READINESS_WAIVER_PATH
  if (channel !== "dev" && !indexPath && waiverPath) {
    // Owner 20 Oct 2026: an explicit written waiver bound to this exact
    // release (scripts/release/owner-readiness-waiver.mjs). Only consulted when
    // no readiness index exists, so it never hides a blocked report.
    publicationQualification = assessCodevalancheDesktopOwnerReadinessWaiver(
      JSON.parse(readFileSync(waiverPath, "utf8")),
      { channel, version, sourceCommit: releaseBinding.commit, installerSha256 },
    )
    console.error(`[publish] !!! OWNER WAIVER: ${channel} ${version} is published WITHOUT production-readiness qualification (decided by ${publicationQualification.owner} at ${publicationQualification.decidedAt}; skipped: ${publicationQualification.skipped.join(", ")}) !!!`)
  } else {
    if (channel !== "dev") {
      if (!indexPath) throw new Error("publication_readiness_missing: set CODEVALANCHE_DESKTOP_PRODUCTION_READINESS_INDEX_PATH to the production-readiness input index")
      const { verifyProductionReadiness } = await import("./release/production-readiness.mjs")
      readinessReport = await verifyProductionReadiness({ indexPath, repoRoot })
    }
    publicationQualification = assessCodevalancheDesktopPublicationQualification({
      channel,
      platform: "windows",
      sourceCommit: releaseBinding.commit,
      installerSha256,
      report: readinessReport,
    })
  }
} catch (error) {
  block(`[publish] ${error instanceof Error ? error.message : String(error)}`)
}
if (publicationQualification) console.log(`[publish] publication qualification: ${publicationQualification.mode} (${channel})`)

// 0b. S2-UPDATE review B1: the installer and feed published below reach users
// only if the feed trust compiled into THIS source is usable and the feed is
// signed by one of its keys; otherwise every client built from it would refuse
// every feed forever. Fail closed before any GitHub mutation. The only escape is
// a rehearsal against a substituted gh boundary (tests), and it is loud.
if (
  process.env.CODEVALANCHE_DESKTOP_PUBLISH_REHEARSAL_SKIP_FEED_TRUST_GATE === "1"
  && process.env.CODEVALANCHE_DESKTOP_GH_EXECUTABLE_ARGS
) {
  console.error("[publish] !!! REHEARSAL: feed trust gate SKIPPED (substituted gh boundary); this run must never reach users !!!")
} else {
  try {
    const feedKeyId = assertCodevalancheDesktopUpdateFeedPublicationTrust({ feed })
    console.log(`[publish] feed trust: signed by compiled key ${feedKeyId}`)
  } catch (error) {
    block(`[publish] ${error instanceof Error ? error.message : String(error)}`)
  }
}

// 0b2. Maintainer, 22 Dec 2026: the public repository is never behind a public
// version. The commit this installer was built from is already on its main
// branch, with the same version number. A dry run makes no network call, so it
// lists the two reads and does not judge them.
if (channel === CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_CHANNEL) {
  if (dryRun) {
    for (const call of Object.values(publicSourceCalls(releaseBinding.commit))) gh(call)
    console.log("[publish] DRY RUN: the public source is checked only by a real publish")
  } else {
    const problem = publicSourceProblem({ version, commit: releaseBinding.commit, read: gh })
    if (problem) block(`[publish] ${problem}`)
    else console.log(`[publish] public source: ${version} at ${releaseBinding.commit}`)
  }
}

// 0c. Owner 20 Oct 2026: each EXE has its own, higher number. A client offers
// only a version its own comparator ranks above the one it runs, so a publish
// whose version is not above what the channel's live feed already offers would
// reach nobody (or step backwards). Same version from the same commit is a
// re-run of this publish and proceeds. No live feed yet = first publish.
const feedAssetName = codevalancheDesktopUpdateFeedAssetName(channel)
const liveFeedTag = codevalancheDesktopChannelFeedTag(channel)
let liveFeedText = ""
try {
  // Stable clients read `releases/latest`, which `gh release download` with no
  // tag resolves to; other channels read their rolling feed release.
  liveFeedText = gh(["release", "download", ...(liveFeedTag ? [liveFeedTag] : []), "--repo", releaseRepo, "--pattern", feedAssetName, "--output", "-"])
} catch (error) {
  const detail = String(error?.stderr || error?.message || error).trim()
  if (!/release not found|no assets match|not found/iu.test(detail)) {
    block(`[publish] live_feed_unreadable: the ${channel} feed could not be read, so the version order cannot be checked: ${detail.split(/\r?\n/u)[0]}`)
  }
}
if (liveFeedText.trim()) {
  let liveFeed = null
  try {
    liveFeed = JSON.parse(liveFeedText)
  } catch {
    block(`[publish] live_feed_unreadable: the ${channel} feed is not JSON, so the version order cannot be checked`)
  }
  if (liveFeed && typeof liveFeed.version === "string") {
    const order = compareCodevalancheDesktopVersions(liveFeed.version, version)
    if (order < 0 || (order === 0 && liveFeed.commit !== releaseBinding.commit)) {
      block(`[publish] version_not_advanced: ${version} is not greater than ${liveFeed.version}, which the ${channel} feed already offers;`
        + " give this EXE its own number with `npm run desktop:version:next`, commit it and rebuild")
    }
  } else if (liveFeed) {
    block(`[publish] live_feed_unreadable: the ${channel} feed names no version, so the version order cannot be checked`)
  }
}

// 1. Create the release as a DRAFT if it does not exist yet (idempotent re-runs).
let existingRelease = null
try {
  existingRelease = JSON.parse(gh(["release", "view", releaseTag, "--repo", releaseRepo, "--json", "tagName,isDraft"]))
} catch {
  existingRelease = null
}
// A release this script created but never finished publishing is a draft, and a
// re-run finishes it. A release that is ALREADY public is re-uploaded in place:
// returning it to draft would point `releases/latest` at an older release for
// the length of the re-run, which is the same window of lies pointing the other
// way.
let releasePublishPending = existingRelease ? existingRelease.isDraft === true : true
if (!existingRelease) {
  const createArgs = ["release", "create", releaseTag, "--repo", releaseRepo, "--draft", "--title", `Codevalanche ${version}`]
  if (existsSync(notesPath) && readFileSync(notesPath, "utf8").trim()) {
    createArgs.push("--notes-file", notesPath)
  } else {
    createArgs.push("--notes", `Codevalanche ${version}`)
  }
  // Stable, latest and dev releases are ordinary releases; the other non-stable
  // channels keep the prerelease mark. Which release is Latest is decided
  // explicitly when the draft is published (below), never by GitHub's date rule.
  if (channel !== "stable" && channel !== "latest" && channel !== "dev") createArgs.push("--prerelease")
  gh(createArgs)
  console.log(`[publish] created DRAFT release ${releaseTag} on ${releaseRepo}`)
} else if (releasePublishPending) {
  console.log(`[publish] resuming the unpublished DRAFT release ${releaseTag} on ${releaseRepo}`)
} else {
  console.log(`[publish] release ${releaseTag} is already public; re-uploading its assets in place`)
}

// 2. Upload the installer under the dash-normalized asset name the feed names.
const uploads = []
const plannedAssets = []
const upload = (filePath, alias, tag = releaseTag) => {
  if (!filePath || !existsSync(filePath)) return
  // `gh release upload file#text` sets only the display LABEL; the asset keeps
  // the local basename (20 Oct 2026: the stable feed went up as
  // ...-stable-1.0.1.json and clients read 404). Stage a copy under the exact
  // asset name instead.
  let arg = filePath
  if (alias && alias !== path.basename(filePath) && !dryRun) {
    const stagedDir = path.join(distDir, "publish-staging", tag)
    mkdirSync(stagedDir, { recursive: true })
    arg = path.join(stagedDir, alias)
    copyFileSync(filePath, arg)
  }
  gh(["release", "upload", tag, arg, "--repo", releaseRepo, "--clobber"])
  const name = alias || path.basename(filePath)
  if (tag === releaseTag) uploads.push(name)
  if (dryRun) {
    const bytes = readFileSync(filePath)
    plannedAssets.push({ tag, name, source: filePath, sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") })
  }
}

// gh keeps the local basename; GitHub then dot-normalizes spaces. Copy-free
// rename: upload from a spaces-free staged name only when needed.
if (path.basename(installerPath) !== assetFileName) {
  if (dryRun) {
    // No staged copy in a rehearsal: the bytes were already bound above.
    upload(installerPath, assetFileName)
  } else {
    const stagedPath = path.join(path.dirname(installerPath), assetFileName)
    copyFileSync(installerPath, stagedPath)
    assertInstallerBytes(stagedPath, releaseBinding.installer)
    upload(stagedPath)
  }
} else {
  upload(installerPath)
}
if (blockMapPath && existsSync(blockMapPath)) upload(blockMapPath, `${assetFileName}.blockmap`)
if (latestYmlPath && existsSync(latestYmlPath)) upload(latestYmlPath)
for (const asset of extraAssets) upload(asset.path, asset.name)

// 3. LAST asset: the feed, which is what makes the release discoverable.
// Uploaded under the exact name clients fetch, whatever the local file is called.
upload(feedPath, feedAssetName)

// 4. LAST of all: publish the draft. Until this call returns, no client can see
// this release at all — `releases/latest/download/…` still resolves to the
// previous complete one — so there is no moment at which a client can read a
// half-uploaded release.
if (!uploads.includes(feedAssetName)) {
  throw new Error("[publish] feed asset was not uploaded; refusing to publish the release")
}
// 4a. Every asset on the release must be the bytes this run meant to upload:
// GitHub's own SHA-256 of each asset is compared with the local one before the
// draft becomes public. A missing, truncated or different asset refuses.
if (!dryRun) {
  const expected = new Map([
    [assetFileName, createHash("sha256").update(readFileSync(installerPath)).digest("hex")],
    ...(blockMapPath && existsSync(blockMapPath) ? [[`${assetFileName}.blockmap`, sha256Of(blockMapPath)]] : []),
    ...(latestYmlPath && existsSync(latestYmlPath) ? [[path.basename(latestYmlPath), sha256Of(latestYmlPath)]] : []),
    ...extraAssets.map((asset) => [asset.name, asset.sha256]),
    [feedAssetName, sha256Of(feedPath)],
  ])
  let remote = []
  try {
    remote = JSON.parse(gh(["release", "view", releaseTag, "--repo", releaseRepo, "--json", "assets"])).assets ?? []
  } catch (error) {
    throw new Error(`[publish] release_assets_unreadable: ${String(error?.message || error).split(/\r?\n/u)[0]}; the release stays a draft`)
  }
  for (const [name, sha256] of expected) {
    const found = remote.find((asset) => asset?.name === name)
    if (!found) throw new Error(`[publish] release_asset_missing: ${name} is not on ${releaseTag}; the release stays a draft`)
    if (String(found.digest ?? "").toLowerCase() !== `sha256:${sha256}`) {
      throw new Error(`[publish] release_asset_digest_mismatch: ${name} on ${releaseTag} is not the uploaded bytes; the release stays a draft`)
    }
  }
  console.log(`[publish] verified on ${releaseTag}: ${[...expected.keys()].join(", ")} (GitHub SHA-256 = local SHA-256)`)
}
const isPublicChannel = channel === CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_CHANNEL
if (releasePublishPending) {
  // Only stable becomes Latest; any other channel must never displace it.
  gh(["release", "edit", releaseTag, "--repo", releaseRepo, "--draft=false", isPublicChannel ? "--latest" : "--latest=false"])
  releasePublishPending = false
  console.log(`[publish] published release ${releaseTag} on ${releaseRepo}${isPublicChannel ? " as Latest" : " (not Latest)"}`)
}

// 5. Non-stable channels: their clients read the rolling per-channel feed
// release, refreshed only now that the installer it names is public.
const channelFeedTag = codevalancheDesktopChannelFeedTag(channel)
if (channelFeedTag) {
  let channelFeedRelease = null
  try {
    channelFeedRelease = JSON.parse(gh(["release", "view", channelFeedTag, "--repo", releaseRepo, "--json", "tagName,isDraft"]))
  } catch {
    channelFeedRelease = null
  }
  if (!channelFeedRelease) {
    gh([
      "release", "create", channelFeedTag, "--repo", releaseRepo, "--prerelease", "--latest=false",
      "--title", `Codevalanche ${channel} update feed`,
      "--notes", `Rolling ${channel}-channel update feed. Not a release for users.`,
    ])
  }
  upload(feedPath, feedAssetName, channelFeedTag)
  console.log(`[publish] refreshed the ${channel} feed on ${releaseRepo}@${channelFeedTag}`)
}

console.log(
  declaredIdentity.kind === "identity"
    ? `[publish] signer identity corroborated from ${declaredIdentity.source}`
      + ` (subject ${declaredIdentity.identity.subjectSha256.slice(0, 12)}…)`
    : "[publish] no signer identity supplied — unsigned channel publish, unchanged",
)
const clientFeedUrl = codevalancheDesktopChannelFeedUrl(releaseRepo, channel)
if (dryRun) {
  const planDir = path.join(distDir, "publish-dry-run", channel)
  mkdirSync(planDir, { recursive: true })
  writeFileSync(path.join(planDir, feedAssetName), readFileSync(feedPath))
  const plan = {
    schema: "codevalanche.desktop.publish-dry-run@1",
    generatedAt: new Date().toISOString(),
    ready: blockers.length === 0,
    blockers,
    releaseRepo,
    channel,
    version,
    releaseTag,
    commit: releaseBinding.commit,
    markedLatest: isPublicChannel,
    channelFeedTag,
    clientFeedUrl,
    feedSigned: typeof feed.feedSignature === "object" && feed.feedSignature !== null,
    feedCopy: path.join(planDir, feedAssetName),
    assets: plannedAssets,
    ghCalls: plannedGhCalls,
  }
  writeFileSync(path.join(planDir, "publish-plan.json"), `${JSON.stringify(plan, null, 2)}\n`, "utf8")
  console.log(`[publish] DRY RUN: nothing was sent to GitHub. Plan: ${path.join(planDir, "publish-plan.json")}`)
  console.log(`[publish] DRY RUN: would publish ${releaseRepo}@${releaseTag}: ${uploads.join(", ")}`)
  console.log(`[publish] DRY RUN: clients would read ${clientFeedUrl}`)
  console.log(blockers.length === 0 ? "[publish] DRY RUN: READY, a real publish would proceed" : `[publish] DRY RUN: NOT READY, ${blockers.length} blocker(s)`)
  process.exit(blockers.length === 0 ? 0 : 2)
}
console.log(`[publish] uploaded to ${releaseRepo}@${releaseTag}: ${uploads.join(", ")}`)
console.log(`[publish] clients read the feed at: ${clientFeedUrl}`)
if (isPublicChannel) console.log(`[publish] after the website is updated: node scripts/release/public-release-check.mjs ${version}`)

function resolveProcessBoundary(envName, fallbackExecutable) {
  const executable = process.env[envName] || fallbackExecutable
  const rawPrefix = process.env[`${envName}_ARGS`]
  let prefixArgs = []
  if (rawPrefix) {
    try {
      prefixArgs = JSON.parse(rawPrefix)
    } catch {
      throw new Error(`[publish] ${envName.toLowerCase()}_args_invalid`)
    }
    if (!Array.isArray(prefixArgs) || prefixArgs.some((arg) => typeof arg !== "string" || arg.length === 0)) {
      throw new Error(`[publish] ${envName.toLowerCase()}_args_invalid`)
    }
  }
  return { executable, prefixArgs }
}

function sha256Of(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex")
}

function readExtraAssets(listPath) {
  if (!listPath) return []
  let list
  try {
    list = JSON.parse(readFileSync(listPath, "utf8"))
  } catch {
    throw new Error("[publish] extra_assets_invalid: the extra assets list is not readable JSON")
  }
  if (!Array.isArray(list?.assets)) throw new Error("[publish] extra_assets_invalid: assets must be a list")
  const names = new Set()
  return list.assets.map((entry) => {
    const name = String(entry?.name ?? "")
    if (!/^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$/u.test(name) || names.has(name)) {
      throw new Error(`[publish] extra_assets_invalid: asset name ${JSON.stringify(name)} is not a single unique file name`)
    }
    names.add(name)
    const filePath = String(entry?.path ?? "")
    if (!filePath || !existsSync(filePath)) throw new Error(`[publish] extra_asset_missing: ${name}`)
    const sha256 = String(entry?.sha256 ?? "").toLowerCase()
    if (!/^[a-f0-9]{64}$/u.test(sha256)) throw new Error(`[publish] extra_assets_invalid: ${name} needs its SHA-256`)
    if (sha256Of(filePath) !== sha256) throw new Error(`[publish] extra_asset_bytes_mismatch: ${name} is not the named bytes`)
    return { name, path: filePath, sha256 }
  })
}

function assertInstallerBytes(filePath, expected) {
  if (statSync(filePath).size !== expected.sizeBytes) {
    throw new Error("[publish] upload alias size does not match the release-bound installer")
  }
  const sha512 = createHash("sha512").update(readFileSync(filePath)).digest("base64")
  if (sha512 !== expected.sha512) {
    throw new Error("[publish] upload alias bytes do not match the release-bound installer")
  }
}
