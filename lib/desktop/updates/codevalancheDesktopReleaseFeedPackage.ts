// Hosted release feed: the link between a signed build and the updater.
//
// The feed file itself lives at a stable, mutable URL (baseUrl/<channel>.json) —
// it has to, it is the pointer clients poll.
//
// Artifact URLs are CONTENT-ADDRESSED: baseUrl/<version>/<sha256>/<file>.
// Version scoping alone does not make a URL immutable — the same version can be
// rebuilt and re-uploaded over its own path. Putting the content digest in the
// path is what makes the address name the bytes: a different build produces a
// different digest and therefore a different URL, so a URL a client already
// resolved can never come back holding different content.
//
// Every asset carries a SHA-256 and a byte size MEASURED FROM THE FILE ON DISK,
// not copied out of a manifest. That is what makes "the feed refers to exactly
// the artifacts this release produced" checkable instead of asserted.
//
// Checksum split (ratified): SHA-512 stays the executable checksum the updater
// verifies against; SHA-256 is for publishing, content addressing and audit.

import {
  compareCodevalancheDesktopVersions,
  type CodevalancheDesktopReleaseManifest,
  type CodevalancheDesktopUpdateFeed,
} from "./codevalancheDesktopUpdateStatus.ts"
import { resolveCodevalancheDesktopFeedSignerIdentity, stampCodevalancheDesktopUpdateFeedSignerIdentity } from "./codevalancheDesktopUpdateFeedSignerIdentity.ts"

export type CodevalancheDesktopReleaseFeedAssetKind = "installer" | "blockmap" | "latest_yml"

/** What was actually measured on disk for one produced artifact. */
export type CodevalancheDesktopReleaseArtifactDigest = {
  readonly sha256: string
  readonly sizeBytes: number
  /** Base64 SHA-512 measured from the same stream. Present for artifacts the
   * updater will verify; the publish step re-derives it rather than trusting
   * the manifest. */
  readonly sha512?: string
}

export type CodevalancheDesktopReleaseFeedAsset = {
  kind: CodevalancheDesktopReleaseFeedAssetKind
  fileName: string
  localPath: string
  sizeBytes: number
  url: string
  /** Hex SHA-256 of the produced file. Mandatory for a publishable feed. */
  sha256?: string
  sha512?: string
}

/**
 * The published feed. A superset of CodevalancheDesktopUpdateFeed: the existing
 * parser reads what it knows and ignores the rest, so adding sha256 does not
 * disturb any consumer.
 */
export type CodevalancheDesktopHostedReleaseFeed = CodevalancheDesktopUpdateFeed & {
  installer?: CodevalancheDesktopUpdateFeed["installer"] & { sha256?: string }
  files?: Array<NonNullable<CodevalancheDesktopUpdateFeed["files"]>[number] & { sha256?: string }>
}

/**
 * Authenticode evidence for one specific installer. Bound to the file it was
 * taken from: a valid signature on some other binary proves nothing about the
 * artifact this feed publishes, so the digest travels with the verdict.
 */
export type CodevalancheDesktopReleaseSigningEvidence = {
  readonly fileName: string
  readonly path: string
  readonly sha256: string
  /** Measured alongside the digest. Carried so the digest and the size can never
   * be sourced from two different observations of the file. */
  readonly sizeBytes: number
  readonly status: string
  readonly subjectSha256: string | null
  readonly thumbprintSha256: string | null
}

/**
 * The signer this channel is allowed to publish. Same semantics the process
 * supervisor already uses: SHA-256 of the certificate subject and of the
 * uppercased thumbprint, both required or neither is a pin.
 */
export type CodevalancheDesktopReleaseSignerPins = {
  readonly subjectSha256?: string | null
  readonly thumbprintSha256?: string | null
}

/**
 * Pins are mandatory to publish. Absent, half-configured, or not matching the
 * observed signer are all refusals: a valid signature by SOME certificate is not
 * a signature by OUR certificate.
 */
function validateSignerPins(
  evidence: CodevalancheDesktopReleaseSigningEvidence,
  pins: CodevalancheDesktopReleaseSignerPins | null | undefined,
): string[] {
  const subjectPin = pins?.subjectSha256 ?? null
  const thumbprintPin = pins?.thumbprintSha256 ?? null
  if (!subjectPin && !thumbprintPin) return ["signer_pin_required"]
  if (!subjectPin || !thumbprintPin || !HEX_SHA256.test(subjectPin) || !HEX_SHA256.test(thumbprintPin)) {
    return ["signer_pin_invalid"]
  }
  if (evidence.subjectSha256 !== subjectPin || evidence.thumbprintSha256 !== thumbprintPin) {
    return ["signer_identity_mismatch"]
  }
  return []
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => value.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase()
  return Boolean(left) && Boolean(right) && normalize(left) === normalize(right)
}

/** Shape returned by readCodevalancheProcessSupervisorAuthenticodeIdentity. */
export type CodevalancheDesktopAuthenticodeIdentity = {
  status: string
  subjectSha256: string | null
  thumbprintSha256: string | null
}

const HEX_SHA256 = /^[a-f0-9]{64}$/u
const KNOWN_CHANNELS = new Set(["dev", "alpha", "beta", "latest", "stable"])
const POLICY_MODES = new Set(["optional", "mandatory"])

/**
 * Probes the real installer with the repo's existing Authenticode leaf and binds
 * the verdict to the file name, path and content digest it was taken from.
 *
 * Reusing the process-supervisor leaf on purpose: it already handles the
 * PowerShell quoting trap, the unsigned-CI case and the malformed-probe case.
 * No second signature framework.
 */
export async function buildCodevalancheDesktopReleaseSigningEvidence(input: {
  readonly installerFileName: string
  readonly installerPath: string
  readonly readIdentity: (executablePath: string) => CodevalancheDesktopAuthenticodeIdentity
  /** Streams the file and returns what it actually contains. */
  readonly measure: (filePath: string) => Promise<CodevalancheDesktopReleaseArtifactDigest>
  /** Resolves symlinks/junctions so the probe and the hashes see one same path. */
  readonly realpath: (filePath: string) => string
  /**
   * What the release pipeline already measured for this installer. The evidence
   * must agree with it — otherwise a file that changed between the pipeline's
   * measurement and this one would be silently re-bound to its new bytes.
   */
  readonly expectedDigest?: CodevalancheDesktopReleaseArtifactDigest | null
}): Promise<CodevalancheDesktopReleaseSigningEvidence> {
  const refuse = (
    status: string,
    measured: Partial<CodevalancheDesktopReleaseArtifactDigest> | null,
    path: string,
  ): CodevalancheDesktopReleaseSigningEvidence => ({
    fileName: input.installerFileName,
    path,
    sha256: measured?.sha256 ?? "",
    sizeBytes: measured?.sizeBytes ?? 0,
    status,
    subjectSha256: null,
    thumbprintSha256: null,
  })

  let canonicalPath: string
  try {
    canonicalPath = input.realpath(input.installerPath)
  } catch (error) {
    return refuse(`probe_failed:${errorText(error)}`, null, input.installerPath)
  }

  // Hash -> probe -> hash again, on the SAME canonical path. Authenticode says
  // nothing about a digest somebody handed us, so the digest has to be proven to
  // be stable ACROSS the probe. Otherwise the bytes can be swapped between the
  // measurement and the signature check and the feed would publish a digest the
  // signature never covered.
  let before: CodevalancheDesktopReleaseArtifactDigest
  try {
    before = await input.measure(canonicalPath)
  } catch (error) {
    return refuse(`probe_failed:${errorText(error)}`, null, canonicalPath)
  }

  // The chain must be unbroken: what the pipeline measured, what we measured
  // before the probe, and what we measured after it all have to be the same file.
  // Accepting `before` on its own would silently re-bind the release to whatever
  // the installer became after the pipeline looked at it.
  const expected = input.expectedDigest
  if (expected && (expected.sha256 !== before.sha256 || expected.sizeBytes !== before.sizeBytes)) {
    return refuse("probe_target_changed", before, canonicalPath)
  }

  let identity: CodevalancheDesktopAuthenticodeIdentity
  try {
    identity = input.readIdentity(canonicalPath)
  } catch (error) {
    // A probe that fails is not a signature. Recording WHY as the status keeps the
    // release job legible instead of dying on a raw leaf error, and can only ever
    // produce a non-"valid" status — never a pass.
    return refuse(`probe_failed:${errorText(error)}`, before, canonicalPath)
  }

  let after: CodevalancheDesktopReleaseArtifactDigest
  try {
    after = await input.measure(canonicalPath)
  } catch (error) {
    return refuse(`probe_failed:${errorText(error)}`, before, canonicalPath)
  }

  if (before.sha256 !== after.sha256 || before.sizeBytes !== after.sizeBytes) {
    // Same size with different bytes is exactly the interesting attack, which is
    // why the digest is compared and not only the size.
    return refuse("probe_target_changed", after, canonicalPath)
  }

  return {
    fileName: input.installerFileName,
    path: canonicalPath,
    // Digest AND size both come from the verified post-probe measurement, so they
    // can never be combined from two different observations of the file.
    sha256: after.sha256,
    sizeBytes: after.sizeBytes,
    status: String(identity?.status ?? ""),
    subjectSha256: identity?.subjectSha256 ?? null,
    thumbprintSha256: identity?.thumbprintSha256 ?? null,
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "unknown"
}

/**
 * A publishable release needs a VALID Authenticode verdict for the exact
 * installer being published. An operator asserting "this is signed" is not
 * evidence — unsigned auto-update is a fleet-wide code-execution channel.
 */
function validateSigningEvidence(
  evidence: CodevalancheDesktopReleaseSigningEvidence | null | undefined,
  installer: { fileName?: string; path?: string } | undefined,
  installerDigest: CodevalancheDesktopReleaseArtifactDigest | undefined,
  signerPins: CodevalancheDesktopReleaseSignerPins | null | undefined,
): string[] {
  if (!evidence) return ["missing_signing_evidence"]
  const errors: string[] = []
  if (evidence.status !== "valid") errors.push("signing_evidence_not_valid")
  if (!evidence.subjectSha256 || !evidence.thumbprintSha256) errors.push("signing_evidence_signer_missing")
  if (!installer?.fileName || evidence.fileName !== installer.fileName) {
    errors.push("signing_evidence_file_name_mismatch")
  }
  // The evidence path is the resolved real path; the manifest path is what the
  // build wrote. They must denote the same artifact.
  if (!installer?.path || !samePath(evidence.path, installer.path)) {
    errors.push("signing_evidence_path_mismatch")
  }
  errors.push(...validateSignerPins(evidence, signerPins))
  // The binding that matters: the signature was checked on the same bytes the
  // feed is about to advertise.
  if (!installerDigest || !HEX_SHA256.test(evidence.sha256) || evidence.sha256 !== installerDigest.sha256) {
    errors.push("signing_evidence_digest_mismatch")
  }
  // Size is bound too, so a new digest can never be published alongside a stale
  // size taken from an earlier observation of the file.
  if (!installerDigest || evidence.sizeBytes !== installerDigest.sizeBytes) {
    errors.push("signing_evidence_size_mismatch")
  }
  return errors
}

export type CodevalancheDesktopReleaseUploadManifest = {
  channel: string
  baseUrl: string
  feedFileName: string
  feedUrl: string
  feedLocalPath?: string
  assets: CodevalancheDesktopReleaseFeedAsset[]
}

export type CodevalancheDesktopReleaseFeedPackage = {
  channel: string
  baseUrl: string
  feedFileName: string
  feedUrl: string
  feed: CodevalancheDesktopHostedReleaseFeed
  uploadManifest: CodevalancheDesktopReleaseUploadManifest
  assets: CodevalancheDesktopReleaseFeedAsset[]
  readyForHostedUpload: boolean
  errors: string[]
}

export function buildCodevalancheDesktopReleaseFeedPackage(input: {
  manifest: CodevalancheDesktopReleaseManifest
  baseUrl?: string | null
  feedFileName?: string
  autoUpdateReady?: boolean
  /** Measured on disk, keyed by file name. Absent entries fail the package closed. */
  digests?: Record<string, CodevalancheDesktopReleaseArtifactDigest>
  /** Authenticode verdict for the exact installer. Required to publish. */
  signingEvidence?: CodevalancheDesktopReleaseSigningEvidence | null
  /** Expected signer for this channel. Required to publish. */
  signerPins?: CodevalancheDesktopReleaseSignerPins | null
  /** Raw policy marker. Not coerced — an unrecognized mode is refused, not defaulted. */
  policy?: { mode?: unknown; targetVersion?: unknown; minimumSupportedVersion?: unknown } | null
}): CodevalancheDesktopReleaseFeedPackage {
  const errors: string[] = []
  const baseUrl = normalizeCodevalancheDesktopReleaseFeedBaseUrl(input.baseUrl || "")
  const feedFileName = sanitizeReleaseFeedFileName(input.feedFileName || `${input.manifest.channel || "dev"}.json`)
  const version = String(input.manifest.version || "").trim()

  if (!baseUrl) {
    errors.push("missing_https_base_url")
  }
  if (!version) {
    errors.push("missing_release_version")
  }

  const assets = collectReleaseFeedAssets({
    manifest: input.manifest,
    baseUrl: baseUrl || "https://updates.example.invalid/codevalanche-desktop",
    version,
    digests: input.digests || {},
    errors,
  })

  if (!input.manifest.installer.sha512) {
    errors.push("missing_installer_sha512")
  }
  // Publishing is gated on a real Authenticode verdict for the exact installer,
  // not on an operator asserting that a signed build happened.
  const signingErrors = validateSigningEvidence(
    input.signingEvidence,
    input.manifest.installer,
    (input.digests || {})[input.manifest.installer?.fileName || ""],
    input.signerPins,
  )
  errors.push(...signingErrors)
  // The identity stamped into the feed comes from the EVIDENCE, never from the
  // operator's declared pins: validateSigningEvidence has already refused unless
  // the probe and the pins agree, so what reaches the feed is the identity
  // MEASURED on the installer being published. Absent or refused evidence
  // stamps nothing, which is the unsigned dev channel's unchanged shape.
  const signerResolution = resolveCodevalancheDesktopFeedSignerIdentity(input.signingEvidence ?? {})
  const signerIdentity = signingErrors.length === 0 && signerResolution.kind === "identity" ? signerResolution.identity : null

  const channel = String(input.manifest.channel || "")
  if (!KNOWN_CHANNELS.has(channel)) {
    errors.push("unknown_release_channel")
  }
  // The channel has to mean the same thing in all three places it appears, or a
  // "beta" feed can end up published as latest.json describing a dev manifest.
  if (channel && feedFileName !== `${channel}.json`) {
    errors.push("feed_file_name_channel_mismatch")
  }
  // The installer must be identifiable as this version's artifact. Without this a
  // feed could advertise 1.2.0 while pointing at the 1.1.0 installer.
  const installerFileName = input.manifest.installer?.fileName || ""
  if (version && installerFileName && !installerFileName.includes(version)) {
    errors.push("installer_file_name_version_mismatch")
  }
  errors.push(...validateReleasePolicyCoherence(input.policy ?? null, version))

  const installerAsset = assets.find((asset) => asset.kind === "installer")
  // The feed pointer is deliberately NOT version-scoped: clients poll it by
  // channel, so it has to stay at one stable address and be replaceable.
  const feedUrl = baseUrl ? `${baseUrl}/${encodeURIComponent(feedFileName)}` : "not-configured"
  // A feed only advertises itself as deliverable if everything above held. Any
  // error — unpinned signer, failed probe, incoherent metadata — forces it off,
  // so a half-valid release can never be marked ready for delivery.
  const autoUpdateReady = input.autoUpdateReady === true && errors.length === 0

  const uploadManifest = buildCodevalancheDesktopReleaseUploadManifest({
    channel: input.manifest.channel,
    baseUrl: baseUrl || "not-configured",
    feedFileName,
    feedUrl,
    assets,
  })

  return {
    channel: input.manifest.channel,
    baseUrl: baseUrl || "not-configured",
    feedFileName,
    feedUrl,
    feed: stampCodevalancheDesktopUpdateFeedSignerIdentity({
      appName: input.manifest.appName,
      version: input.manifest.version,
      commit: input.manifest.commit,
      channel: input.manifest.channel,
      generatedAt: input.manifest.generatedAt,
      updateSource: "hosted-release-feed",
      releasesUrl: feedUrl,
      autoUpdateReady,
      installer: installerAsset
        ? {
            fileName: installerAsset.fileName,
            url: installerAsset.url,
            sizeBytes: installerAsset.sizeBytes,
            sha256: installerAsset.sha256,
            sha512: installerAsset.sha512,
          }
        : undefined,
      files: assets.map((asset) => ({
        fileName: asset.fileName,
        url: asset.url,
        sizeBytes: asset.sizeBytes,
        sha256: asset.sha256,
        sha512: asset.sha512,
      })),
    }, signerIdentity),
    uploadManifest,
    assets,
    readyForHostedUpload: errors.length === 0,
    errors: Array.from(new Set(errors)),
  }
}

export function validateCodevalancheDesktopReleaseFeedPackage(
  releasePackage: CodevalancheDesktopReleaseFeedPackage,
): { ok: boolean; errors: string[] } {
  const errors = [...releasePackage.errors]
  if (!/^https:\/\//i.test(releasePackage.baseUrl)) errors.push("base_url_must_be_https")
  if (!/^https:\/\//i.test(releasePackage.feedUrl)) errors.push("feed_url_must_be_https")
  if (isLocalReleaseFeedUrl(releasePackage.baseUrl)) errors.push("base_url_must_not_be_localhost")
  if (isLocalReleaseFeedUrl(releasePackage.feedUrl)) errors.push("feed_url_must_not_be_localhost")
  if (!releasePackage.feed.version) errors.push("missing_feed_version")
  if (!releasePackage.feed.installer?.url) errors.push("missing_installer_url")
  if (!releasePackage.assets.some((asset) => asset.kind === "installer")) errors.push("missing_installer_asset")
  if (!releasePackage.assets.some((asset) => asset.kind === "latest_yml")) errors.push("missing_latest_yml_asset")
  if (!releasePackage.assets.some((asset) => asset.kind === "blockmap")) errors.push("missing_blockmap_asset")
  if (!releasePackage.feed.installer?.sha256) errors.push("missing_installer_sha256")
  errors.push(...validateReleaseAssetProjections(releasePackage))
  errors.push(...validateCodevalancheDesktopReleaseUploadManifest(releasePackage.uploadManifest).errors)
  if (releasePackage.uploadManifest.feedUrl !== releasePackage.feedUrl) errors.push("upload_manifest_feed_url_mismatch")
  // One channel, three places: the manifest, the upload manifest, and the feed
  // file name. Any disagreement can publish a release onto the wrong channel.
  if (releasePackage.uploadManifest.channel !== releasePackage.channel) {
    errors.push("upload_manifest_channel_mismatch")
  }
  if (releasePackage.feed.channel !== releasePackage.channel) errors.push("feed_channel_mismatch")
  if (releasePackage.feedFileName !== `${releasePackage.channel}.json`) {
    errors.push("feed_file_name_channel_mismatch")
  }
  return { ok: errors.length === 0, errors: Array.from(new Set(errors)) }
}

/**
 * Checks every projection of the asset list against the package's own assets,
 * one-to-one and by exact value.
 *
 * The updater downloads from feed.installer.url, so that URL is the thing an
 * attacker wants to move. It is therefore never inspected for "looks right"
 * properties — it must equal the URL derived from the validated base, version,
 * digest and file name, and every other projection must agree with it exactly:
 * same order, same count, no duplicates, no extras, no omissions.
 */
function validateReleaseAssetProjections(releasePackage: CodevalancheDesktopReleaseFeedPackage): string[] {
  const errors: string[] = []
  const version = String(releasePackage.feed.version || "")
  const baseUrl = releasePackage.baseUrl

  if (!isCanonicalHostedUrl(releasePackage.feedUrl)) errors.push("feed_url_not_canonical")
  if (!isCanonicalHostedUrl(baseUrl)) errors.push("base_url_not_canonical")
  if (releasePackage.feed.releasesUrl !== releasePackage.feedUrl) errors.push("feed_releases_url_mismatch")
  if (releasePackage.uploadManifest.feedUrl !== releasePackage.feedUrl) errors.push("upload_manifest_feed_url_mismatch")
  if (releasePackage.uploadManifest.baseUrl !== baseUrl) errors.push("upload_manifest_base_url_mismatch")

  const seen = new Set<string>()
  for (const asset of releasePackage.assets) {
    if (seen.has(asset.fileName)) errors.push("duplicate_asset_file_name")
    seen.add(asset.fileName)
    if (!asset.sha256 || !HEX_SHA256.test(asset.sha256)) errors.push(`${asset.kind}_sha256_required`)
    if (typeof asset.sizeBytes !== "number" || asset.sizeBytes <= 0) errors.push(`${asset.kind}_size_required`)
    const canonical = buildCodevalancheDesktopReleaseAssetUrl({
      baseUrl,
      version,
      sha256: asset.sha256,
      fileName: asset.fileName,
    })
    // Exact equality, not containment: a URL on another host that merely carries
    // the right /version/sha256/ segment must not pass.
    if (!version || !asset.sha256 || asset.url !== canonical || !isCanonicalHostedUrl(asset.url)) {
      errors.push(`${asset.kind}_url_not_content_addressed`)
    }
  }

  const installerAsset = releasePackage.assets.find((asset) => asset.kind === "installer")
  const feedInstaller = releasePackage.feed.installer
  if (!installerAsset || !feedInstaller) {
    errors.push("feed_installer_projection_missing")
  } else if (
    feedInstaller.fileName !== installerAsset.fileName ||
    feedInstaller.url !== installerAsset.url ||
    feedInstaller.sizeBytes !== installerAsset.sizeBytes ||
    feedInstaller.sha256 !== installerAsset.sha256 ||
    feedInstaller.sha512 !== installerAsset.sha512
  ) {
    errors.push("feed_installer_projection_mismatch")
  }

  const feedFiles = releasePackage.feed.files ?? []
  if (feedFiles.length !== releasePackage.assets.length) {
    errors.push("feed_files_projection_count_mismatch")
  } else {
    for (const [index, asset] of releasePackage.assets.entries()) {
      const file = feedFiles[index]
      if (
        file?.fileName !== asset.fileName ||
        file?.url !== asset.url ||
        file?.sizeBytes !== asset.sizeBytes ||
        file?.sha256 !== asset.sha256 ||
        file?.sha512 !== asset.sha512
      ) {
        errors.push("feed_files_projection_mismatch")
        break
      }
    }
  }

  const uploadAssets = releasePackage.uploadManifest.assets
  if (uploadAssets.length !== releasePackage.assets.length) {
    errors.push("upload_manifest_projection_count_mismatch")
  } else {
    for (const [index, asset] of releasePackage.assets.entries()) {
      const uploaded = uploadAssets[index]
      if (
        uploaded?.kind !== asset.kind ||
        uploaded?.fileName !== asset.fileName ||
        uploaded?.localPath !== asset.localPath ||
        uploaded?.url !== asset.url ||
        uploaded?.sizeBytes !== asset.sizeBytes ||
        uploaded?.sha256 !== asset.sha256 ||
        uploaded?.sha512 !== asset.sha512
      ) {
        errors.push("upload_manifest_projection_mismatch")
        break
      }
    }
  }

  return errors
}

export function buildCodevalancheDesktopReleaseUploadManifest(input: {
  channel: string
  baseUrl: string
  feedFileName: string
  feedUrl: string
  assets: CodevalancheDesktopReleaseFeedAsset[]
  feedLocalPath?: string
}): CodevalancheDesktopReleaseUploadManifest {
  return {
    channel: input.channel,
    baseUrl: input.baseUrl,
    feedFileName: input.feedFileName,
    feedUrl: input.feedUrl,
    feedLocalPath: input.feedLocalPath,
    assets: [...input.assets],
  }
}

export function validateCodevalancheDesktopReleaseUploadManifest(
  uploadManifest: CodevalancheDesktopReleaseUploadManifest,
): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  if (!uploadManifest.channel) errors.push("upload_manifest_missing_channel")
  if (!uploadManifest.feedFileName) errors.push("upload_manifest_missing_feed_file")
  if (!/^https:\/\//i.test(uploadManifest.baseUrl)) errors.push("upload_manifest_base_url_must_be_https")
  if (!/^https:\/\//i.test(uploadManifest.feedUrl)) errors.push("upload_manifest_feed_url_must_be_https")
  if (isLocalReleaseFeedUrl(uploadManifest.baseUrl)) errors.push("upload_manifest_base_url_must_not_be_localhost")
  if (isLocalReleaseFeedUrl(uploadManifest.feedUrl)) errors.push("upload_manifest_feed_url_must_not_be_localhost")

  const assetKinds = new Set(uploadManifest.assets.map((asset) => asset.kind))
  for (const requiredKind of ["installer", "blockmap", "latest_yml"] satisfies CodevalancheDesktopReleaseFeedAssetKind[]) {
    if (!assetKinds.has(requiredKind)) errors.push(`upload_manifest_missing_${requiredKind}_asset`)
  }

  for (const asset of uploadManifest.assets) {
    if (!asset.fileName) errors.push(`upload_manifest_${asset.kind}_missing_file_name`)
    if (!asset.localPath) errors.push(`upload_manifest_${asset.kind}_missing_local_path`)
    if (!/^https:\/\//i.test(asset.url)) errors.push(`upload_manifest_${asset.kind}_url_must_be_https`)
    if (isLocalReleaseFeedUrl(asset.url)) errors.push(`upload_manifest_${asset.kind}_url_must_not_be_localhost`)
    if (typeof asset.sizeBytes !== "number" || asset.sizeBytes <= 0) {
      errors.push(`upload_manifest_${asset.kind}_invalid_size`)
    }
    if (!asset.sha256 || !HEX_SHA256.test(asset.sha256)) {
      errors.push(`upload_manifest_${asset.kind}_missing_sha256`)
    }
  }

  return { ok: errors.length === 0, errors: Array.from(new Set(errors)) }
}

export function summarizeCodevalancheDesktopReleaseFeedPackage(
  releasePackage: CodevalancheDesktopReleaseFeedPackage,
): string[] {
  return [
    `Channel: ${releasePackage.channel}`,
    `Feed: ${releasePackage.feedUrl}`,
    `Assets: ${releasePackage.assets.length}`,
    `Hosted upload: ${releasePackage.readyForHostedUpload ? "ready" : "not ready"}`,
    ...releasePackage.errors.map((error) => `Error: ${error}`),
  ]
}

export function normalizeCodevalancheDesktopReleaseFeedBaseUrl(value: string): string | null {
  const trimmed = String(value || "").trim()
  if (!trimmed) return null
  if (!/^https:\/\//i.test(trimmed)) return null
  if (isLocalReleaseFeedUrl(trimmed)) return null
  const normalized = trimmed.replace(/\/+$/, "")
  // Credentials, a query or a fragment in the base would be inherited by every
  // artifact URL derived from it, and a digest hidden in a query string must not
  // be mistakable for a path segment.
  if (!isCanonicalHostedUrl(normalized)) return null
  return normalized
}

function collectReleaseFeedAssets(input: {
  manifest: CodevalancheDesktopReleaseManifest
  baseUrl: string
  version: string
  digests: Record<string, CodevalancheDesktopReleaseArtifactDigest>
  errors: string[]
}): CodevalancheDesktopReleaseFeedAsset[] {
  const assets: CodevalancheDesktopReleaseFeedAsset[] = []
  const declared: Array<{
    kind: CodevalancheDesktopReleaseFeedAssetKind
    fileName?: string
    path?: string
    sizeBytes?: number
    sha512?: string
  }> = [
    { kind: "installer", ...input.manifest.installer },
    { kind: "blockmap", ...(input.manifest.blockMap || {}) },
    { kind: "latest_yml", ...(input.manifest.latestYml || {}) },
  ]

  for (const entry of declared) {
    if (!entry.fileName || !entry.path || !(entry.sizeBytes && entry.sizeBytes > 0)) {
      input.errors.push(`missing_${entry.kind}_asset`)
      continue
    }
    const measured = input.digests[entry.fileName]
    // The updater verifies SHA-512, so the SHA-512 that ships must be the one
    // measured over the final signed file — not the one the manifest recorded
    // before signing, which would be stale for the artifact clients download.
    if (measured?.sha512 && entry.sha512 && measured.sha512 !== entry.sha512) {
      input.errors.push(`${entry.kind}_sha512_mismatch`)
    }
    if (!measured) {
      // No measurement means nobody looked at the produced file. Refuse rather
      // than publish a feed describing bytes that were never read.
      input.errors.push(`missing_${entry.kind}_sha256`)
    } else {
      if (!HEX_SHA256.test(measured.sha256)) input.errors.push(`invalid_${entry.kind}_sha256`)
      if (measured.sizeBytes !== entry.sizeBytes) input.errors.push(`${entry.kind}_size_mismatch`)
      if (!(measured.sizeBytes > 0)) input.errors.push(`${entry.kind}_empty_artifact`)
    }
    assets.push({
      kind: entry.kind,
      fileName: entry.fileName,
      localPath: entry.path,
      // Prefer what was measured; the manifest's number is a claim, the file is
      // the fact. A disagreement has already been recorded as an error above.
      sizeBytes: measured?.sizeBytes ?? entry.sizeBytes,
      sha256: measured?.sha256,
      // Measured over the produced file when available; the manifest value is
      // only a fallback for artifacts nothing re-derives.
      sha512: measured?.sha512 ?? entry.sha512,
      url: joinReleaseFeedUrl(input.baseUrl, input.version, measured?.sha256, entry.fileName),
    })
  }

  return assets
}

/**
 * Content-addressed artifact URL: <base>/<version>/<sha256>/<file>.
 *
 * The version segment is for humans and auditing; the digest segment is what
 * actually pins the bytes, because the same version can be rebuilt and re-uploaded
 * over its own path. When no digest is available the URL carries an explicit
 * `missing-sha256` marker so it can never accidentally read as valid — the package
 * has already recorded a missing-checksum error by that point.
 */
function joinReleaseFeedUrl(
  baseUrl: string,
  version: string,
  sha256: string | undefined,
  fileName: string,
): string {
  return buildCodevalancheDesktopReleaseAssetUrl({ baseUrl, version, sha256, fileName })
}

/**
 * THE canonical asset URL. Every projection is compared against this by exact
 * string equality — never by substring.
 *
 * Substring checking was a real hole: an installer URL on an unrelated host still
 * "contained" the right /version/sha256/ segment and passed, and the updater
 * downloads from whatever the feed says. Only equality with a URL derived from
 * the validated base can rule that out.
 */
export function buildCodevalancheDesktopReleaseAssetUrl(input: {
  readonly baseUrl: string
  readonly version: string
  readonly sha256: string | undefined
  readonly fileName: string
}): string {
  const versionSegment = encodeURIComponent(input.version)
  const digestSegment = input.sha256 && HEX_SHA256.test(input.sha256) ? input.sha256 : "missing-sha256"
  return `${input.baseUrl}/${versionSegment}/${digestSegment}/${encodeURIComponent(input.fileName)}`
}

/** A URL that carries credentials, a query or a fragment is never canonical. */
function isCanonicalHostedUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    url.search === "" &&
    url.hash === "" &&
    !isLocalReleaseFeedUrl(value)
  )
}

function validateReleasePolicyCoherence(
  policy: { mode?: unknown; targetVersion?: unknown; minimumSupportedVersion?: unknown } | null,
  version: string,
): string[] {
  if (!policy) return []
  const errors: string[] = []
  // Exactly two modes exist. Anything else is refused rather than coerced to the
  // safer-looking one — a typo must not silently downgrade a mandatory update.
  if (typeof policy.mode !== "string" || !POLICY_MODES.has(policy.mode)) errors.push("invalid_policy_mode")
  if (
    typeof policy.targetVersion !== "string" || !policy.targetVersion ||
    typeof policy.minimumSupportedVersion !== "string" || !policy.minimumSupportedVersion
  ) {
    errors.push("incomplete_policy_marker")
    return errors
  }
  if (version && policy.targetVersion !== version) errors.push("policy_target_version_mismatch")
  // compare(current, latest) > 0 means latest is newer; a minimum above the
  // target would demand a version this release cannot deliver.
  if (compareCodevalancheDesktopVersions(policy.targetVersion, policy.minimumSupportedVersion) > 0) {
    errors.push("policy_minimum_exceeds_target")
  }
  return errors
}

function sanitizeReleaseFeedFileName(value: string): string {
  const safe = String(value || "dev.json").trim().replace(/[^a-zA-Z0-9._-]/g, "-")
  return safe.endsWith(".json") ? safe : `${safe}.json`
}

function isLocalReleaseFeedUrl(value: string): boolean {
  return /^https:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?:[:/]|$)/i.test(value)
}
