// S2-UPDATE: the publisher-side feed signer. Throwaway keys only.

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { signCodevalancheDesktopUpdateFeedDocument } from "../../scripts/sign-codevalanche-desktop-update-feed.mjs"
import { verifyCodevalancheDesktopUpdateFeedSignature } from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts"
import {
  CodevalancheDesktopUpdateFeedError,
  fetchCodevalancheDesktopUpdateCandidate,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"
import { TEST_FEED_KEY, TEST_FEED_TRUSTED_KEYS } from "../_helpers/codevalancheDesktopUpdateFeedSigningFixture.mts"

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
const PRIVATE_PEM = TEST_FEED_KEY.privateKey.export({ type: "pkcs8", format: "pem" }).toString()

const writtenFeed = {
  appName: "Codevalanche",
  version: "0.2.9500-dev-abc",
  commit: "0123456789abcdef0123456789abcdef01234567",
  channel: "dev",
  generatedAt: "2026-10-15T00:00:00.000Z",
  updateSource: "public-github-releases",
  releasesUrl: "https://github.com/Radovar-com/codevalanche-desktop-releases/releases",
  autoUpdateReady: true,
  rolloutStage: "general",
  installer: {
    url: "https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/v0.2.9500-dev-abc/Setup.exe",
    fileName: "Setup.exe",
    sizeBytes: 1024,
    sha512: `${"A".repeat(86)}==`,
  },
}

function sign(options: Record<string, unknown> = {}) {
  return signCodevalancheDesktopUpdateFeedDocument({
    feed: writtenFeed,
    privateKeyPem: PRIVATE_PEM,
    trustedPublicKeyPems: TEST_FEED_TRUSTED_KEYS,
    ...options,
  }) as Record<string, unknown>
}

function candidate(document: unknown, cohort: "canary" | "staged" | "general", currentVersion = "0.2.9426-dev-old") {
  return fetchCodevalancheDesktopUpdateCandidate({
    feedUrl: "https://example.test/codevalanche-desktop-update-feed-dev.json",
    currentVersion,
    expectedChannel: "dev",
    cohort,
    signerPins: null,
    feedFetch: async () => Response.json(document),
    trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
  })
}

// Wave 6 item 2 (owner, 16 Oct 2026): the DEFAULT is everyone, immediately. A
// freshly signed feed keeps the stage it was written with ("general"); the
// canary stage is used only when it is asked for explicitly.
test("a freshly signed feed keeps its written stage and reaches every cohort", async () => {
  const signed = sign()
  assert.equal(signed.rolloutStage, "general")
  assert.equal(verifyCodevalancheDesktopUpdateFeedSignature(signed, TEST_FEED_TRUSTED_KEYS).ok, true)
  for (const cohort of ["canary", "staged", "general"] as const) {
    assert.equal((await candidate(signed, cohort))?.version, "0.2.9500-dev-abc", cohort)
  }
  // A written feed without a valid stage is signed for everyone too.
  const { rolloutStage: _stage, ...unstaged } = writtenFeed
  const signedUnstaged = signCodevalancheDesktopUpdateFeedDocument({ feed: unstaged, privateKeyPem: PRIVATE_PEM, trustedPublicKeyPems: TEST_FEED_TRUSTED_KEYS }) as Record<string, unknown>
  assert.equal(signedUnstaged.rolloutStage, "general")
})

test("an explicitly canary-signed feed reaches the canary cohort only", async () => {
  const signed = sign({ rolloutStage: "canary" })
  assert.equal(signed.rolloutStage, "canary")
  assert.equal(verifyCodevalancheDesktopUpdateFeedSignature(signed, TEST_FEED_TRUSTED_KEYS).ok, true)
  assert.equal((await candidate(signed, "canary"))?.version, "0.2.9500-dev-abc")
  await assert.rejects(
    candidate(signed, "general"),
    (error: unknown) => error instanceof CodevalancheDesktopUpdateFeedError && error.code === "update_rollout_not_eligible",
  )
  assert.equal((await candidate(sign({ rolloutStage: "general" }), "general"))?.rolloutStage, "general")
})

test("--halt signs the kill switch; re-signing without it lifts the halt", async () => {
  const halted = sign({ halt: true, rolloutStage: "canary" })
  assert.equal(halted.updatesHalted, true)
  await assert.rejects(
    candidate(halted, "canary"),
    (error: unknown) => error instanceof CodevalancheDesktopUpdateFeedError && error.code === "update_halted_by_publisher",
  )
  const resumed = signCodevalancheDesktopUpdateFeedDocument({
    feed: halted,
    privateKeyPem: PRIVATE_PEM,
    trustedPublicKeyPems: TEST_FEED_TRUSTED_KEYS,
  }) as Record<string, unknown>
  assert.equal("updatesHalted" in resumed, false)
  assert.equal((await candidate(resumed, "canary"))?.version, "0.2.9500-dev-abc")
})

test("--minimum-version makes older clients' update required even outside the canary cohort", async () => {
  const signed = sign({ minimumVersion: "0.2.9450", rolloutStage: "canary" })
  assert.equal(signed.rolloutStage, "canary")
  assert.equal((await candidate(signed, "general"))?.updateRequired, true)
  assert.throws(() => sign({ minimumVersion: "soon" }), /minimum_version_invalid/u)
  assert.throws(() => sign({ rolloutStage: "everyone" }), /rollout_stage_invalid/u)
})

test("L1: --minimum-version above the release the feed offers is refused; equal is allowed", async () => {
  assert.throws(() => sign({ minimumVersion: "0.2.9600" }), /update_feed_sign_minimum_version_above_release/u)
  assert.throws(() => sign({ minimumVersion: "1.0.0" }), /update_feed_sign_minimum_version_above_release/u)
  const equal = sign({ minimumVersion: "0.2.9500-dev-abc" })
  assert.equal(equal.minimumVersion, "0.2.9500-dev-abc")
  assert.equal((await candidate(equal, "general"))?.updateRequired, true)
})

test("M2: every signature carries a fresh, signed issuedAt; a malformed one is refused", () => {
  const before = Date.now()
  const signed = sign()
  assert.equal(typeof signed.issuedAt, "string")
  assert.ok(Date.parse(String(signed.issuedAt)) >= before - 1000)
  const fixed = sign({ issuedAt: "2026-10-15T18:00:00.000Z" })
  assert.equal(fixed.issuedAt, "2026-10-15T18:00:00.000Z")
  const verified = verifyCodevalancheDesktopUpdateFeedSignature(fixed, TEST_FEED_TRUSTED_KEYS)
  assert.equal(verified.ok && verified.body.issuedAt, "2026-10-15T18:00:00.000Z")
  const resigned = signCodevalancheDesktopUpdateFeedDocument({ feed: fixed, privateKeyPem: PRIVATE_PEM, trustedPublicKeyPems: TEST_FEED_TRUSTED_KEYS, halt: true, issuedAt: "2026-10-15T19:00:00.000Z" }) as Record<string, unknown>
  assert.equal(resigned.issuedAt, "2026-10-15T19:00:00.000Z")
  assert.throws(() => sign({ issuedAt: "yesterday" }), /update_feed_sign_issued_at_invalid/u)
})

test("a key the app does not trust is refused at signing time", () => {
  assert.throws(
    () => signCodevalancheDesktopUpdateFeedDocument({ feed: writtenFeed, privateKeyPem: PRIVATE_PEM, trustedPublicKeyPems: [] }),
    /update_feed_sign_key_not_trusted/u,
  )
})

test("the CLI signs a feed file in place", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cv-feed-sign-"))
  try {
    const feedPath = path.join(dir, "codevalanche-desktop-update-feed-dev.json")
    const keyPath = path.join(dir, "throwaway.pem")
    writeFileSync(feedPath, `${JSON.stringify(writtenFeed, null, 2)}\n`)
    writeFileSync(keyPath, PRIVATE_PEM)
    const result = spawnSync(process.execPath, [
      "--experimental-strip-types",
      path.join(repoRoot, "scripts", "sign-codevalanche-desktop-update-feed.mjs"),
      "--feed", feedPath, "--key", keyPath, "--no-trust-check",
    ], { encoding: "utf8", cwd: repoRoot })
    assert.equal(result.status, 0, result.stderr)
    const signed = JSON.parse(readFileSync(feedPath, "utf8"))
    // Wave 6 item 2: the default is everyone, immediately.
    assert.equal(signed.rolloutStage, "general")
    assert.equal("rollout" in signed, false)
    assert.match(result.stdout, /everyone now/u)
    assert.equal(verifyCodevalancheDesktopUpdateFeedSignature(signed, TEST_FEED_TRUSTED_KEYS).ok, true)
    // Only when asked: a stage and a percentage with a schedule.
    const gradual = spawnSync(process.execPath, [
      "--experimental-strip-types",
      path.join(repoRoot, "scripts", "sign-codevalanche-desktop-update-feed.mjs"),
      "--feed", feedPath, "--key", keyPath, "--no-trust-check",
      "--rollout-stage", "canary",
      "--rollout-percent", "10", "--rollout-schedule", "2026-10-17T08:00:00Z=50,2026-10-18T08:00:00Z=100",
    ], { encoding: "utf8", cwd: repoRoot })
    assert.equal(gradual.status, 0, gradual.stderr)
    const gradualFeed = JSON.parse(readFileSync(feedPath, "utf8"))
    assert.equal(gradualFeed.rolloutStage, "canary")
    assert.deepEqual(gradualFeed.rollout, { percent: 10, schedule: [{ at: "2026-10-17T08:00:00Z", percent: 50 }, { at: "2026-10-18T08:00:00Z", percent: 100 }] })
    assert.equal(verifyCodevalancheDesktopUpdateFeedSignature(gradualFeed, TEST_FEED_TRUSTED_KEYS).ok, true)
    const refused = spawnSync(process.execPath, [
      "--experimental-strip-types",
      path.join(repoRoot, "scripts", "sign-codevalanche-desktop-update-feed.mjs"),
      "--feed", feedPath, "--key", keyPath, "--no-trust-check", "--rollout-percent", "150",
    ], { encoding: "utf8", cwd: repoRoot })
    assert.notEqual(refused.status, 0)
    assert.deepEqual(JSON.parse(readFileSync(feedPath, "utf8")), gradualFeed, "a refused re-sign leaves the file untouched")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
