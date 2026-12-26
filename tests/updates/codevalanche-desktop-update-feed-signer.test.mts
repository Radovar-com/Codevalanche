// The update-feed signer identity, end to end.
//
// Closes the gap WORKER3-COMPLEMENT-31-20260903.md §5.2 recorded: no producer
// ever wrote `signerSubjectSha256` / `signerThumbprintSha256` into a feed, so a
// PINNED client refused every feed this pipeline could build. The refusal was
// fail-closed — nothing unsafe shipped — but a pinned channel could not deliver
// at all.
//
// Two properties are pinned together here, and they pull in opposite directions,
// which is why neither is safe to assert alone:
//
//   * WITH an explicit signing identity, the feed carries the identity and a
//     pinned client accepts it;
//   * WITHOUT one, the emitted bytes are IDENTICAL to what the pipeline has
//     always emitted, because that is the shipped unsigned dev channel.
//
// The Rust half of the same chain lives in
// `desktop/src-tauri/src/commands/authorities/update_handoff.rs`, and it reads
// the very fixtures this file regenerates and compares.

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  hashCodevalancheDesktopSignerIdentityValue,
  readCodevalancheDesktopFeedSignerIdentity,
  corroborateCodevalancheDesktopInstallerSigner,
  CODEVALANCHE_DESKTOP_FEED_SIGNER_IDENTITY_SCHEMA,
} from "../../scripts/codevalanche-desktop-feed-signer-identity.mjs"
import {
  readCodevalancheDesktopUpdateFeedSignerIdentity,
  resolveCodevalancheDesktopFeedSignerIdentity,
  stampCodevalancheDesktopUpdateFeedSignerIdentity,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSignerIdentity.ts"
import {
  CodevalancheDesktopUpdateFeedError,
  selectCodevalancheDesktopUpdateCandidate,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"
import { parseCodevalancheDesktopUpdateFeed } from "../../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"
import {
  buildCodevalancheDesktopUpdateFeedSignerFixtures,
  createCodevalancheDesktopUpdateFeedReleaseFixture,
  runCodevalancheDesktopUpdateFeedWriter,
  FIXTURE_COMMIT,
  FIXTURE_SIGNER_IDENTITY,
  FIXTURE_SIGNER_SUBJECT,
  FIXTURE_SIGNER_THUMBPRINT,
  DEV_UNSTAMPED_FIXTURE_PATH,
  STAMPED_FIXTURE_PATH,
  UNSTAMPED_FIXTURE_PATH,
} from "../_helpers/codevalancheDesktopUpdateFeedSignerFixture.mjs"
import { dailyProbeReceiptFileName } from "../../scripts/release/daily-probe-gate.mjs"
import { puncteDeProbat } from "../../teste/zilnic/puncte.mjs"
import { CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO as CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO } from "../../scripts/codevalanche-desktop-release-destination.mjs"

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
// S2-UPDATE: the same identity the writer and publisher default to.
const RELEASE_REPO = CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO

// ---------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------

test("a signer identity is a complete, canonical, non-placeholder pair or it is nothing", () => {
  assert.equal(resolveCodevalancheDesktopFeedSignerIdentity({}).kind, "absent")
  assert.equal(
    resolveCodevalancheDesktopFeedSignerIdentity({ subjectSha256: "", thumbprintSha256: "  " }).kind,
    "absent",
    "blank is absent, not half a pair",
  )

  const refusals: Array<[string, Record<string, string>, string]> = [
    ["subject alone", { subjectSha256: FIXTURE_SIGNER_IDENTITY.subjectSha256 }, "feed_signer_identity_incomplete"],
    ["thumbprint alone", { thumbprintSha256: FIXTURE_SIGNER_IDENTITY.thumbprintSha256 }, "feed_signer_identity_incomplete"],
    [
      "uppercase",
      {
        subjectSha256: FIXTURE_SIGNER_IDENTITY.subjectSha256.toUpperCase(),
        thumbprintSha256: FIXTURE_SIGNER_IDENTITY.thumbprintSha256,
      },
      "feed_signer_identity_invalid",
    ],
    ["too short", { subjectSha256: "abc", thumbprintSha256: "def" }, "feed_signer_identity_invalid"],
    // The fixture shape every previous test in this repository used. It has to
    // be refused ON THE WAY IN, because after stamping it is indistinguishable
    // from a measured digest.
    ["repeated nibble", { subjectSha256: "d".repeat(64), thumbprintSha256: "e".repeat(64) }, "feed_signer_identity_placeholder"],
    [
      "SHA-256 of the empty string",
      {
        subjectSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        thumbprintSha256: FIXTURE_SIGNER_IDENTITY.thumbprintSha256,
      },
      "feed_signer_identity_placeholder",
    ],
    [
      "one value copied twice",
      {
        subjectSha256: FIXTURE_SIGNER_IDENTITY.subjectSha256,
        thumbprintSha256: FIXTURE_SIGNER_IDENTITY.subjectSha256,
      },
      "feed_signer_identity_degenerate",
    ],
  ]
  for (const [label, input, code] of refusals) {
    const resolution = resolveCodevalancheDesktopFeedSignerIdentity(input)
    assert.equal(resolution.kind, "refused", label)
    assert.equal(resolution.kind === "refused" ? resolution.code : "", code, label)
  }

  const accepted = resolveCodevalancheDesktopFeedSignerIdentity(FIXTURE_SIGNER_IDENTITY)
  assert.equal(accepted.kind, "identity")
  assert.deepEqual(accepted.kind === "identity" ? accepted.identity : null, FIXTURE_SIGNER_IDENTITY)
})

test("stamping with no identity changes nothing at all", () => {
  const feed = { version: "0.3.0", channel: "stable" }
  const stamped = stampCodevalancheDesktopUpdateFeedSignerIdentity(feed, null)
  assert.equal(stamped, feed, "the very same object, not a copy that could drift")
  assert.equal(JSON.stringify(stamped), JSON.stringify(feed))
  assert.equal(readCodevalancheDesktopUpdateFeedSignerIdentity(stamped).kind, "absent")

  const withIdentity = stampCodevalancheDesktopUpdateFeedSignerIdentity(feed, FIXTURE_SIGNER_IDENTITY)
  assert.deepEqual(Object.keys(withIdentity), [
    "version",
    "channel",
    "signerSubjectSha256",
    "signerThumbprintSha256",
  ])
  assert.equal(feed["signerSubjectSha256" as keyof typeof feed], undefined, "the input feed is not mutated")
  const readBack = readCodevalancheDesktopUpdateFeedSignerIdentity(withIdentity)
  assert.equal(readBack.kind, "identity")
  assert.deepEqual(readBack.kind === "identity" ? readBack.identity : null, FIXTURE_SIGNER_IDENTITY)
})

test("a feed carrying a malformed signer identity is a refusal, never an absence", () => {
  for (const [subject, thumbprint, code] of [
    ["d".repeat(64), "e".repeat(64), "feed_signer_identity_placeholder"],
    [FIXTURE_SIGNER_IDENTITY.subjectSha256, "", "feed_signer_identity_incomplete"],
    ["NOT-A-DIGEST", FIXTURE_SIGNER_IDENTITY.thumbprintSha256, "feed_signer_identity_invalid"],
  ] as const) {
    const resolution = readCodevalancheDesktopUpdateFeedSignerIdentity({
      signerSubjectSha256: subject,
      signerThumbprintSha256: thumbprint,
    })
    assert.equal(resolution.kind, "refused")
    assert.equal(resolution.kind === "refused" ? resolution.code : "", code)
  }
  // A non-string field is not a pin, and reading it as one would be a way to
  // smuggle a value past the string checks.
  assert.equal(
    readCodevalancheDesktopUpdateFeedSignerIdentity({ signerSubjectSha256: 12, signerThumbprintSha256: null }).kind,
    "absent",
  )
})

// ---------------------------------------------------------------------------
// The build-host reader
// ---------------------------------------------------------------------------

test("one hash rule, proved against the two other implementations of it", () => {
  // Vectors quoted verbatim from the Rust crate's own test
  // (desktop/native/rust/updater-verification/.../src/sha256.rs), which in turn
  // generated them with node:crypto. Three implementations of `hashIdentity`
  // exist — the shipped .cjs probe, this build-host reader, and the Rust gate —
  // and a disagreement between any two of them makes a correctly signed
  // installer unverifiable.
  assert.equal(
    hashCodevalancheDesktopSignerIdentityValue("CN=Codevalanche Signing, O=Codevalanche"),
    "6af7b59b251817a7cd977db2afc8fed5e50865f76899b8fff2cc2eac18c22383",
  )
  assert.equal(
    hashCodevalancheDesktopSignerIdentityValue("AABBCCDDEEFF00112233445566778899AABBCCDD"),
    "858ecc683ee48d09b25944c137e858ccc76f30cc8a86eeaee931ce6c699dc87a",
  )
  assert.equal(
    hashCodevalancheDesktopSignerIdentityValue(""),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  )
})

function identityFileReader(documents: Record<string, unknown>) {
  return (filePath: string) => {
    if (!(filePath in documents)) return undefined
    const value = documents[filePath]
    return typeof value === "string" ? value : JSON.stringify(value)
  }
}

test("the signing identity is read from a certificate, or from the two pins, and never invented", () => {
  const IDENTITY_FILE = "/fixtures/signer.json"
  const validDocument = {
    schema: CODEVALANCHE_DESKTOP_FEED_SIGNER_IDENTITY_SCHEMA,
    channel: "stable",
    subject: FIXTURE_SIGNER_SUBJECT,
    thumbprint: FIXTURE_SIGNER_THUMBPRINT,
  }

  // Nothing supplied is a first-class answer, not a failure: it is the shipped
  // unsigned dev channel.
  assert.equal(readCodevalancheDesktopFeedSignerIdentity({ env: {} }).kind, "absent")

  // A certificate's own subject and thumbprint are enough; the digests are
  // derived the way the product derives them.
  const fromCertificate = readCodevalancheDesktopFeedSignerIdentity({
    env: { CODEVALANCHE_DESKTOP_RELEASE_SIGNER_IDENTITY_PATH: IDENTITY_FILE },
    channel: "stable",
    readTextFile: identityFileReader({ [IDENTITY_FILE]: validDocument }),
  })
  assert.equal(fromCertificate.kind, "identity")
  assert.deepEqual(fromCertificate.identity, FIXTURE_SIGNER_IDENTITY)

  // The two environment pins — the SAME names the shell embeds — resolve to the
  // same identity.
  const fromEnv = readCodevalancheDesktopFeedSignerIdentity({
    env: {
      CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256: FIXTURE_SIGNER_IDENTITY.subjectSha256,
      CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256: FIXTURE_SIGNER_IDENTITY.thumbprintSha256,
    },
  })
  assert.equal(fromEnv.kind, "identity")
  assert.deepEqual(fromEnv.identity, FIXTURE_SIGNER_IDENTITY)

  const refusals: Array<[string, Record<string, unknown> | string, Record<string, string>, string]> = [
    ["wrong schema", { ...validDocument, schema: "something-else" }, {}, "feed_signer_identity_schema_invalid"],
    ["not JSON", "{ not json", {}, "feed_signer_identity_file_invalid"],
    ["empty object", { schema: CODEVALANCHE_DESKTOP_FEED_SIGNER_IDENTITY_SCHEMA }, {}, "feed_signer_identity_file_invalid"],
    [
      "a certificate for a different channel",
      { ...validDocument, channel: "dev" },
      {},
      "feed_signer_identity_channel_mismatch",
    ],
    [
      "a subject that is still template text",
      { ...validDocument, subject: "CN=TODO, O=ChangeMe" },
      {},
      "feed_signer_identity_placeholder",
    ],
    [
      "a subject that is not a distinguished name",
      { ...validDocument, subject: "Codevalanche" },
      {},
      "feed_signer_identity_subject_invalid",
    ],
    [
      "a thumbprint that is not a thumbprint",
      { ...validDocument, thumbprint: "1234" },
      {},
      "feed_signer_identity_thumbprint_invalid",
    ],
    [
      "declared digests that are not the digests of the declared certificate",
      { ...validDocument, subjectSha256: FIXTURE_SIGNER_IDENTITY.thumbprintSha256, thumbprintSha256: FIXTURE_SIGNER_IDENTITY.subjectSha256 },
      {},
      "feed_signer_identity_disagrees",
    ],
    [
      "an environment naming a different signer than the file",
      validDocument,
      {
        CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256: FIXTURE_SIGNER_IDENTITY.thumbprintSha256,
        CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256: FIXTURE_SIGNER_IDENTITY.subjectSha256,
      },
      "feed_signer_identity_source_conflict",
    ],
  ]
  for (const [label, document, extraEnv, code] of refusals) {
    const resolution = readCodevalancheDesktopFeedSignerIdentity({
      env: { CODEVALANCHE_DESKTOP_RELEASE_SIGNER_IDENTITY_PATH: IDENTITY_FILE, ...extraEnv },
      channel: "stable",
      readTextFile: identityFileReader({ [IDENTITY_FILE]: document }),
    })
    assert.equal(resolution.kind, "refused", label)
    assert.equal(resolution.kind === "refused" ? resolution.code : "", code, label)
  }

  // A path that names nothing is a refusal, not "no identity": an operator who
  // asked for a signed release and mistyped the path must not silently get an
  // unsigned one.
  const missing = readCodevalancheDesktopFeedSignerIdentity({
    env: { CODEVALANCHE_DESKTOP_RELEASE_SIGNER_IDENTITY_PATH: IDENTITY_FILE },
    readTextFile: identityFileReader({}),
  })
  assert.equal(missing.kind, "refused")
  assert.equal(missing.kind === "refused" ? missing.code : "", "feed_signer_identity_file_unreadable")
})

test("a declared identity is corroborated against the installer, never taken on trust", () => {
  const probes = {
    valid: () => ({ status: "valid", ...FIXTURE_SIGNER_IDENTITY }),
    other: () => ({
      status: "valid",
      subjectSha256: hashCodevalancheDesktopSignerIdentityValue("CN=Someone Else, O=Other"),
      thumbprintSha256: hashCodevalancheDesktopSignerIdentityValue("BBBBCCCCDDDDEEEEFFFF00001111222233334444"),
    }),
    unsigned: () => ({ status: "unsigned_ci", subjectSha256: null, thumbprintSha256: null }),
    broken: () => { throw new Error("signature_probe_failed") },
  }

  assert.equal(
    corroborateCodevalancheDesktopInstallerSigner({
      installerPath: "C:/fixture/setup.exe",
      identity: FIXTURE_SIGNER_IDENTITY,
      readIdentity: probes.valid,
    }).kind,
    "corroborated",
  )
  for (const [probe, code] of [
    [probes.other, "feed_signer_identity_installer_mismatch"],
    [probes.unsigned, "feed_signer_installer_unsigned"],
    [probes.broken, "feed_signer_installer_probe_failed"],
  ] as const) {
    const outcome = corroborateCodevalancheDesktopInstallerSigner({
      installerPath: "C:/fixture/setup.exe",
      identity: FIXTURE_SIGNER_IDENTITY,
      readIdentity: probe,
    })
    assert.equal(outcome.kind, "refused")
    assert.equal(outcome.code, code)
  }
})

// ---------------------------------------------------------------------------
// The producer
// ---------------------------------------------------------------------------

test("with no signing identity the feed writer emits exactly what it always has", (t) => {
  const fixture = createCodevalancheDesktopUpdateFeedReleaseFixture()
  t.after(() => fixture.cleanup())
  const result = runCodevalancheDesktopUpdateFeedWriter(fixture)
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
  assert.match(result.stdout, /no signer identity supplied/u)

  const text = readFileSync(fixture.feedPath, "utf8")
  assert.equal(
    text,
    readFileSync(UNSTAMPED_FIXTURE_PATH, "utf8").replace(/\r\n/gu, "\n"),
    "the unsigned-channel feed is byte-identical to the recorded one",
  )
  const feed = JSON.parse(text)
  assert.equal("signerSubjectSha256" in feed, false)
  assert.equal("signerThumbprintSha256" in feed, false)
})

test("the feed writer refuses to stamp an identity the installer does not carry", (t) => {
  const fixture = createCodevalancheDesktopUpdateFeedReleaseFixture()
  t.after(() => fixture.cleanup())
  // The fixture installer is not a signed PE. The writer probes it for real:
  // on Windows the probe answers "not signed", elsewhere it refuses to probe at
  // all. Both are refusals, and neither writes a feed.
  const result = runCodevalancheDesktopUpdateFeedWriter(fixture, {
    CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256: FIXTURE_SIGNER_IDENTITY.subjectSha256,
    CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256: FIXTURE_SIGNER_IDENTITY.thumbprintSha256,
  })
  assert.notEqual(result.status, 0, "an unsigned installer must not produce a stamped feed")
  assert.match(
    `${result.stdout}${result.stderr}`,
    /feed_signer_installer_(?:unsigned|probe_failed)/u,
  )
  assert.equal(existsSync(fixture.feedPath), false, "no feed may be written")
})

test("the feed writer refuses placeholder and half-configured identities before it probes anything", (t) => {
  const cases: Array<[string, Record<string, string>, RegExp]> = [
    [
      "a placeholder pair",
      {
        CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256: "0".repeat(64),
        CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256: "f".repeat(64),
      },
      /feed_signer_identity_placeholder/u,
    ],
    [
      "one pin without the other",
      { CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256: FIXTURE_SIGNER_IDENTITY.subjectSha256 },
      /feed_signer_identity_incomplete/u,
    ],
    [
      "a non-canonical pin",
      {
        CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256: FIXTURE_SIGNER_IDENTITY.subjectSha256.toUpperCase(),
        CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256: FIXTURE_SIGNER_IDENTITY.thumbprintSha256,
      },
      /feed_signer_identity_invalid/u,
    ],
  ]
  for (const [label, env, error] of cases) {
    const fixture = createCodevalancheDesktopUpdateFeedReleaseFixture()
    t.after(() => fixture.cleanup())
    const result = runCodevalancheDesktopUpdateFeedWriter(fixture, env)
    assert.notEqual(result.status, 0, label)
    assert.match(`${result.stdout}${result.stderr}`, error, label)
    assert.equal(existsSync(fixture.feedPath), false, label)
  }
})

// ---------------------------------------------------------------------------
// The consumer — the property the whole chain exists for
// ---------------------------------------------------------------------------

test("a PINNED client accepts the stamped feed and refuses the unstamped one", () => {
  const stamped = parseCodevalancheDesktopUpdateFeed(JSON.parse(readFileSync(STAMPED_FIXTURE_PATH, "utf8")))
  const unstamped = parseCodevalancheDesktopUpdateFeed(JSON.parse(readFileSync(UNSTAMPED_FIXTURE_PATH, "utf8")))
  assert.equal(stamped.ok, true)
  assert.equal(unstamped.ok, true)
  const pinned = {
    currentVersion: "0.2.0",
    expectedChannel: "stable",
    signerPins: FIXTURE_SIGNER_IDENTITY,
  } as const

  // ACCEPTANCE. This is what §5.2 said no feed this pipeline could build was
  // able to reach.
  const candidate = selectCodevalancheDesktopUpdateCandidate({
    feed: stamped.ok ? stamped.feed : ({} as never),
    ...pinned,
  })
  assert.equal(candidate?.version, "0.3.0")
  assert.deepEqual(candidate?.signerPins, FIXTURE_SIGNER_IDENTITY)

  // And the same client still refuses a feed with no identity in it.
  assert.throws(
    () =>
      selectCodevalancheDesktopUpdateCandidate({
        feed: unstamped.ok ? unstamped.feed : ({} as never),
        ...pinned,
      }),
    (error: unknown) =>
      error instanceof CodevalancheDesktopUpdateFeedError
      && error.code === "update_signer_identity_mismatch",
  )

  // A stamped feed whose identity is not the client's own is refused too: a
  // valid identity by SOME publisher is not this channel's publisher.
  assert.throws(
    () =>
      selectCodevalancheDesktopUpdateCandidate({
        feed: stamped.ok ? stamped.feed : ({} as never),
        currentVersion: "0.2.0",
        expectedChannel: "stable",
        signerPins: {
          subjectSha256: FIXTURE_SIGNER_IDENTITY.thumbprintSha256,
          thumbprintSha256: FIXTURE_SIGNER_IDENTITY.subjectSha256,
        },
      }),
    (error: unknown) =>
      error instanceof CodevalancheDesktopUpdateFeedError
      && error.code === "update_signer_identity_mismatch",
  )
})

test("the fixtures the Rust verifier reads are still what this pipeline produces", () => {
  const built = buildCodevalancheDesktopUpdateFeedSignerFixtures()
  const onDisk = (filePath: string) => readFileSync(filePath, "utf8").replace(/\r\n/gu, "\n")
  const refresh = "refresh with: node tests/_helpers/codevalancheDesktopUpdateFeedSignerFixture.mjs --write"
  assert.equal(onDisk(UNSTAMPED_FIXTURE_PATH), built.unstampedText, refresh)
  assert.equal(onDisk(STAMPED_FIXTURE_PATH), built.stampedText, refresh)
  assert.equal(onDisk(DEV_UNSTAMPED_FIXTURE_PATH), built.devUnstampedText, refresh)
  // The dev fixture is only useful to the rehearsal if it really is a dev feed
  // with no identity in it.
  const dev = JSON.parse(onDisk(DEV_UNSTAMPED_FIXTURE_PATH))
  assert.equal(dev.channel, "dev")
  assert.equal(readCodevalancheDesktopUpdateFeedSignerIdentity(dev).kind, "absent")
  // Not a tautology: the recorded stamped fixture must carry a REAL-shaped
  // identity, or the Rust proof it feeds would be proving nothing.
  const identity = readCodevalancheDesktopUpdateFeedSignerIdentity(JSON.parse(onDisk(STAMPED_FIXTURE_PATH)))
  assert.equal(identity.kind, "identity")
})

// ---------------------------------------------------------------------------
// The publisher — the second, independent look
// ---------------------------------------------------------------------------

type PublisherFixture = ReturnType<typeof createCodevalancheDesktopUpdateFeedReleaseFixture> & {
  fakeGhPath: string
  fakeGitPath: string
  ghLogPath: string
}

function createPublisherFixture(t: { after(fn: () => void): void }): PublisherFixture {
  const fixture = createCodevalancheDesktopUpdateFeedReleaseFixture()
  t.after(() => fixture.cleanup())
  const fakeGhPath = path.join(fixture.distDir, "fake-gh.mjs")
  const fakeGitPath = path.join(fixture.distDir, "fake-git.mjs")
  const ghLogPath = path.join(fixture.distDir, "gh-calls.ndjson")
  writeFileSync(
    fakeGhPath,
    [
      'import { appendFileSync } from "node:fs"',
      'appendFileSync(process.env.CODEVALANCHE_TEST_GH_LOG, `${JSON.stringify(process.argv.slice(2))}\\n`, "utf8")',
      "",
    ].join("\n"),
    "utf8",
  )
  writeFileSync(fakeGitPath, 'process.stdout.write("")\n', "utf8")
  // The publish step asks for the daily probe of both platforms first; these runs are about what comes after it.
  for (const platform of ["win32", "linux"]) {
    writeFileSync(path.join(fixture.distDir, dailyProbeReceiptFileName(platform)), JSON.stringify({
      schema: "codevalanche.proba-zilnica@1", platforma: platform, commit: FIXTURE_COMMIT, puncteDin: FIXTURE_COMMIT, arboreCurat: true, ok: true,
      puncte: puncteDeProbat(platform).map(({ id }: { id: string }) => ({ id, ok: true })),
    }), "utf8")
  }
  const result = runCodevalancheDesktopUpdateFeedWriter(fixture)
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
  return { ...fixture, fakeGhPath, fakeGitPath, ghLogPath }
}

function runPublisher(fixture: PublisherFixture, extraEnv: Record<string, string> = {}) {
  const env = { ...process.env }
  delete env.CODEVALANCHE_DESKTOP_RELEASE_SIGNER_IDENTITY_PATH
  delete env.CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256
  delete env.CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256
  return spawnSync(process.execPath, ["scripts/publish-codevalanche-desktop-public-release.mjs"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...env,
      CODEVALANCHE_DESKTOP_PUBLISH_ALLOW_DIRTY: "1",
      CODEVALANCHE_DESKTOP_DIST_DIR: fixture.distDir,
      CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH: fixture.manifestPath,
      CODEVALANCHE_DESKTOP_TAURI_BUILD_RECEIPT_PATH: fixture.receiptPath,
      CODEVALANCHE_DESKTOP_UPDATE_FEED_PATH: fixture.feedPath,
      CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO: RELEASE_REPO,
      CODEVALANCHE_DESKTOP_RELEASE_CHANNEL: fixture.channel,
      CODEVALANCHE_DESKTOP_GH_EXECUTABLE: process.execPath,
      CODEVALANCHE_DESKTOP_GH_EXECUTABLE_ARGS: JSON.stringify([fixture.fakeGhPath]),
      CODEVALANCHE_DESKTOP_GIT_EXECUTABLE: process.execPath,
      CODEVALANCHE_DESKTOP_GIT_EXECUTABLE_ARGS: JSON.stringify([fixture.fakeGitPath]),
      CODEVALANCHE_TEST_GH_LOG: fixture.ghLogPath,
      CODEVALANCHE_DESKTOP_PUBLISH_REHEARSAL_SKIP_FEED_TRUST_GATE: "1",
      ...extraEnv,
    },
  })
}

test("an unsigned-channel publish is unchanged: no identity, no stamp, no new refusal", (t) => {
  // The signer step still adds NO refusal for an unstamped feed with no
  // identity. Since CVX-029/SCL-15 (WP-DELIVERY) this fixture's non-dev
  // `stable` promotion is then refused by the production-readiness
  // qualification step, before any GitHub call. The draft → assets → feed →
  // publish order stays pinned on the dev route in
  // codevalanche-desktop-public-release-publish-order.test.mts and
  // codevalanche-desktop-publication-qualification.test.mts.
  const fixture = createPublisherFixture(t)
  const result = runPublisher(fixture, { CODEVALANCHE_DESKTOP_PRODUCTION_READINESS_INDEX_PATH: "" })
  assert.equal(fixture.channel, "stable")
  assert.notEqual(result.status, 0, `${result.stdout}${result.stderr}`)
  assert.doesNotMatch(result.stderr, /feed_signer_identity/u, "the signer step must not refuse an unstamped, identity-less feed")
  assert.match(result.stderr, /publication_readiness_missing/u)
  const calls = existsSync(fixture.ghLogPath) ? readFileSync(fixture.ghLogPath, "utf8").trim().split("\n").filter(Boolean) : []
  assert.deepEqual(calls, [], "an unqualified non-dev promotion makes no GitHub call")
})

test("the publisher refuses every way the stamp and the identity can disagree", (t) => {
  const stampFeed = (fixture: PublisherFixture, identity: Record<string, string> | null) => {
    const feed = JSON.parse(readFileSync(fixture.feedPath, "utf8"))
    writeFileSync(
      fixture.feedPath,
      `${JSON.stringify(stampCodevalancheDesktopUpdateFeedSignerIdentity(feed, identity as never), null, 2)}\n`,
      "utf8",
    )
  }
  const identityEnv = {
    CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256: FIXTURE_SIGNER_IDENTITY.subjectSha256,
    CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256: FIXTURE_SIGNER_IDENTITY.thumbprintSha256,
  }

  // 1. An identity supplied, but the feed was written without one.
  const unstamped = createPublisherFixture(t)
  const missing = runPublisher(unstamped, identityEnv)
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /feed_signer_identity_missing/u)

  // 2. A stamped feed, but nothing to corroborate it against.
  const orphaned = createPublisherFixture(t)
  stampFeed(orphaned, FIXTURE_SIGNER_IDENTITY)
  const uncorroborated = runPublisher(orphaned)
  assert.notEqual(uncorroborated.status, 0)
  assert.match(uncorroborated.stderr, /feed_signer_identity_uncorroborated/u)

  // 3. A stamped feed naming a different signer than the one supplied.
  const crossed = createPublisherFixture(t)
  stampFeed(crossed, {
    subjectSha256: FIXTURE_SIGNER_IDENTITY.thumbprintSha256,
    thumbprintSha256: FIXTURE_SIGNER_IDENTITY.subjectSha256,
  })
  const mismatch = runPublisher(crossed, identityEnv)
  assert.notEqual(mismatch.status, 0)
  assert.match(mismatch.stderr, /feed_signer_identity_mismatch/u)

  // 4. A stamped feed carrying a placeholder is refused on its own shape,
  //    before any comparison.
  const placeholder = createPublisherFixture(t)
  stampFeed(placeholder, { subjectSha256: "d".repeat(64), thumbprintSha256: "e".repeat(64) })
  const refused = runPublisher(placeholder)
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /feed_signer_identity_placeholder/u)

  // 5. The matching pair still refuses, because the fixture installer carries
  //    no signature — the publisher re-probes rather than trusting the feed.
  const agreed = createPublisherFixture(t)
  stampFeed(agreed, FIXTURE_SIGNER_IDENTITY)
  const probed = runPublisher(agreed, identityEnv)
  assert.notEqual(probed.status, 0)
  assert.match(probed.stderr, /feed_signer_installer_(?:unsigned|probe_failed)/u)

  // Nothing above reached an upload.
  for (const fixture of [unstamped, orphaned, crossed, placeholder, agreed]) {
    assert.equal(existsSync(fixture.ghLogPath), false, "a refused publish must not call gh at all")
  }
})

// ---------------------------------------------------------------------------
// The rehearsal
// ---------------------------------------------------------------------------

test("the dry-run rehearsal proves the pinned channel accepts and refuses correctly", async () => {
  // Imported dynamically so this file does not pay for the rehearsal's own
  // module graph unless the case runs.
  const { runCodevalancheTauriUpdateRehearsal, CODEVALANCHE_TAURI_REHEARSAL_PHASES } = await import(
    "../../scripts/codevalanche-tauri-update-rehearsal.mjs"
  )
  assert.ok(CODEVALANCHE_TAURI_REHEARSAL_PHASES.includes("feed-signer"))

  const report = runCodevalancheTauriUpdateRehearsal({ phases: ["feed-signer"] })
  const step = report.steps.find((entry: { phase: string }) => entry.phase === "feed-signer")
  assert.ok(step, "the phase ran")
  assert.equal(step.ok, true, JSON.stringify(step, null, 2))
  assert.equal(step.pinnedAcceptsStamped.outcome, "offered")
  assert.equal(step.pinnedRefusesUnstamped.code, "update_signer_identity_mismatch")
  assert.equal(step.otherPublisherRefused.code, "update_signer_identity_mismatch")
  // The leg that guards the shipped channel: turning the signed path on must
  // not change what an unsigned dev client does with the dev feed.
  assert.equal(step.unsignedClientOnDevFeed.channel, "dev")
  assert.equal(step.unsignedClientOnDevFeed.outcome, "offered")
  assert.deepEqual(step.signerPins, FIXTURE_SIGNER_IDENTITY)
  assert.equal(report.ok, true)
})
