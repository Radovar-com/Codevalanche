import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  buildCodevalancheDesktopReleaseFeedPackage,
  buildCodevalancheDesktopReleaseSigningEvidence,
  normalizeCodevalancheDesktopReleaseFeedBaseUrl,
  summarizeCodevalancheDesktopReleaseFeedPackage,
  validateCodevalancheDesktopReleaseFeedPackage,
  validateCodevalancheDesktopReleaseUploadManifest,
  type CodevalancheDesktopHostedReleaseFeed,
  type CodevalancheDesktopReleaseSignerPins,
} from "../lib/desktop/updates/codevalancheDesktopReleaseFeedPackage.ts"
import type { CodevalancheDesktopReleaseManifest } from "../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

// Digests are MEASURED from the produced files in real use; these unit tests
// supply them directly so the pure package logic can be exercised without a
// filesystem. End-to-end measurement is proven in codevalanche-desktop-release-feed-fixture.
const SHA256 = {
  "Codevalanche Desktop Setup 0.1.0.exe": { sha256: "a".repeat(64), sizeBytes: 288000000 },
  "Codevalanche Desktop Setup 0.1.0.exe.blockmap": { sha256: "b".repeat(64), sizeBytes: 270000 },
  "latest.yml": { sha256: "c".repeat(64), sizeBytes: 350 },
}

// A valid Authenticode verdict for the exact installer, bound to its digest.
// The real probe is exercised in codevalanche-desktop-release-feed-fixture.
const PINS = { subjectSha256: "d".repeat(64), thumbprintSha256: "e".repeat(64) }

const EVIDENCE = {
  fileName: "Codevalanche Desktop Setup 0.1.0.exe",
  path: "C:/Codevalanche/dist-electron/Codevalanche Desktop Setup 0.1.0.exe",
  sha256: "a".repeat(64),
  sizeBytes: 288000000,
  status: "valid",
  subjectSha256: "d".repeat(64),
  thumbprintSha256: "e".repeat(64),
}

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
    blockMap: {
      fileName: "Codevalanche Desktop Setup 0.1.0.exe.blockmap",
      path: "C:/Codevalanche/dist-electron/Codevalanche Desktop Setup 0.1.0.exe.blockmap",
      sizeBytes: 270000,
    },
    latestYml: {
      fileName: "latest.yml",
      path: "C:/Codevalanche/dist-electron/latest.yml",
      sizeBytes: 350,
    },
    ...input,
  }
}

test("release feed package maps installer, blockmap, and latest yml to hosted URLs", () => {
  const releasePackage = buildCodevalancheDesktopReleaseFeedPackage({
    manifest: manifest(),
    baseUrl: "https://updates.example.test/codevalanche-desktop/dev/",
    feedFileName: "dev.json",
    autoUpdateReady: true,
    digests: SHA256,
    signingEvidence: EVIDENCE,
    signerPins: PINS,
  })

  assert.equal(releasePackage.readyForHostedUpload, true)
  assert.equal(releasePackage.feedUrl, "https://updates.example.test/codevalanche-desktop/dev/dev.json")
  assert.equal(releasePackage.feed.autoUpdateReady, true)
  assert.equal(releasePackage.assets.length, 3)
  // Content-addressed: the digest in the path is what pins the bytes, so a
  // rebuild of the same version cannot land on this URL.
  assert.equal(
    releasePackage.feed.installer?.url,
    `https://updates.example.test/codevalanche-desktop/dev/0.1.0/${"a".repeat(64)}/Codevalanche%20Desktop%20Setup%200.1.0.exe`,
  )
  assert.equal(releasePackage.feed.installer?.sha256, "a".repeat(64))
  assert.equal(releasePackage.uploadManifest.feedUrl, releasePackage.feedUrl)
  assert.equal(releasePackage.uploadManifest.assets.length, 3)
  assert.ok(releasePackage.uploadManifest.assets.every((asset) => asset.url.startsWith("https://updates.example.test/")))
  assert.ok(releasePackage.assets.some((asset) => asset.kind === "blockmap"))
  assert.ok(releasePackage.assets.some((asset) => asset.kind === "latest_yml"))
  assert.equal(validateCodevalancheDesktopReleaseFeedPackage(releasePackage).ok, true)
  assert.equal(validateCodevalancheDesktopReleaseUploadManifest(releasePackage.uploadManifest).ok, true)
})

test("release feed package refuses local or missing base URLs", () => {
  const localPackage = buildCodevalancheDesktopReleaseFeedPackage({
    manifest: manifest(),
    baseUrl: "file:///C:/Codevalanche/dist-electron",
  })

  const validation = validateCodevalancheDesktopReleaseFeedPackage(localPackage)

  assert.equal(localPackage.readyForHostedUpload, false)
  assert.ok(validation.errors.includes("missing_https_base_url"))
  assert.ok(validation.errors.includes("base_url_must_be_https"))
})

test("release feed package refuses localhost HTTPS feeds", () => {
  for (const baseUrl of [
    "https://localhost:3000/codevalanche-desktop",
    "https://127.0.0.1:3000/codevalanche-desktop",
    "https://[::1]:3000/codevalanche-desktop",
  ]) {
    const releasePackage = buildCodevalancheDesktopReleaseFeedPackage({
      manifest: manifest(),
      baseUrl,
    })
    const validation = validateCodevalancheDesktopReleaseFeedPackage(releasePackage)

    assert.equal(releasePackage.readyForHostedUpload, false)
    assert.ok(validation.errors.includes("missing_https_base_url"), `${baseUrl} must not normalize as hosted`)
    assert.ok(validation.errors.includes("base_url_must_be_https"), `${baseUrl} must fail hosted validation`)
  }
})

test("release feed package reports missing required assets", () => {
  const releasePackage = buildCodevalancheDesktopReleaseFeedPackage({
    manifest: manifest({
      blockMap: undefined,
      latestYml: undefined,
    }),
    baseUrl: "https://updates.example.test/codevalanche-desktop/dev",
  })

  const validation = validateCodevalancheDesktopReleaseFeedPackage(releasePackage)

  assert.equal(validation.ok, false)
  assert.ok(validation.errors.includes("missing_blockmap_asset"))
  assert.ok(validation.errors.includes("missing_latest_yml_asset"))
  assert.ok(validation.errors.includes("upload_manifest_missing_blockmap_asset"))
  assert.ok(validation.errors.includes("upload_manifest_missing_latest_yml_asset"))
})

test("release upload manifest validates hosted URLs and required upload assets", () => {
  const releasePackage = buildCodevalancheDesktopReleaseFeedPackage({
    manifest: manifest(),
    baseUrl: "https://updates.example.test/codevalanche-desktop/dev",
    digests: SHA256,
    signingEvidence: EVIDENCE,
    signerPins: PINS,
  })
  const valid = validateCodevalancheDesktopReleaseUploadManifest(releasePackage.uploadManifest)
  const invalid = validateCodevalancheDesktopReleaseUploadManifest({
    ...releasePackage.uploadManifest,
    baseUrl: "http://updates.example.test/codevalanche-desktop/dev",
    feedUrl: "file:///C:/Codevalanche/dev.json",
    assets: releasePackage.uploadManifest.assets.filter((asset) => asset.kind !== "installer"),
  })

  assert.equal(valid.ok, true)
  assert.equal(invalid.ok, false)
  assert.ok(invalid.errors.includes("upload_manifest_base_url_must_be_https"))
  assert.ok(invalid.errors.includes("upload_manifest_feed_url_must_be_https"))
  assert.ok(invalid.errors.includes("upload_manifest_missing_installer_asset"))
})

test("release feed package does not mark feed auto-ready unless explicitly requested", () => {
  const releasePackage = buildCodevalancheDesktopReleaseFeedPackage({
    manifest: manifest({ autoUpdateReady: true }),
    baseUrl: "https://updates.example.test/codevalanche-desktop/dev",
  })

  assert.equal(releasePackage.feed.autoUpdateReady, false)
})

test("release feed package summary is compact and secret safe", () => {
  const releasePackage = buildCodevalancheDesktopReleaseFeedPackage({
    manifest: manifest(),
    baseUrl: "https://updates.example.test/codevalanche-desktop/dev",
  })
  const summary = summarizeCodevalancheDesktopReleaseFeedPackage(releasePackage)
  const json = JSON.stringify({ releasePackage, summary })

  assert.ok(summary.some((line) => /Assets: 3/.test(line)))
  assert.doesNotMatch(json, /sk-[A-Za-z0-9_-]+|ghp_[A-Za-z0-9_]+|API_KEY=|TOKEN=|SECRET=/i)
})

test("release feed base URL normalization requires HTTPS", () => {
  assert.equal(normalizeCodevalancheDesktopReleaseFeedBaseUrl("https://updates.example.test/path///"), "https://updates.example.test/path")
  assert.equal(normalizeCodevalancheDesktopReleaseFeedBaseUrl("http://updates.example.test/path"), null)
  assert.equal(normalizeCodevalancheDesktopReleaseFeedBaseUrl("https://localhost:3000/path"), null)
  assert.equal(normalizeCodevalancheDesktopReleaseFeedBaseUrl("https://127.0.0.1:3000/path"), null)
  assert.equal(normalizeCodevalancheDesktopReleaseFeedBaseUrl(""), null)
})


// --- correction commit: policy, channel, content addressing, signing evidence ---

function buildPackage(overrides: Record<string, unknown> = {}) {
  return buildCodevalancheDesktopReleaseFeedPackage({
    manifest: manifest(),
    baseUrl: "https://updates.example.test/codevalanche-desktop/dev",
    feedFileName: "dev.json",
    digests: SHA256,
    signingEvidence: EVIDENCE,
    signerPins: PINS,
    ...overrides,
  } as never)
}

test("policy mode is fail-closed: only optional and mandatory are accepted", () => {
  const withMode = (mode: unknown) =>
    validateCodevalancheDesktopReleaseFeedPackage(
      buildPackage({ policy: { mode, targetVersion: "0.1.0", minimumSupportedVersion: "0.1.0" } }),
    )

  for (const mode of ["optional", "mandatory"]) {
    assert.equal(withMode(mode).ok, true, `${mode} must be accepted`)
  }
  // Anything else is refused rather than coerced to the safer-looking value: a
  // typo must never silently downgrade a mandatory update to an optional one.
  for (const mode of ["Optional", "MANDATORY", "required", "", null, undefined, 1, {}, ["optional"]]) {
    const result = withMode(mode)
    assert.equal(result.ok, false, `${JSON.stringify(mode)} must be refused`)
    assert.ok(result.errors.includes("invalid_policy_mode"), `${JSON.stringify(mode)} -> invalid_policy_mode`)
  }
})

test("the channel must agree across manifest, upload manifest and feed file name", () => {
  const coherent = buildPackage()
  assert.equal(validateCodevalancheDesktopReleaseFeedPackage(coherent).ok, true)
  assert.equal(coherent.channel, "dev")
  assert.equal(coherent.uploadManifest.channel, "dev")
  assert.equal(coherent.feed.channel, "dev")

  // A dev manifest published as latest.json would put a dev build on the stable
  // channel. The file name has to match the channel it describes.
  const fileNameResult = validateCodevalancheDesktopReleaseFeedPackage(buildPackage({ feedFileName: "latest.json" }))
  assert.equal(fileNameResult.ok, false)
  assert.ok(fileNameResult.errors.includes("feed_file_name_channel_mismatch"))

  // A tampered upload manifest cannot re-point the release at another channel.
  const tampered = validateCodevalancheDesktopReleaseFeedPackage({
    ...coherent,
    uploadManifest: { ...coherent.uploadManifest, channel: "stable" },
  })
  assert.equal(tampered.ok, false)
  assert.ok(tampered.errors.includes("upload_manifest_channel_mismatch"))

  const unknownChannel = buildPackage({
    manifest: manifest({ channel: "nightly" }),
    baseUrl: "https://updates.example.test/codevalanche-desktop/nightly",
    feedFileName: "nightly.json",
  })
  assert.ok(validateCodevalancheDesktopReleaseFeedPackage(unknownChannel).errors.includes("unknown_release_channel"))
})

test("artifact URLs are bound to the exact version and the exact SHA-256", () => {
  const releasePackage = buildPackage()
  assert.equal(validateCodevalancheDesktopReleaseFeedPackage(releasePackage).ok, true)

  for (const asset of releasePackage.assets) {
    const expected = `https://updates.example.test/codevalanche-desktop/dev/0.1.0/${asset.sha256}/`
    assert.ok(asset.url.startsWith(expected), `${asset.kind}: ${asset.url}`)
  }
  assert.equal(
    releasePackage.feed.installer?.url,
    `https://updates.example.test/codevalanche-desktop/dev/0.1.0/${"a".repeat(64)}/Codevalanche%20Desktop%20Setup%200.1.0.exe`,
  )
  // The feed pointer itself stays unscoped — clients poll it by channel.
  assert.equal(releasePackage.feedUrl, "https://updates.example.test/codevalanche-desktop/dev/dev.json")

  // Swapping in another asset's digest breaks the binding, even though the URL is
  // still HTTPS and still carries a plausible-looking digest.
  const rebound = validateCodevalancheDesktopReleaseFeedPackage({
    ...releasePackage,
    assets: releasePackage.assets.map((asset) =>
      asset.kind === "installer" ? { ...asset, url: asset.url.replace("a".repeat(64), "b".repeat(64)) } : asset,
    ),
  })
  assert.equal(rebound.ok, false)
  assert.ok(rebound.errors.includes("installer_url_not_content_addressed"))

  // Dropping the digest segment is exactly the version-only URL this replaced.
  const versionOnly = validateCodevalancheDesktopReleaseFeedPackage({
    ...releasePackage,
    assets: releasePackage.assets.map((asset) =>
      asset.kind === "installer" ? { ...asset, url: asset.url.replace(`/${"a".repeat(64)}/`, "/") } : asset,
    ),
  })
  assert.equal(versionOnly.ok, false)
  assert.ok(versionOnly.errors.includes("installer_url_not_content_addressed"))
})

test("signing evidence must belong to the exact installer being published", () => {
  const withEvidence = (signingEvidence: unknown) =>
    validateCodevalancheDesktopReleaseFeedPackage(buildPackage({ signingEvidence }))

  assert.equal(withEvidence(EVIDENCE).ok, true)

  // A valid signature over DIFFERENT bytes proves nothing about this artifact.
  const otherDigest = withEvidence({ ...EVIDENCE, sha256: "f".repeat(64) })
  assert.equal(otherDigest.ok, false)
  assert.ok(otherDigest.errors.includes("signing_evidence_digest_mismatch"))

  const otherFile = withEvidence({ ...EVIDENCE, fileName: "Codevalanche Desktop Setup 9.9.9.exe" })
  assert.equal(otherFile.ok, false)
  assert.ok(otherFile.errors.includes("signing_evidence_file_name_mismatch"))

  const otherPath = withEvidence({ ...EVIDENCE, path: "C:/elsewhere/Codevalanche Desktop Setup 0.1.0.exe" })
  assert.equal(otherPath.ok, false)
  assert.ok(otherPath.errors.includes("signing_evidence_path_mismatch"))

  // Unsigned and invalid verdicts are both refusals, including the leaf's
  // unsigned-CI shape.
  for (const status of ["unsigned_ci", "NotSigned", "HashMismatch", "UnknownError", ""]) {
    const result = withEvidence({ ...EVIDENCE, status, subjectSha256: null, thumbprintSha256: null })
    assert.equal(result.ok, false, status)
    assert.ok(result.errors.includes("signing_evidence_not_valid"), status)
  }

  // A "valid" verdict with no signer identity is not evidence either.
  const noSigner = withEvidence({ ...EVIDENCE, subjectSha256: null, thumbprintSha256: null })
  assert.equal(noSigner.ok, false)
  assert.ok(noSigner.errors.includes("signing_evidence_signer_missing"))

  // No evidence at all: an operator assertion is no longer accepted anywhere.
  const missing = withEvidence(null)
  assert.equal(missing.ok, false)
  assert.ok(missing.errors.includes("missing_signing_evidence"))
})

test("a tampered asset URL is refused however plausible it looks", () => {
  const base = buildPackage()
  const digest = "a".repeat(64)
  const canonical = `https://updates.example.test/codevalanche-desktop/dev/0.1.0/${digest}/Codevalanche%20Desktop%20Setup%200.1.0.exe`
  assert.equal(base.feed.installer?.url, canonical)

  const withInstallerUrl = (url: string) => ({
    ...base,
    assets: base.assets.map((asset) => (asset.kind === "installer" ? { ...asset, url } : asset)),
    feed: { ...base.feed, installer: { ...base.feed.installer, url } },
  })

  // The updater downloads from feed.installer.url. A URL on an unrelated host
  // that merely CONTAINS the right /version/sha256/ segment used to pass.
  for (const [label, url] of [
    ["evil host with the correct digest", `https://evil.example/x/0.1.0/${digest}/Codevalanche%20Desktop%20Setup%200.1.0.exe`],
    ["digest hidden in a query string", `https://evil.example/pwn.exe?p=/0.1.0/${digest}/`],
    ["digest hidden in a fragment", `https://evil.example/pwn.exe#/0.1.0/${digest}/`],
    ["credentials in the URL", `https://user:pass@updates.example.test/codevalanche-desktop/dev/0.1.0/${digest}/Codevalanche%20Desktop%20Setup%200.1.0.exe`],
    ["query appended to a canonical URL", `${canonical}?redirect=https://evil.example`],
    ["another asset's digest", canonical.replace(digest, "b".repeat(64))],
  ] as const) {
    const result = validateCodevalancheDesktopReleaseFeedPackage(withInstallerUrl(url))
    assert.equal(result.ok, false, label)
    assert.ok(result.errors.includes("installer_url_not_content_addressed"), `${label}: ${result.errors.join(",")}`)
  }
})

test("every projection of the asset list must agree one-to-one", () => {
  const base = buildPackage()
  assert.equal(validateCodevalancheDesktopReleaseFeedPackage(base).ok, true)

  const evilUrl = `https://evil.example/x/0.1.0/${"a".repeat(64)}/Codevalanche%20Desktop%20Setup%200.1.0.exe`

  // feed.installer disagreeing with the package asset it projects.
  const feedInstallerDrift = validateCodevalancheDesktopReleaseFeedPackage({
    ...base,
    feed: { ...base.feed, installer: { ...base.feed.installer, url: evilUrl } },
  })
  assert.equal(feedInstallerDrift.ok, false)
  assert.ok(feedInstallerDrift.errors.includes("feed_installer_projection_mismatch"))

  // upload manifest asset disagreeing with the package asset.
  const uploadDrift = validateCodevalancheDesktopReleaseFeedPackage({
    ...base,
    uploadManifest: {
      ...base.uploadManifest,
      assets: base.uploadManifest.assets.map((asset) =>
        asset.kind === "installer" ? { ...asset, url: evilUrl } : asset,
      ),
    },
  })
  assert.equal(uploadDrift.ok, false)
  assert.ok(uploadDrift.errors.includes("upload_manifest_projection_mismatch"))

  // A duplicated feed file.
  const duplicated = validateCodevalancheDesktopReleaseFeedPackage({
    ...base,
    feed: { ...base.feed, files: [...(base.feed.files ?? []), base.feed.files![0]] },
  })
  assert.equal(duplicated.ok, false)
  assert.ok(duplicated.errors.includes("feed_files_projection_count_mismatch"))

  // A missing feed file.
  const missing = validateCodevalancheDesktopReleaseFeedPackage({
    ...base,
    feed: { ...base.feed, files: (base.feed.files ?? []).slice(1) },
  })
  assert.equal(missing.ok, false)
  assert.ok(missing.errors.includes("feed_files_projection_count_mismatch"))

  // Reordered files: same set, wrong positions.
  const reordered = validateCodevalancheDesktopReleaseFeedPackage({
    ...base,
    feed: { ...base.feed, files: [...(base.feed.files ?? [])].reverse() },
  })
  assert.equal(reordered.ok, false)
  assert.ok(reordered.errors.includes("feed_files_projection_mismatch"))

  // A duplicated package asset.
  const duplicateAsset = validateCodevalancheDesktopReleaseFeedPackage({
    ...base,
    assets: [...base.assets, base.assets[0]],
  })
  assert.equal(duplicateAsset.ok, false)
  assert.ok(duplicateAsset.errors.includes("duplicate_asset_file_name"))

  // The feed pointer must be the package's own feed URL.
  const releasesDrift = validateCodevalancheDesktopReleaseFeedPackage({
    ...base,
    feed: { ...base.feed, releasesUrl: "https://evil.example/dev.json" },
  })
  assert.equal(releasesDrift.ok, false)
  assert.ok(releasesDrift.errors.includes("feed_releases_url_mismatch"))

  const uploadFeedDrift = validateCodevalancheDesktopReleaseFeedPackage({
    ...base,
    uploadManifest: { ...base.uploadManifest, feedUrl: "https://evil.example/dev.json" },
  })
  assert.equal(uploadFeedDrift.ok, false)
  assert.ok(uploadFeedDrift.errors.includes("upload_manifest_feed_url_mismatch"))
})

test("the signer must be pinned, and the pin must match the observed certificate", () => {
  const withPins = (signerPins: unknown) =>
    validateCodevalancheDesktopReleaseFeedPackage(buildPackage({ signerPins }))

  assert.equal(withPins(PINS).ok, true)

  // Absent: a valid signature by SOME certificate is not a signature by ours.
  for (const pins of [null, undefined, {}]) {
    const result = withPins(pins)
    assert.equal(result.ok, false, JSON.stringify(pins))
    assert.ok(result.errors.includes("signer_pin_required"), JSON.stringify(pins))
  }

  // Half-configured or malformed.
  for (const pins of [
    { subjectSha256: "d".repeat(64) },
    { thumbprintSha256: "e".repeat(64) },
    { subjectSha256: "nope", thumbprintSha256: "e".repeat(64) },
  ]) {
    const result = withPins(pins)
    assert.equal(result.ok, false, JSON.stringify(pins))
    assert.ok(result.errors.includes("signer_pin_invalid"), JSON.stringify(pins))
  }

  // Different certificate.
  const other = withPins({ subjectSha256: "1".repeat(64), thumbprintSha256: "2".repeat(64) })
  assert.equal(other.ok, false)
  assert.ok(other.errors.includes("signer_identity_mismatch"))

  // An unpinned release can never advertise itself as deliverable.
  assert.equal(buildPackage({ signerPins: null, autoUpdateReady: true }).feed.autoUpdateReady, false)
})

test("signing evidence is built from the real probe and carries its digest", async () => {
  const probed: string[] = []
  const measured: string[] = []
  const evidence = await buildCodevalancheDesktopReleaseSigningEvidence({
    installerFileName: "Codevalanche Desktop Setup 0.1.0.exe",
    installerPath: "C:/link/Codevalanche Desktop Setup 0.1.0.exe",
    realpath: () => "C:/Codevalanche/dist-electron/Codevalanche Desktop Setup 0.1.0.exe",
    measure: async (target) => {
      measured.push(target)
      return { sha256: "a".repeat(64), sizeBytes: 288000000 }
    },
    readIdentity: (target) => {
      probed.push(target)
      return { status: "valid", subjectSha256: "d".repeat(64), thumbprintSha256: "e".repeat(64) }
    },
  })
  // The probe and both measurements all run against the resolved real path.
  assert.deepEqual(probed, ["C:/Codevalanche/dist-electron/Codevalanche Desktop Setup 0.1.0.exe"])
  assert.deepEqual(measured, [
    "C:/Codevalanche/dist-electron/Codevalanche Desktop Setup 0.1.0.exe",
    "C:/Codevalanche/dist-electron/Codevalanche Desktop Setup 0.1.0.exe",
  ])
  assert.equal(evidence.path, "C:/Codevalanche/dist-electron/Codevalanche Desktop Setup 0.1.0.exe")
  assert.equal(evidence.sha256, "a".repeat(64))
  assert.equal(evidence.status, "valid")

  // The leaf's unsigned-CI shape is carried through verbatim, not normalized away.
  const unsigned = await buildCodevalancheDesktopReleaseSigningEvidence({
    installerFileName: "x.exe",
    installerPath: "C:/x.exe",
    realpath: (value) => value,
    measure: async () => ({ sha256: "a".repeat(64), sizeBytes: 10 }),
    readIdentity: () => ({ status: "unsigned_ci", subjectSha256: null, thumbprintSha256: null }),
  })
  assert.equal(unsigned.status, "unsigned_ci")
  assert.equal(unsigned.subjectSha256, null)
})

test("signerPins and the hosted sha256 feed shape are part of the public contract", () => {
  // Compile-time fossils. Both of these were type errors the project typecheck
  // never saw, because its tsconfig does not include these files: signerPins was
  // absent from the builder input, and the package's feed was typed as the plain
  // CodevalancheDesktopUpdateFeed while the implementation wrote sha256 into it.
  const pins: CodevalancheDesktopReleaseSignerPins = PINS
  const releasePackage = buildCodevalancheDesktopReleaseFeedPackage({
    manifest: manifest(),
    baseUrl: "https://updates.example.test/codevalanche-desktop/dev",
    feedFileName: "dev.json",
    digests: SHA256,
    signingEvidence: EVIDENCE,
    signerPins: pins,
  })

  // No cast: sha256 is readable off the hosted feed type directly.
  const feed: CodevalancheDesktopHostedReleaseFeed = releasePackage.feed
  const installerSha256: string | undefined = feed.installer?.sha256
  const firstFileSha256: string | undefined = feed.files?.[0]?.sha256
  assert.equal(installerSha256, "a".repeat(64))
  assert.equal(firstFileSha256, "a".repeat(64))
})

test("a file that changed before the probe is refused instead of silently rebound", async () => {
  const measured = { sha256: "a".repeat(64), sizeBytes: 288000000 }
  const build = (observed: { sha256: string; sizeBytes: number }) =>
    buildCodevalancheDesktopReleaseSigningEvidence({
      installerFileName: "Codevalanche Desktop Setup 0.1.0.exe",
      installerPath: "C:/Codevalanche/dist-electron/Codevalanche Desktop Setup 0.1.0.exe",
      realpath: (value) => value,
      measure: async () => observed,
      readIdentity: () => ({ status: "valid", subjectSha256: PINS.subjectSha256, thumbprintSha256: PINS.thumbprintSha256 }),
      expectedDigest: measured,
    })

  // Identical bytes and size: the chain is unbroken, so it passes.
  const unchanged = await build(measured)
  assert.equal(unchanged.status, "valid")
  assert.equal(unchanged.sha256, measured.sha256)
  assert.equal(unchanged.sizeBytes, measured.sizeBytes)

  // Different size before the probe: refused, not adopted.
  const resized = await build({ sha256: "a".repeat(64), sizeBytes: 288000001 })
  assert.equal(resized.status, "probe_target_changed")

  // Different content, same size, before the probe: also refused.
  const rewritten = await build({ sha256: "b".repeat(64), sizeBytes: 288000000 })
  assert.equal(rewritten.status, "probe_target_changed")
  assert.equal(rewritten.subjectSha256, null)
})

test("evidence carries its own size, so a new digest can never ship with a stale size", async () => {
  const evidence = await buildCodevalancheDesktopReleaseSigningEvidence({
    installerFileName: "Codevalanche Desktop Setup 0.1.0.exe",
    installerPath: "C:/Codevalanche/dist-electron/Codevalanche Desktop Setup 0.1.0.exe",
    realpath: (value) => value,
    measure: async () => ({ sha256: "a".repeat(64), sizeBytes: 288000000 }),
    readIdentity: () => ({ status: "valid", subjectSha256: PINS.subjectSha256, thumbprintSha256: PINS.thumbprintSha256 }),
  })
  assert.equal(evidence.sizeBytes, 288000000, "the measured size travels with the measured digest")

  // The package refuses evidence whose size disagrees with the measured artifact,
  // even when the digest matches — that combination is exactly what the generator
  // used to produce by pairing a fresh SHA-256 with an earlier size.
  const stale = validateCodevalancheDesktopReleaseFeedPackage(
    buildPackage({ signingEvidence: { ...EVIDENCE, sizeBytes: 123 } }),
  )
  assert.equal(stale.ok, false)
  assert.ok(stale.errors.includes("signing_evidence_size_mismatch"))
})

test("a stale SHA-512 in the manifest is refused against the measured artifact", () => {
  // The updater verifies SHA-512, so a manifest value that no longer matches the
  // final signed file would have clients verifying against the wrong checksum.
  const measuredSha512 = "Zm9v".padEnd(88, "A")
  const digests = {
    ...SHA256,
    "Codevalanche Desktop Setup 0.1.0.exe": { ...SHA256["Codevalanche Desktop Setup 0.1.0.exe"], sha512: measuredSha512 },
  }
  const stale = validateCodevalancheDesktopReleaseFeedPackage(
    buildPackage({ digests, manifest: manifest() }),
  )
  assert.equal(stale.ok, false)
  assert.ok(stale.errors.includes("installer_sha512_mismatch"))

  // When the measured value agrees, it is what gets published.
  const agreeing = buildPackage({
    digests,
    manifest: manifest({
      installer: { ...manifest().installer, sha512: measuredSha512 },
    }),
  })
  assert.equal(validateCodevalancheDesktopReleaseFeedPackage(agreeing).ok, true)
  assert.equal(agreeing.feed.installer?.sha512, measuredSha512)
})

test("bytes swapped around the Authenticode probe fail closed", async () => {
  // Same size, different content — the case a size check alone would miss.
  let call = 0
  const swapped = await buildCodevalancheDesktopReleaseSigningEvidence({
    installerFileName: "Codevalanche Desktop Setup 0.1.0.exe",
    installerPath: "C:/Codevalanche/dist-electron/Codevalanche Desktop Setup 0.1.0.exe",
    realpath: (value) => value,
    measure: async () => {
      call += 1
      return { sha256: call === 1 ? "a".repeat(64) : "b".repeat(64), sizeBytes: 288000000 }
    },
    readIdentity: () => ({ status: "valid", subjectSha256: "d".repeat(64), thumbprintSha256: "e".repeat(64) }),
  })
  assert.equal(call, 2, "the artifact must be measured before AND after the probe")
  assert.equal(swapped.status, "probe_target_changed")
  assert.equal(swapped.subjectSha256, null, "a changed target cannot carry a signer identity")

  // ...and the package refuses it even though Authenticode said "valid".
  const result = validateCodevalancheDesktopReleaseFeedPackage(buildPackage({ signingEvidence: swapped }))
  assert.equal(result.ok, false)
  assert.ok(result.errors.includes("signing_evidence_not_valid"))

  // A probe that throws is likewise a refusal, not a crash and not a pass.
  const threw = await buildCodevalancheDesktopReleaseSigningEvidence({
    installerFileName: "x.exe",
    installerPath: "C:/x.exe",
    realpath: (value) => value,
    measure: async () => ({ sha256: "a".repeat(64), sizeBytes: 10 }),
    readIdentity: () => {
      throw new Error("signature_invalid")
    },
  })
  assert.match(threw.status, /^probe_failed:/u)
})
