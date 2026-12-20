// S2-UPDATE: the update feed is itself signed (Ed25519) and verified against
// keys compiled into the app; the signed body carries a remote kill switch and
// a minimum version that the client honours. Keys here are throwaway.

import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS,
  verifyCodevalancheDesktopUpdateFeedSignature,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts"
import {
  CodevalancheDesktopUpdateFeedError,
  createCodevalancheDesktopUpdateStatusFeedReader,
  fetchCodevalancheDesktopUpdateCandidate,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"
import { parseCodevalancheDesktopUpdateFeed } from "../../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"
import {
  OTHER_FEED_KEY,
  TEST_FEED_TRUSTED_KEYS,
  signTestFeed,
} from "../_helpers/codevalancheDesktopUpdateFeedSigningFixture.mts"

const SHA512 = `${"A".repeat(86)}==`
const COMMIT = "0123456789abcdef0123456789abcdef01234567"
const FEED_URL = "https://updates.example.test/codevalanche-desktop-update-feed-dev.json"

function devFeed(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    appName: "Codevalanche",
    version: "0.2.9500-dev-abc",
    commit: COMMIT,
    channel: "dev",
    generatedAt: "2026-10-15T00:00:00.000Z",
    updateSource: "public-github-releases",
    releasesUrl: "https://updates.example.test/releases",
    autoUpdateReady: true,
    rolloutStage: "general",
    installer: {
      url: "https://updates.example.test/Codevalanche-Setup.exe",
      fileName: "Codevalanche-Setup.exe",
      sizeBytes: 1024,
      sha512: SHA512,
    },
    ...overrides,
  }
}

function serve(document: unknown) {
  return async () => Response.json(document)
}

function candidate(document: unknown, extra: Record<string, unknown> = {}) {
  return fetchCodevalancheDesktopUpdateCandidate({
    feedUrl: FEED_URL,
    currentVersion: "0.2.9426-dev-old",
    expectedChannel: "dev",
    cohort: "general",
    signerPins: null,
    feedFetch: serve(document),
    trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
    ...extra,
  } as Parameters<typeof fetchCodevalancheDesktopUpdateCandidate>[0])
}

function refusedWith(code: string) {
  return (error: unknown) => error instanceof CodevalancheDesktopUpdateFeedError && error.code === code
}

test("a feed signed by a trusted key yields the candidate", async () => {
  const selected = await candidate(signTestFeed(devFeed()))
  assert.equal(selected?.version, "0.2.9500-dev-abc")
  assert.equal(selected?.sha512, SHA512)
  assert.equal(selected?.updateRequired, undefined)
})

test("an unsigned feed is refused before any field is believed", async () => {
  await assert.rejects(candidate(devFeed()), refusedWith("update_feed_unsigned"))
})

test("a feed changed after signing is refused (installer URL, digest, rollout, kill switch)", async () => {
  for (const patch of [
    { installer: { url: "https://evil.example.test/x.exe", fileName: "x.exe", sizeBytes: 1024, sha512: SHA512 } },
    { version: "9.9.9" },
    { rolloutStage: "canary" },
    { updatesHalted: false },
    { minimumVersion: "0.0.1" },
  ]) {
    const tampered = { ...signTestFeed(devFeed()), ...patch }
    await assert.rejects(candidate(tampered), refusedWith("update_feed_signature_invalid"), JSON.stringify(patch))
  }
})

test("a feed signed by an untrusted key is refused", async () => {
  await assert.rejects(
    candidate(signTestFeed(devFeed(), OTHER_FEED_KEY)),
    refusedWith("update_feed_signature_invalid"),
  )
})

test("a malformed signature envelope is refused", async () => {
  const signed = signTestFeed(devFeed()) as { feedSignature: Record<string, unknown> }
  for (const feedSignature of [
    null,
    "abc",
    { ...signed.feedSignature, extra: 1 },
    { ...signed.feedSignature, schema: "other@1" },
    { ...signed.feedSignature, signature: "AAAA" },
  ]) {
    await assert.rejects(
      candidate({ ...signed, feedSignature }),
      refusedWith("update_feed_signature_invalid"),
      JSON.stringify(feedSignature),
    )
  }
})

test("an empty trust list trusts nothing (fail closed when no key is compiled in)", async () => {
  await assert.rejects(
    candidate(signTestFeed(devFeed()), { trustedFeedKeys: [] }),
    refusedWith("update_feed_trust_not_configured"),
  )
  assert.equal(verifyCodevalancheDesktopUpdateFeedSignature(signTestFeed(devFeed()), []).ok, false)
  // The compiled list only ever holds Ed25519 public keys; a malformed entry
  // must not count as trust.
  for (const pem of CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS) {
    assert.match(pem, /-----BEGIN PUBLIC KEY-----/u)
  }
  assert.equal(verifyCodevalancheDesktopUpdateFeedSignature(signTestFeed(devFeed()), ["not a key"]).ok, false)
})

test("production readers default to the compiled trust, never to an unsigned pass", async () => {
  const compiled = verifyCodevalancheDesktopUpdateFeedSignature(devFeed())
  assert.equal(compiled.ok, false)
  await assert.rejects(
    fetchCodevalancheDesktopUpdateCandidate({
      feedUrl: FEED_URL,
      currentVersion: "0.2.9426-dev-old",
      expectedChannel: "dev",
      cohort: "general",
      signerPins: null,
      feedFetch: serve(devFeed()),
    }),
    (error: unknown) => error instanceof CodevalancheDesktopUpdateFeedError
      && ["update_feed_unsigned", "update_feed_trust_not_configured"].includes(error.code),
  )
})

test("the signed kill switch halts delivery and hides the release from the badge", async () => {
  const halted = signTestFeed(devFeed({ updatesHalted: true }))
  await assert.rejects(candidate(halted), refusedWith("update_halted_by_publisher"))
  const read = createCodevalancheDesktopUpdateStatusFeedReader({
    feedFetch: serve(halted),
    trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
  })
  assert.equal(await read(FEED_URL), null)
  await assert.rejects(
    candidate(signTestFeed(devFeed({ updatesHalted: "yes" }))),
    refusedWith("update_feed_invalid"),
  )
})

test("a client below the signed minimum version must update and skips cohort gating", async () => {
  const canaryOnly = devFeed({ rolloutStage: "canary", minimumVersion: "0.2.9450" })
  const required = await candidate(signTestFeed(canaryOnly))
  assert.equal(required?.updateRequired, true)
  assert.equal(required?.version, "0.2.9500-dev-abc")
  // At or above the floor, the cohort rule applies again.
  await assert.rejects(
    candidate(signTestFeed(canaryOnly), { currentVersion: "0.2.9460-dev-x" }),
    refusedWith("update_rollout_not_eligible"),
  )
  await assert.rejects(
    candidate(signTestFeed(devFeed({ minimumVersion: "latest" }))),
    refusedWith("update_feed_invalid"),
  )
})

test("first rollout: a canary-stage signed feed reaches the canary cohort only", async () => {
  const canary = signTestFeed(devFeed({ rolloutStage: "canary" }))
  assert.equal((await candidate(canary, { cohort: "canary" }))?.rolloutStage, "canary")
  await assert.rejects(candidate(canary, { cohort: "general" }), refusedWith("update_rollout_not_eligible"))
})

test("the badge reader returns only verified feed bodies", async () => {
  const signedRead = createCodevalancheDesktopUpdateStatusFeedReader({
    feedFetch: serve(signTestFeed(devFeed())),
    trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
  })
  const body = await signedRead(FEED_URL) as Record<string, unknown>
  assert.equal(body.version, "0.2.9500-dev-abc")
  assert.equal("feedSignature" in body, false)
  const unsignedRead = createCodevalancheDesktopUpdateStatusFeedReader({
    feedFetch: serve(devFeed()),
    trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
  })
  assert.equal(await unsignedRead(FEED_URL), null)
})

test("a signed feed still parses for installed 0.2.9426 clients (extra fields are ignored)", () => {
  const parsed = parseCodevalancheDesktopUpdateFeed(signTestFeed(devFeed({ minimumVersion: "0.2.9450" })))
  assert.equal(parsed.ok, true)
  assert.equal(parsed.ok && parsed.feed.version, "0.2.9500-dev-abc")
  assert.equal(parsed.ok && parsed.feed.sha512, SHA512)
})
