// Builds the two update-feed fixtures the Rust verifier tests consume, by
// RUNNING the real producer rather than by transcribing what it emits.
//
// The point of doing it this way: `desktop/src-tauri/tests/fixtures/*.json` are
// checked into the tree so `cargo test` can read them without a Node toolchain,
// and a checked-in fixture rots the moment the producer changes shape. The
// TypeScript case that owns these files rebuilds them here and compares bytes,
// so a producer change that would silently invalidate the Rust proof turns into
// a failing test with the exact command to refresh them.
//
// The STAMPED fixture is stamped in-process with
// `stampCodevalancheDesktopUpdateFeedSignerIdentity`, deliberately bypassing the
// Authenticode corroboration the real script performs. That is not a loophole
// in the pipeline — it is the only honest way to obtain a stamped feed without a
// signed installer, and the pipeline's refusal to stamp an unsigned one is
// itself proved by `tests/updates/codevalanche-desktop-update-feed-signer.test.mts`.
//
// The fixture certificate is fictional and says so in its own subject. It exists
// to give the two feed fields well-formed, non-placeholder values.

import { spawnSync } from "node:child_process"
import crypto from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { hashCodevalancheDesktopSignerIdentityValue } from "../../scripts/codevalanche-desktop-feed-signer-identity.mjs"
import { stampCodevalancheDesktopUpdateFeedSignerIdentity } from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSignerIdentity.ts"
import { writeCleanDefenderScanReceiptFixture } from "./codevalancheDesktopDefenderReceiptFixture.mjs"

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))

export const FIXTURE_VERSION = "0.3.0"
export const FIXTURE_CHANNEL = "stable"
export const FIXTURE_COMMIT = "5f6a1b2c3d4e5f60718293a4b5c6d7e8f9012345"
export const FIXTURE_INSTALLER_NAME = "Codevalanche-Desktop-Setup-0.3.0.exe"
export const FIXTURE_INSTALLER_BYTES = Buffer.alloc(4096, 0x5a)
export const FIXTURE_GENERATED_AT = "2026-09-03T00:00:00.000Z"

/** A fictional certificate, named as one. Never a real signing identity. */
export const FIXTURE_SIGNER_SUBJECT = "CN=Codevalanche Fixture Publisher, O=Codevalanche, C=RO"
export const FIXTURE_SIGNER_THUMBPRINT = "1F3B7C90A45D2E68B1049CFA7362D85EBC017492"

export const FIXTURE_SIGNER_IDENTITY = Object.freeze({
  subjectSha256: hashCodevalancheDesktopSignerIdentityValue(FIXTURE_SIGNER_SUBJECT),
  thumbprintSha256: hashCodevalancheDesktopSignerIdentityValue(FIXTURE_SIGNER_THUMBPRINT),
})

export const RUST_FIXTURE_DIR = path.join(repoRoot, "desktop", "src-tauri", "tests", "fixtures")
export const UNSTAMPED_FIXTURE_PATH = path.join(RUST_FIXTURE_DIR, "update-feed-stable-unstamped.json")
export const STAMPED_FIXTURE_PATH = path.join(RUST_FIXTURE_DIR, "update-feed-stable-stamped.json")
// The shipped channel, recorded so the rehearsal's third leg — an UNSIGNED
// client following the dev feed — is a real measurement rather than a
// same-channel refusal wearing the right shape.
export const DEV_UNSTAMPED_FIXTURE_PATH = path.join(RUST_FIXTURE_DIR, "update-feed-dev-unstamped.json")

/**
 * A complete release output tree: installer, update manifest and the Tauri build
 * receipt the producer binds the manifest to.
 *
 * Deliberately OUTSIDE the checkout — the same choice the existing publisher
 * fixture in `codevalanche-desktop-tauri-build-release-safety` makes. A dist
 * tree under the repository would be untracked `.mjs`/`.exe` files, which the
 * TS/JS SLOC census counts and `git status --porcelain` (the publisher's own
 * dirty-worktree refusal) reports.
 */
export function createCodevalancheDesktopUpdateFeedReleaseFixture(overrides = {}) {
  const version = overrides.version ?? FIXTURE_VERSION
  const channel = overrides.channel ?? FIXTURE_CHANNEL
  const installerName = overrides.installerName ?? FIXTURE_INSTALLER_NAME
  const bytes = overrides.installerBytes ?? FIXTURE_INSTALLER_BYTES
  const distDir = mkdtempSync(path.join(os.tmpdir(), "codevalanche-feed-signer-"))
  const installerPath = path.join(distDir, installerName)
  writeFileSync(installerPath, bytes)
  writeCleanDefenderScanReceiptFixture(distDir, installerPath)
  const sha512 = crypto.createHash("sha512").update(bytes).digest("base64")
  const installer = { fileName: installerName, path: installerPath, sizeBytes: bytes.length, sha512 }
  const manifestPath = path.join(distDir, "creator-desktop-update-manifest.json")
  const receiptPath = path.join(distDir, "codevalanche-desktop-tauri-build-receipt.json")
  const feedPath = path.join(distDir, `codevalanche-desktop-update-feed-${channel}.json`)
  writeFileSync(
    manifestPath,
    `${JSON.stringify(
      {
        appName: "Codevalanche",
        version,
        commit: FIXTURE_COMMIT,
        channel,
        generatedAt: FIXTURE_GENERATED_AT,
        updateSource: "local-tauri-build",
        releasesUrl: "https://github.com/Radovar-com/codevalanche-desktop-releases/releases",
        autoUpdateReady: true,
        installer,
      },
      null,
      2,
    )}\n`,
    "utf8",
  )
  writeFileSync(
    receiptPath,
    `${JSON.stringify(
      {
        schema: "codevalanche.desktop.tauri-build-receipt@1",
        shell: "tauri",
        payloadProfile: "full",
        rehearsal: false,
        releaseBindable: true,
        commit: FIXTURE_COMMIT,
        version,
        channel,
        installer: { fileName: installerName, sizeBytes: bytes.length, sha512 },
      },
      null,
      2,
    )}\n`,
    "utf8",
  )
  return {
    distDir,
    manifestPath,
    receiptPath,
    feedPath,
    installerPath,
    installerBytes: bytes,
    channel,
    version,
    sha512,
    cleanup: () => rmSync(distDir, { recursive: true, force: true }),
  }
}

/**
 * Runs the REAL feed writer. The environment is scrubbed of every signer
 * variable first so an ambient identity on the build host can never silently
 * change what a test measured.
 */
export function runCodevalancheDesktopUpdateFeedWriter(fixture, extraEnv = {}) {
  const env = { ...process.env }
  delete env.CODEVALANCHE_DESKTOP_RELEASE_SIGNER_IDENTITY_PATH
  delete env.CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256
  delete env.CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256
  return spawnSync(process.execPath, [path.join(repoRoot, "scripts", "write-codevalanche-desktop-update-feed.mjs")], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...env,
      CODEVALANCHE_DESKTOP_DIST_DIR: fixture.distDir,
      CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH: fixture.manifestPath,
      CODEVALANCHE_DESKTOP_TAURI_BUILD_RECEIPT_PATH: fixture.receiptPath,
      CODEVALANCHE_DESKTOP_UPDATE_FEED_PATH: fixture.feedPath,
      CODEVALANCHE_DESKTOP_RELEASE_CHANNEL: fixture.channel,
      ...extraEnv,
    },
  })
}

function writeOneFeed(overrides = {}) {
  const fixture = createCodevalancheDesktopUpdateFeedReleaseFixture(overrides)
  try {
    const result = runCodevalancheDesktopUpdateFeedWriter(fixture)
    if (result.status !== 0) {
      throw new Error(`feed writer failed: ${result.stdout}${result.stderr}`)
    }
    return readFileSync(fixture.feedPath, "utf8")
  } finally {
    fixture.cleanup()
  }
}

/** All three fixture documents, exactly as they must appear on disk. */
export function buildCodevalancheDesktopUpdateFeedSignerFixtures() {
  const unstampedText = writeOneFeed()
  const unstamped = JSON.parse(unstampedText)
  const stamped = stampCodevalancheDesktopUpdateFeedSignerIdentity(unstamped, FIXTURE_SIGNER_IDENTITY)
  const devUnstampedText = writeOneFeed({
    channel: "dev",
    installerName: "Codevalanche-Desktop-Setup-0.3.0-dev.exe",
  })
  return {
    unstamped,
    unstampedText,
    stamped,
    stampedText: `${JSON.stringify(stamped, null, 2)}\n`,
    devUnstamped: JSON.parse(devUnstampedText),
    devUnstampedText,
  }
}

/**
 * Rewrites the three checked-in fixtures. Run it when the producer's shape
 * legitimately changes and `codevalanche-desktop-update-feed-signer` says the
 * recorded fixtures no longer match:
 *
 *   node tests/_helpers/codevalancheDesktopUpdateFeedSignerFixture.mjs --write
 */
export function writeCodevalancheDesktopUpdateFeedSignerFixtures() {
  const built = buildCodevalancheDesktopUpdateFeedSignerFixtures()
  mkdirSync(RUST_FIXTURE_DIR, { recursive: true })
  writeFileSync(UNSTAMPED_FIXTURE_PATH, built.unstampedText, "utf8")
  writeFileSync(STAMPED_FIXTURE_PATH, built.stampedText, "utf8")
  writeFileSync(DEV_UNSTAMPED_FIXTURE_PATH, built.devUnstampedText, "utf8")
  return built
}

const isMain =
  typeof process.argv[1] === "string"
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain && process.argv.includes("--write")) {
  writeCodevalancheDesktopUpdateFeedSignerFixtures()
  process.stdout.write(
    `${[UNSTAMPED_FIXTURE_PATH, STAMPED_FIXTURE_PATH, DEV_UNSTAMPED_FIXTURE_PATH]
      .map((filePath) => `wrote ${filePath}`)
      .join("\n")}\n`,
  )
}
