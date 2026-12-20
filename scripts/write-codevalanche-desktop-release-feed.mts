// Generates the hosted release feed + upload manifest from a produced release.
//
// The feed is only as trustworthy as what it measured. This script reads every
// artifact the manifest points at, computes its SHA-256 and byte size from the
// file itself, and refuses to emit anything if what it measured disagrees with
// what the manifest claimed. A feed whose numbers were copied out of a manifest
// proves nothing about the bytes a client will actually download.
//
// Signing is verified, not asserted: the exact installer is probed with the
// repo Authenticode leaf and the verdict is bound to its content digest.
//
// Fail-closed: a missing artifact, a size disagreement, an unsigned or invalid
// signature, a non-HTTPS or non-content-addressed URL, a channel disagreement or
// an incoherent policy marker all abort before anything is written.

import { createHash } from "node:crypto"
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { fileURLToPath } from "node:url"

import {
  buildCodevalancheDesktopReleaseFeedPackage,
  buildCodevalancheDesktopReleaseSigningEvidence,
  buildCodevalancheDesktopReleaseUploadManifest,
  summarizeCodevalancheDesktopReleaseFeedPackage,
  validateCodevalancheDesktopReleaseFeedPackage,
  type CodevalancheDesktopReleaseArtifactDigest,
} from "../lib/desktop/updates/codevalancheDesktopReleaseFeedPackage.ts"
import { readCodevalancheProcessSupervisorAuthenticodeIdentity } from "./prepare-codevalanche-process-supervisor-package.mjs"
import {
  parseCodevalancheDesktopReleaseManifest,
  type CodevalancheDesktopReleaseManifest,
} from "../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const distDir = process.env.CODEVALANCHE_DESKTOP_DIST_DIR || path.join(repoRoot, "dist-tauri")
const manifestPath =
  process.env.CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH
  || path.join(distDir, "creator-desktop-update-manifest.json")
const outputDir = process.env.CODEVALANCHE_DESKTOP_RELEASE_FEED_OUTPUT_DIR || path.join(distDir, "release-feed")
const baseUrl = process.env.CODEVALANCHE_DESKTOP_RELEASE_BASE_URL
const feedFileName = process.env.CODEVALANCHE_DESKTOP_RELEASE_FEED_FILE_NAME
const autoUpdateReady = process.env.CODEVALANCHE_DESKTOP_AUTO_UPDATE_ENABLED === "1"

if (!existsSync(manifestPath)) {
  throw new Error(`[release-feed] manifest missing: ${manifestPath}`)
}

const parsedManifest = parseCodevalancheDesktopReleaseManifest(JSON.parse(readFileSync(manifestPath, "utf8")))
if (!parsedManifest.ok) {
  throw new Error(`[release-feed] invalid manifest: ${parsedManifest.error}`)
}

const manifest = parsedManifest.manifest
const digests = await measureCodevalancheDesktopReleaseArtifacts(manifest)
const policy = readCodevalancheDesktopReleasePolicyMarker()

// Real Authenticode verdict for the exact installer, bound to the digest we just
// measured. There is deliberately no environment flag that can stand in for this:
// an operator asserting "it is signed" is not evidence that it is.
const installerFileName = manifest.installer?.fileName || ""
const signingEvidence =
  installerFileName && manifest.installer?.path
    ? await buildCodevalancheDesktopReleaseSigningEvidence({
        installerFileName,
        installerPath: manifest.installer.path,
        readIdentity: readCodevalancheProcessSupervisorAuthenticodeIdentity,
        measure: (filePath) => hashCodevalancheDesktopReleaseArtifact(filePath, statSync(filePath).size),
        realpath: (filePath) => realpathSync.native(filePath),
        // Bind the probe to what the measurement pass already recorded. Without
        // this an installer that changed in between would simply be re-bound to
        // its new bytes and published as if nothing had happened.
        expectedDigest: digests[installerFileName] ?? null,
      })
    : null

// Only the canonical resolved path is adopted. The digests map is NOT rewritten
// from the evidence: doing that once combined a fresh SHA-256 with the size from
// the earlier pass, which is exactly the mismatch this whole chain exists to
// prevent. The evidence must agree with what was measured, not overwrite it —
// validateSigningEvidence compares both digest and size.
if (signingEvidence && manifest.installer) {
  manifest.installer.path = signingEvidence.path
}

const signerPins = {
  subjectSha256: process.env.CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256 || null,
  thumbprintSha256: process.env.CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256 || null,
}

const releasePackage = buildCodevalancheDesktopReleaseFeedPackage({
  manifest,
  baseUrl,
  feedFileName,
  autoUpdateReady,
  digests,
  signingEvidence,
  signerPins,
  policy,
})
const validation = validateCodevalancheDesktopReleaseFeedPackage(releasePackage)

for (const line of summarizeCodevalancheDesktopReleaseFeedPackage(releasePackage)) {
  console.log(`[release-feed] ${line}`)
}
for (const [fileName, digest] of Object.entries(digests)) {
  console.log(`[release-feed] measured ${fileName} sha256=${digest.sha256} bytes=${digest.sizeBytes}`)
}

if (!validation.ok) {
  throw new Error(`[release-feed] not ready: ${validation.errors.join(",")}`)
}

mkdirSync(outputDir, { recursive: true })
const feedPath = path.join(outputDir, releasePackage.feedFileName)
const uploadManifestPath = path.join(outputDir, "release-upload-manifest.json")
const uploadManifest = buildCodevalancheDesktopReleaseUploadManifest({
  ...releasePackage.uploadManifest,
  feedLocalPath: feedPath,
})

writeFileSync(feedPath, `${JSON.stringify(releasePackage.feed, null, 2)}\n`, "utf8")
writeFileSync(uploadManifestPath, `${JSON.stringify(uploadManifest, null, 2)}\n`, "utf8")

console.log(`[release-feed] Wrote ${feedPath}`)
console.log(`[release-feed] Wrote ${uploadManifestPath}`)

/**
 * Reads every artifact the manifest declares and returns what the FILES say.
 * A declared artifact that is not on disk is simply absent from the result, which
 * the package builder turns into a missing-checksum error rather than a silent pass.
 */
async function measureCodevalancheDesktopReleaseArtifacts(
  input: CodevalancheDesktopReleaseManifest,
): Promise<Record<string, CodevalancheDesktopReleaseArtifactDigest>> {
  const measured: Record<string, CodevalancheDesktopReleaseArtifactDigest> = {}
  for (const entry of [input.installer, input.blockMap, input.latestYml]) {
    if (!entry?.fileName || !entry.path || !existsSync(entry.path)) continue
    const stats = statSync(entry.path)
    if (!stats.isFile()) continue
    measured[entry.fileName] = await hashCodevalancheDesktopReleaseArtifact(entry.path, stats.size)
  }
  return measured
}

/**
 * Hashes incrementally. The installer is hundreds of megabytes, so it is never
 * held in memory as a single buffer. The byte count is taken from the stream
 * itself and cross-checked against stat(), so a file that changes size while it
 * is being read is caught rather than silently hashed as something else.
 */
async function hashCodevalancheDesktopReleaseArtifact(
  filePath: string,
  expectedSizeBytes: number,
): Promise<CodevalancheDesktopReleaseArtifactDigest> {
  // Both digests come off the SAME stream, so they always describe one identical
  // read of the file. SHA-256 addresses the content; SHA-512 is what the updater
  // will verify, and re-deriving it here is the only way to know the published
  // value belongs to the final signed artifact rather than to a pre-signing one.
  const sha256 = createHash("sha256")
  const sha512 = createHash("sha512")
  let streamedBytes = 0
  await pipeline(createReadStream(filePath), async function* (source) {
    for await (const chunk of source) {
      const bytes = chunk as Buffer
      streamedBytes += bytes.byteLength
      sha256.update(bytes)
      sha512.update(bytes)
      yield bytes
    }
  }, async (source) => {
    // Drain: the digests are the product, the piped bytes are not needed further.
    for await (const _chunk of source) void _chunk
  })
  if (streamedBytes !== expectedSizeBytes) {
    throw new Error(
      `[release-feed] ${path.basename(filePath)} changed size while being hashed: `
      + `stat=${expectedSizeBytes} streamed=${streamedBytes}`,
    )
  }
  return {
    sha256: sha256.digest("hex"),
    sizeBytes: streamedBytes,
    sha512: sha512.digest("base64"),
  }
}

/**
 * The update policy marker, when the release publishes one. Absent is allowed
 * (a plain optional update); malformed is not — it aborts rather than shipping a
 * feed whose policy disagrees with its own version.
 */
function readCodevalancheDesktopReleasePolicyMarker():
  | { mode?: unknown; targetVersion?: unknown; minimumSupportedVersion?: unknown }
  | null {
  const raw = process.env.CODEVALANCHE_DESKTOP_RELEASE_POLICY
  if (!raw) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`[release-feed] invalid CODEVALANCHE_DESKTOP_RELEASE_POLICY: ${(error as Error).message}`)
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("[release-feed] CODEVALANCHE_DESKTOP_RELEASE_POLICY must be a JSON object")
  }
  // Passed through raw on purpose. Coercing an unrecognized mode to "optional"
  // here would make the package's invalid_policy_mode refusal unreachable and
  // silently downgrade a mandatory update to an optional one.
  return parsed as { mode?: unknown; targetVersion?: unknown; minimumSupportedVersion?: unknown }
}
