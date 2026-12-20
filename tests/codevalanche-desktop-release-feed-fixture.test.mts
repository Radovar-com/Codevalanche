// End-to-end proof of the hosted release feed.
//
// A complete fixture release (installer + blockmap + latest.yml + update
// manifest) is written to a temp directory inside the Codevalanche workspace. Refusal
// paths are driven through the REAL generator script, including its real
// Authenticode probe. The accepted path is built in-process from the same files
// with a valid signature verdict injected, because a fixture .exe is not a signed
// PE — the script itself has no injection point for that.

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import crypto from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  buildCodevalancheDesktopReleaseFeedPackage,
  buildCodevalancheDesktopReleaseSigningEvidence,
  validateCodevalancheDesktopReleaseFeedPackage,
} from "../lib/desktop/updates/codevalancheDesktopReleaseFeedPackage.ts"
import {
  CodevalancheDesktopUpdateFeedError,
  selectCodevalancheDesktopUpdateCandidate,
} from "../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"
import { parseCodevalancheDesktopUpdateFeed } from "../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"
import { FIXTURE_SIGNER_IDENTITY } from "./_helpers/codevalancheDesktopUpdateFeedSignerFixture.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const scriptPath = path.join(repoRoot, "scripts", "write-codevalanche-desktop-release-feed.mts")
const VERSION = "0.2.0"
const BASE_URL = "https://updates.example.test/codevalanche-desktop"
// Public certificate digests, not secrets: the signer this channel may publish.
//
// These were `"d".repeat(64)` / `"e".repeat(64)` until 2026-09-03. A repeated
// nibble is now refused as a placeholder ON THE WAY INTO a feed
// (lib/desktop/updates/codevalancheDesktopUpdateFeedSignerIdentity.ts), so the fixture
// uses the digests of a fictional-but-well-formed certificate — the same pair
// the Rust verifier fixtures carry.
const PINS = FIXTURE_SIGNER_IDENTITY

type Fixture = {
  readonly distDir: string
  readonly manifestPath: string
  readonly outputDir: string
  readonly installerPath: string
  readonly installerBytes: Buffer
  cleanup(): void
}

/** Writes a complete, plausible release output tree. */
function createReleaseFixture(
  overrides: { version?: string; installerName?: string; installerBytes?: Buffer } = {},
): Fixture {
  const version = overrides.version ?? VERSION
  // Temp output stays inside the Codevalanche workspace, per the working rules.
  const distDir = mkdtempSync(path.join(repoRoot, ".creator-release-fixture-"))
  const installerName = overrides.installerName ?? `Codevalanche Desktop Setup ${version}.exe`
  const installerPath = path.join(distDir, installerName)
  const blockmapPath = `${installerPath}.blockmap`
  const latestYmlPath = path.join(distDir, "latest.yml")
  const manifestPath = path.join(distDir, "creator-desktop-update-manifest.json")

  const installerBytes = overrides.installerBytes ?? Buffer.alloc(4096, 0x5a)
  writeFileSync(installerPath, installerBytes)
  writeFileSync(blockmapPath, Buffer.alloc(256, 0x11))
  const sha512 = crypto.createHash("sha512").update(installerBytes).digest("base64")
  writeFileSync(latestYmlPath, `version: ${version}\npath: ${installerName}\nsha512: ${sha512}\n`, "utf8")

  writeFileSync(
    manifestPath,
    `${JSON.stringify(
      {
        appName: "Codevalanche Desktop",
        version,
        commit: "abc1234",
        channel: "dev",
        generatedAt: "2026-08-04T00:00:00.000Z",
        updateSource: "local-electron-builder",
        releasesUrl: `${BASE_URL}/dev.json`,
        autoUpdateReady: true,
        installer: {
          fileName: installerName,
          path: installerPath,
          sizeBytes: statSync(installerPath).size,
          sha512,
        },
        blockMap: {
          fileName: path.basename(blockmapPath),
          path: blockmapPath,
          sizeBytes: statSync(blockmapPath).size,
        },
        latestYml: {
          fileName: "latest.yml",
          path: latestYmlPath,
          sizeBytes: statSync(latestYmlPath).size,
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  )

  const outputDir = path.join(distDir, "release-feed")
  mkdirSync(outputDir, { recursive: true })
  return {
    distDir,
    manifestPath,
    outputDir,
    installerPath,
    installerBytes,
    cleanup: () => rmSync(distDir, { recursive: true, force: true }),
  }
}

function runFeedGenerator(fixture: Fixture, env: Record<string, string> = {}) {
  return spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--experimental-specifier-resolution=node", scriptPath],
    {
      cwd: repoRoot,
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        CODEVALANCHE_DESKTOP_DIST_DIR: fixture.distDir,
        CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH: fixture.manifestPath,
        CODEVALANCHE_DESKTOP_RELEASE_FEED_OUTPUT_DIR: fixture.outputDir,
        CODEVALANCHE_DESKTOP_RELEASE_BASE_URL: BASE_URL,
        CODEVALANCHE_DESKTOP_RELEASE_FEED_FILE_NAME: "dev.json",
        CODEVALANCHE_DESKTOP_AUTO_UPDATE_ENABLED: "1",
        ...env,
      },
    },
  )
}

/**
 * Builds the feed in-process from the SAME fixture files the script would read,
 * with a valid Authenticode verdict injected. Everything else in the chain —
 * measured digests, package rules, feed shape, frozen consumer — runs against the
 * real bytes on disk; only the signature verdict is supplied.
 */
async function buildFeedWithInjectedSignature(fixture: Fixture) {
  const manifest = JSON.parse(readFileSync(fixture.manifestPath, "utf8"))
  const digests: Record<string, { sha256: string; sizeBytes: number }> = {}
  for (const entry of [manifest.installer, manifest.blockMap, manifest.latestYml]) {
    digests[entry.fileName] = {
      sha256: crypto.createHash("sha256").update(readFileSync(entry.path)).digest("hex"),
      sizeBytes: statSync(entry.path).size,
    }
  }
  return buildCodevalancheDesktopReleaseFeedPackage({
    manifest,
    baseUrl: BASE_URL,
    feedFileName: "dev.json",
    autoUpdateReady: true,
    digests,
    signerPins: PINS,
    signingEvidence: await buildCodevalancheDesktopReleaseSigningEvidence({
      installerFileName: manifest.installer.fileName,
      installerPath: manifest.installer.path,
      realpath: (value) => value,
      measure: async (target) => ({
        sha256: crypto.createHash("sha256").update(readFileSync(target)).digest("hex"),
        sizeBytes: statSync(target).size,
      }),
      readIdentity: () => ({
        status: "valid",
        subjectSha256: PINS.subjectSha256,
        thumbprintSha256: PINS.thumbprintSha256,
      }),
    }),
  })
}

// ---------------------------------------------------------------------------

test("a complete release fixture produces a feed bound to the measured artifacts", async () => {
  const fixture = createReleaseFixture()
  try {
    const releasePackage = await buildFeedWithInjectedSignature(fixture)
    assert.deepEqual(validateCodevalancheDesktopReleaseFeedPackage(releasePackage).errors, [])

    const feed = releasePackage.feed
    const expectedSha256 = crypto.createHash("sha256").update(fixture.installerBytes).digest("hex")
    assert.equal(feed.version, VERSION)
    assert.equal(feed.channel, "dev")
    assert.equal(feed.installer?.sha256, expectedSha256)
    assert.equal(feed.installer?.sizeBytes, statSync(fixture.installerPath).size)
    assert.ok(feed.installer?.sha512, "the executable checksum the updater verifies is still carried")

    // Content-addressed: version AND digest, both in the path.
    for (const file of feed.files ?? []) {
      assert.ok(file.url?.startsWith("https://"), file.url)
      assert.ok(file.url?.includes(`/${VERSION}/${file.sha256}/`), `${file.url} must be content-addressed`)
    }
    assert.equal(feed.files?.length, 3)

    assert.equal(releasePackage.uploadManifest.channel, "dev")
    assert.equal(releasePackage.uploadManifest.assets.length, 3)
    for (const asset of releasePackage.uploadManifest.assets) {
      assert.ok(asset.localPath.startsWith(fixture.distDir))
      assert.ok(asset.url.includes(`/${asset.sha256}/`))
    }

    // ...and the frozen Correction A consumer accepts it.
    const parsed = parseCodevalancheDesktopUpdateFeed(feed)
    assert.equal(parsed.ok, true)
    // 2e361a8f5 made publisher authority a DECISION the caller must make:
    // omitting signerPins is refused with update_publisher_pins_required, and
    // the one way to proceed without pins is to say so out loud on the dev
    // channel. This fixture builds a dev feed, so that is the shape the shell
    // uses here. Both refusals are pinned in their own cases below.
    const candidate = selectCodevalancheDesktopUpdateCandidate({
      feed: parsed.ok ? parsed.feed : ({} as never),
      currentVersion: "0.1.0",
      signerPins: null,
      expectedChannel: "dev",
    })
    assert.equal(candidate?.version, VERSION)
    assert.ok(candidate?.artifactUrl.includes(`/${expectedSha256}/`))
  } finally {
    fixture.cleanup()
  }
})

test("a real generated feed is not offered to a shell that never decided who may sign", async () => {
  const fixture = createReleaseFixture()
  try {
    const releasePackage = await buildFeedWithInjectedSignature(fixture)
    const parsed = parseCodevalancheDesktopUpdateFeed(releasePackage.feed)
    assert.equal(parsed.ok, true)

    // Not "no update": a REFUSAL. A shell that never decided who may sign for
    // this channel must not be handed a download, and answering null would read
    // as "you are up to date" to everything downstream. `undefined` is the
    // shape of a caller that simply forgot the argument.
    assert.throws(
      () =>
        selectCodevalancheDesktopUpdateCandidate({
          feed: parsed.ok ? parsed.feed : ({} as never),
          currentVersion: "0.1.0",
        }),
      (error: unknown) =>
        error instanceof CodevalancheDesktopUpdateFeedError
        && error.code === "update_publisher_pins_required",
    )

    // GAP CLOSED 2026-09-03 (WORKER4-FEED-SIGNER-20260903.md). The builder used
    // to validate the installer's Authenticode identity against the channel pins
    // and then NOT write that identity into the feed, so a PINNED channel
    // refused every feed this pipeline could build. It now stamps the identity
    // it MEASURED — this is the acceptance the recorded gap asked for.
    assert.equal(releasePackage.feed.signerSubjectSha256, PINS.subjectSha256)
    assert.equal(releasePackage.feed.signerThumbprintSha256, PINS.thumbprintSha256)
    const pinnedCandidate = selectCodevalancheDesktopUpdateCandidate({
      feed: parsed.ok ? parsed.feed : ({} as never),
      currentVersion: "0.1.0",
      signerPins: PINS,
    })
    assert.equal(pinnedCandidate?.version, VERSION)
    assert.deepEqual(pinnedCandidate?.signerPins, PINS)

    // A valid identity by SOME publisher is still not this channel's publisher.
    assert.throws(
      () =>
        selectCodevalancheDesktopUpdateCandidate({
          feed: parsed.ok ? parsed.feed : ({} as never),
          currentVersion: "0.1.0",
          signerPins: { subjectSha256: PINS.thumbprintSha256, thumbprintSha256: PINS.subjectSha256 },
        }),
      (error: unknown) =>
        error instanceof CodevalancheDesktopUpdateFeedError
        && error.code === "update_signer_identity_mismatch",
    )
  } finally {
    fixture.cleanup()
  }
})

test("the feed cannot present the running version, or an older one, as an update", async () => {
  const fixture = createReleaseFixture()
  try {
    const parsed = parseCodevalancheDesktopUpdateFeed((await buildFeedWithInjectedSignature(fixture)).feed)
    assert.equal(parsed.ok, true)
    const feed = parsed.ok ? parsed.feed : ({} as never)

    const dev = { signerPins: null, expectedChannel: "dev" } as const
    assert.equal(selectCodevalancheDesktopUpdateCandidate({ feed, currentVersion: VERSION, ...dev }), null)
    assert.equal(selectCodevalancheDesktopUpdateCandidate({ feed, currentVersion: "0.3.0", ...dev }), null)
    assert.equal(selectCodevalancheDesktopUpdateCandidate({ feed, currentVersion: "1.0.0", ...dev }), null)
    assert.equal(selectCodevalancheDesktopUpdateCandidate({ feed, currentVersion: "0.1.9", ...dev })?.version, VERSION)
  } finally {
    fixture.cleanup()
  }
})

test("the real generator refuses an installer whose Authenticode signature is not valid", () => {
  const fixture = createReleaseFixture()
  try {
    // The fixture installer is not a signed PE. The script probes it for real and
    // refuses; no environment flag can rescue it any more.
    const result = runFeedGenerator(fixture, { CODEVALANCHE_DESKTOP_RELEASE_SIGNED: "1" })
    assert.notEqual(result.status, 0, "an unsigned installer must not produce a feed")
    assert.match(`${result.stdout}${result.stderr}`, /signing_evidence_not_valid/u)
    assert.equal(existsSync(path.join(fixture.outputDir, "dev.json")), false, "no feed may be written")
  } finally {
    fixture.cleanup()
  }
})

test("the generator hashes incrementally and cross-checks the streamed byte count", () => {
  // Larger than a single read buffer, so the digest can only be right if the file
  // was hashed chunk by chunk.
  const fixture = createReleaseFixture({ installerBytes: crypto.randomBytes(3 * 1024 * 1024) })
  try {
    // It still refuses (unsigned), but measurement happens and is logged first.
    const result = runFeedGenerator(fixture)
    const output = `${result.stdout}${result.stderr}`
    const expected = crypto.createHash("sha256").update(fixture.installerBytes).digest("hex")
    const measured = output.match(/measured .*\.exe sha256=([a-f0-9]{64}) bytes=(\d+)/u)
    assert.ok(measured, `no measurement logged:\n${output}`)
    assert.equal(measured[1], expected, "streamed digest must equal the whole-file digest")
    assert.equal(Number(measured[2]), fixture.installerBytes.byteLength)

    const source = readFileSync(scriptPath, "utf8")
    assert.match(source, /createReadStream/u)
    assert.equal(
      /createHash\("sha256"\)\.update\(readFileSync/u.test(source),
      false,
      "the installer must not be hashed via readFileSync",
    )
    assert.match(source, /streamedBytes !== expectedSizeBytes/u, "the streamed byte count is cross-checked")
  } finally {
    fixture.cleanup()
  }
})

test("bytes swapped by the identity probe itself fail closed against the real files", async () => {
  const fixture = createReleaseFixture()
  try {
    const manifest = JSON.parse(readFileSync(fixture.manifestPath, "utf8"))
    const measure = async (target: string) => ({
      sha256: crypto.createHash("sha256").update(readFileSync(target)).digest("hex"),
      sizeBytes: statSync(target).size,
    })

    // The probe swaps the installer for DIFFERENT BYTES OF THE SAME SIZE while it
    // runs — the exact window between measuring and signature-checking.
    const swappedBytes = Buffer.alloc(fixture.installerBytes.byteLength, 0x7e)
    assert.equal(swappedBytes.byteLength, fixture.installerBytes.byteLength)
    const evidence = await buildCodevalancheDesktopReleaseSigningEvidence({
      installerFileName: manifest.installer.fileName,
      installerPath: manifest.installer.path,
      realpath: (value) => value,
      measure,
      readIdentity: (target) => {
        writeFileSync(target, swappedBytes)
        return { status: "valid", subjectSha256: PINS.subjectSha256, thumbprintSha256: PINS.thumbprintSha256 }
      },
    })

    assert.equal(evidence.status, "probe_target_changed", "a mid-probe swap must be detected")
    assert.equal(evidence.subjectSha256, null)

    const digests: Record<string, { sha256: string; sizeBytes: number }> = {}
    for (const entry of [manifest.installer, manifest.blockMap, manifest.latestYml]) {
      digests[entry.fileName] = await measure(entry.path)
    }
    const releasePackage = buildCodevalancheDesktopReleaseFeedPackage({
      manifest,
      baseUrl: BASE_URL,
      feedFileName: "dev.json",
      autoUpdateReady: true,
      digests,
      signerPins: PINS,
      signingEvidence: evidence,
    })
    const result = validateCodevalancheDesktopReleaseFeedPackage(releasePackage)
    assert.equal(result.ok, false, "a swapped artifact must never produce a publishable feed")
    assert.ok(result.errors.includes("signing_evidence_not_valid"))
    assert.equal(releasePackage.feed.autoUpdateReady, false)
  } finally {
    fixture.cleanup()
  }
})

test("the generator re-derives SHA-512 and refuses a stale one from the manifest", () => {
  const fixture = createReleaseFixture()
  try {
    // Simulate a manifest whose SHA-512 was recorded before the final signed file
    // — the value clients would verify against, now describing other bytes.
    const manifest = JSON.parse(readFileSync(fixture.manifestPath, "utf8"))
    manifest.installer.sha512 = crypto.createHash("sha512").update("something else").digest("base64")
    writeFileSync(fixture.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")

    const result = runFeedGenerator(fixture)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /installer_sha512_mismatch/u)
    assert.equal(existsSync(path.join(fixture.outputDir, "dev.json")), false)
  } finally {
    fixture.cleanup()
  }
})

test("the generator never pairs a fresh digest with a stale size", () => {
  const source = readFileSync(scriptPath, "utf8")
  // The fossil for the exact defect: the generator used to rewrite the digests map
  // from the evidence while keeping the size from the earlier measurement pass.
  assert.equal(
    /sha256:\s*signingEvidence\.sha256/u.test(source),
    false,
    "the generator must not re-key the digests map from the evidence",
  )
  assert.equal(
    /sizeBytes:\s*digests\[installerFileName\]\?\.sizeBytes/u.test(source),
    false,
    "the generator must not pair an evidence digest with a previously measured size",
  )
  // It binds the probe to the earlier measurement instead of overwriting it.
  assert.match(source, /expectedDigest:\s*digests\[installerFileName\]/u)
  // And both checksums come off one stream.
  assert.match(source, /createHash\("sha512"\)/u)
  assert.match(source, /sha512\.update\(bytes\)/u)
})

test("the generator fails closed on incomplete or contradictory release metadata", () => {
  const cases: Array<[string, Record<string, string>, RegExp, ((fixture: Fixture) => void)?]> = [
    ["http base url", { CODEVALANCHE_DESKTOP_RELEASE_BASE_URL: "http://updates.example.test/x" }, /base_url_must_be_https/u],
    ["localhost base url", { CODEVALANCHE_DESKTOP_RELEASE_BASE_URL: "https://localhost:8080/x" }, /base_url_must_be_https/u],
    ["loopback base url", { CODEVALANCHE_DESKTOP_RELEASE_BASE_URL: "https://127.0.0.1/x" }, /base_url_must_be_https/u],
    ["file base url", { CODEVALANCHE_DESKTOP_RELEASE_BASE_URL: "file:///C:/dist" }, /base_url_must_be_https/u],
    [
      "channel/file mismatch",
      { CODEVALANCHE_DESKTOP_RELEASE_FEED_FILE_NAME: "latest.json" },
      /feed_file_name_channel_mismatch/u,
    ],
    [
      "invalid policy mode",
      {
        CODEVALANCHE_DESKTOP_RELEASE_POLICY: JSON.stringify({
          mode: "required",
          targetVersion: VERSION,
          minimumSupportedVersion: "0.1.0",
        }),
      },
      /invalid_policy_mode/u,
    ],
    [
      "policy targets another version",
      {
        CODEVALANCHE_DESKTOP_RELEASE_POLICY: JSON.stringify({
          mode: "optional",
          targetVersion: "9.9.9",
          minimumSupportedVersion: "0.1.0",
        }),
      },
      /policy_target_version_mismatch/u,
    ],
    [
      "policy minimum above target",
      {
        CODEVALANCHE_DESKTOP_RELEASE_POLICY: JSON.stringify({
          mode: "mandatory",
          targetVersion: VERSION,
          minimumSupportedVersion: "9.9.9",
        }),
      },
      /policy_minimum_exceeds_target/u,
    ],
    [
      "missing installer",
      {},
      /missing_installer_sha256|installer_sha256_required/u,
      (fixture) => rmSync(fixture.installerPath, { force: true }),
    ],
    [
      "declared size disagrees with the file",
      {},
      /installer_size_mismatch/u,
      (fixture) => {
        const parsed = JSON.parse(readFileSync(fixture.manifestPath, "utf8"))
        parsed.installer.sizeBytes += 1
        writeFileSync(fixture.manifestPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8")
      },
    ],
  ]

  for (const [label, env, expected, mutate] of cases) {
    const fixture = createReleaseFixture()
    try {
      mutate?.(fixture)
      const result = runFeedGenerator(fixture, env)
      assert.notEqual(result.status, 0, label)
      assert.match(`${result.stdout}${result.stderr}`, expected, label)
      assert.equal(existsSync(path.join(fixture.outputDir, "dev.json")), false, `${label}: no feed written`)
    } finally {
      fixture.cleanup()
    }
  }

  // An installer that does not belong to this version cannot be published under it.
  const mismatchedName = createReleaseFixture({ installerName: "Codevalanche Desktop Setup 0.1.0.exe" })
  try {
    const result = runFeedGenerator(mismatchedName)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /installer_file_name_version_mismatch/u)
  } finally {
    mismatchedName.cleanup()
  }
})

test("a release with no checksum is refused before it can reach the updater", async () => {
  const fixture = createReleaseFixture()
  try {
    const feed = JSON.parse(JSON.stringify((await buildFeedWithInjectedSignature(fixture)).feed))
    // Strip the SHA-512 the frozen engine verifies against.
    delete feed.installer.sha512
    for (const file of feed.files) delete file.sha512
    const parsed = parseCodevalancheDesktopUpdateFeed(feed)
    assert.equal(parsed.ok, true)

    // This case used to assert the checksum "reaches the engine as null, which
    // refuses to promote". `f5df5d135` replaced that with a STRONGER guarantee:
    // a feed with no SHA-512 is malformed and the selector refuses it outright,
    // so nothing downstream is ever asked to decline a download it can see. The
    // old assertion described a candidate that can no longer be produced.
    assert.throws(
      () =>
        selectCodevalancheDesktopUpdateCandidate({
          feed: parsed.ok ? parsed.feed : ({} as never),
          currentVersion: "0.1.0",
          signerPins: null,
          expectedChannel: "dev",
        }),
      (error: unknown) =>
        error instanceof CodevalancheDesktopUpdateFeedError && error.code === "update_feed_invalid",
    )

    // ...and the identical feed WITH its checksum is offered, so the refusal is
    // attributable to the missing SHA-512 and not to the fixture.
    const intact = parseCodevalancheDesktopUpdateFeed((await buildFeedWithInjectedSignature(fixture)).feed)
    assert.equal(intact.ok, true)
    const candidate = selectCodevalancheDesktopUpdateCandidate({
      feed: intact.ok ? intact.feed : ({} as never),
      currentVersion: "0.1.0",
      signerPins: null,
      expectedChannel: "dev",
    })
    assert.match(candidate?.sha512 ?? "", /^[A-Za-z0-9+/]{86}==$/u)
  } finally {
    fixture.cleanup()
  }
})

test("a feed that is not marked ready for delivery is never offered", async () => {
  const fixture = createReleaseFixture()
  try {
    const parsed = parseCodevalancheDesktopUpdateFeed({
      ...(await buildFeedWithInjectedSignature(fixture)).feed,
      autoUpdateReady: false,
    })
    assert.equal(parsed.ok, true)
    assert.throws(
      () =>
        selectCodevalancheDesktopUpdateCandidate({
          feed: parsed.ok ? parsed.feed : ({} as never),
          currentVersion: "0.1.0",
          signerPins: null,
          expectedChannel: "dev",
        }),
      (error: unknown) => error instanceof CodevalancheDesktopUpdateFeedError && error.code === "update_feed_not_ready",
    )
  } finally {
    fixture.cleanup()
  }
})
