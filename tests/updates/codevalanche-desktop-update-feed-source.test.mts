import assert from "node:assert/strict"
import test from "node:test"

import {
  CodevalancheDesktopUpdateFeedError,
  fetchCodevalancheDesktopUpdateCandidate,
  resolveCodevalancheDesktopUpdateFeedRuntimeConfig,
  selectCodevalancheDesktopUpdateCandidate,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"
import { TEST_FEED_TRUSTED_KEYS, signTestFeed } from "../_helpers/codevalancheDesktopUpdateFeedSigningFixture.mts"

const SHA512 = `${"A".repeat(86)}==`
const COMMIT = "0123456789abcdef0123456789abcdef01234567"
const SIGNER = {
  subjectSha256: "a".repeat(64),
  thumbprintSha256: "b".repeat(64),
}

function feed(overrides: Record<string, unknown> = {}) {
  return {
    version: "0.2.0",
    commit: COMMIT,
    channel: "stable",
    downloadUrl: "https://updates.example.test/Codevalanche-Setup-0.2.0.exe",
    fileName: "Codevalanche Setup 0.2.0.exe",
    sizeBytes: 1024,
    sha512: SHA512,
    autoUpdateReady: true,
    rolloutStage: "general" as const,
    signerSubjectSha256: SIGNER.subjectSha256,
    signerThumbprintSha256: SIGNER.thumbprintSha256,
    ...overrides,
  }
}

function refusalCode(fn: () => unknown): string | undefined {
  try { fn() } catch (error) {
    assert.ok(error instanceof CodevalancheDesktopUpdateFeedError)
    return error.code
  }
  return undefined
}

test("the delivery candidate retains the exact feed channel and commit", () => {
  const candidate = selectCodevalancheDesktopUpdateCandidate({
    feed: feed(),
    currentVersion: "0.1.99",
    cohort: "general",
    expectedChannel: "stable",
    signerPins: SIGNER,
  })
  assert.equal(candidate?.channel, "stable")
  assert.equal(candidate?.commit, COMMIT)
})

test("wrong hash, size, channel, commit, and signer fail at the feed door", () => {
  for (const [label, patch, expected] of [
    ["hash", { sha512: `${"B".repeat(85)}==` }, "update_feed_invalid"],
    ["size", { sizeBytes: 0 }, "update_feed_invalid"],
    ["channel", { channel: "nightly" }, "update_feed_invalid"],
    ["commit", { commit: "not-a-git-object" }, "update_feed_invalid"],
    ["signer", { signerSubjectSha256: "c".repeat(64) }, "update_signer_identity_mismatch"],
  ] as const) {
    const code = refusalCode(() => selectCodevalancheDesktopUpdateCandidate({
      feed: feed(patch),
      currentVersion: "0.1.99",
      cohort: "general",
      expectedChannel: "stable",
      signerPins: SIGNER,
    }))
    assert.equal(code, expected, label)
  }
})

test("a valid artifact on the wrong authorized channel is refused", () => {
  const code = refusalCode(() => selectCodevalancheDesktopUpdateCandidate({
    feed: feed({ channel: "beta" }),
    currentVersion: "0.1.99",
    cohort: "general",
    expectedChannel: "stable",
    signerPins: SIGNER,
  }))
  assert.equal(code, "update_channel_mismatch")
})

test("runtime authority derives the hosted channel and refuses an invalid explicit override", () => {
  const feedUrl = "https://github.com/Radovar-com/codevalanche-desktop-releases/releases/latest/download/codevalanche-desktop-update-feed-stable.json"
  assert.deepEqual(resolveCodevalancheDesktopUpdateFeedRuntimeConfig({
    CODEVALANCHE_DESKTOP_UPDATE_FEED_URL: feedUrl,
    CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256: SIGNER.subjectSha256,
    CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256: SIGNER.thumbprintSha256,
  }), {
    feedUrl,
    cohort: "general",
    expectedChannel: "stable",
    signerPins: SIGNER,
  })
  assert.equal(resolveCodevalancheDesktopUpdateFeedRuntimeConfig({
    CODEVALANCHE_DESKTOP_UPDATE_FEED_URL: feedUrl,
    CODEVALANCHE_DESKTOP_UPDATE_CHANNEL: "nightly",
    CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256: SIGNER.subjectSha256,
    CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256: SIGNER.thumbprintSha256,
  }), null)
})

test("public feed authority requires exact canonical embedded publisher pins", () => {
  const feedUrl = "https://updates.example.test/stable.json"
  // Owner, 19 Oct 2026: with no code-signing certificate yet, a stable build
  // with NO pins follows the signed stable feed unpinned (was: null). Present
  // but malformed pins still disable updates.
  const unpinned = resolveCodevalancheDesktopUpdateFeedRuntimeConfig({ CODEVALANCHE_DESKTOP_UPDATE_FEED_URL: feedUrl })
  assert.equal(unpinned?.signerPins, null)
  assert.equal(unpinned?.expectedChannel, "stable")
  for (const env of [
    {
      CODEVALANCHE_DESKTOP_UPDATE_FEED_URL: feedUrl,
      CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256: SIGNER.subjectSha256.toUpperCase(),
      CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256: SIGNER.thumbprintSha256,
    },
    {
      CODEVALANCHE_DESKTOP_UPDATE_FEED_URL: feedUrl,
      CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256: ` ${SIGNER.subjectSha256}`,
      CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256: SIGNER.thumbprintSha256,
    },
  ]) assert.equal(resolveCodevalancheDesktopUpdateFeedRuntimeConfig(env), null)
})

test("an unpinned stable client follows only its own signed stable feed", () => {
  const select = (channel: string, expectedChannel: "stable" | "dev" | "beta") => selectCodevalancheDesktopUpdateCandidate({
    feed: feed({ channel }), currentVersion: "0.1.99", cohort: "general", expectedChannel, signerPins: null,
  })
  assert.equal(select("stable", "stable")?.signerPins, null)
  assert.equal(refusalCode(() => select("dev", "stable")), "update_channel_mismatch")
  assert.equal(refusalCode(() => select("stable", "dev")), "update_channel_mismatch")
  assert.equal(refusalCode(() => select("beta", "beta")), "update_publisher_pins_required")
})

test("candidate selection never accepts missing or noncanonical publisher authority", () => {
  assert.equal(
    refusalCode(() => selectCodevalancheDesktopUpdateCandidate({
      feed: feed(), currentVersion: "0.1.99", cohort: "general",
    })),
    "update_publisher_pins_required",
  )
  assert.equal(
    refusalCode(() => selectCodevalancheDesktopUpdateCandidate({
      feed: feed(), currentVersion: "0.1.99", cohort: "general",
      signerPins: { ...SIGNER, subjectSha256: SIGNER.subjectSha256.toUpperCase() },
    })),
    "update_publisher_pins_invalid",
  )
})

test("a corrupt JSON feed is a typed refusal and never a candidate", async () => {
  await assert.rejects(
    fetchCodevalancheDesktopUpdateCandidate({
      feedUrl: "https://updates.example.test/stable.json",
      currentVersion: "0.1.99",
      expectedChannel: "stable",
      cohort: "general",
      signerPins: SIGNER,
      feedFetch: async () => new Response("{broken", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    }),
    (error: unknown) => error instanceof CodevalancheDesktopUpdateFeedError
      && error.code === "update_feed_invalid",
  )
})

test("a canonical hosted feed survives parsing with its release identity intact", async () => {
  const candidate = await fetchCodevalancheDesktopUpdateCandidate({
    feedUrl: "https://updates.example.test/stable.json",
    currentVersion: "0.1.99",
    expectedChannel: "stable",
    cohort: "general",
    signerPins: SIGNER,
    trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
    feedFetch: async () => Response.json(signTestFeed({
      version: "0.2.0",
      commit: COMMIT,
      channel: "stable",
      autoUpdateReady: true,
      rolloutStage: "general",
      signerSubjectSha256: SIGNER.subjectSha256,
      signerThumbprintSha256: SIGNER.thumbprintSha256,
      installer: {
        url: "https://updates.example.test/Codevalanche-Setup-0.2.0.exe",
        fileName: "Codevalanche Setup 0.2.0.exe",
        sizeBytes: 1024,
        sha512: SHA512,
      },
    })),
  })
  assert.equal(candidate?.channel, "stable")
  assert.equal(candidate?.commit, COMMIT)
})

test("feed parsing cannot sanitize a malformed commit into an admitted Git identity", async () => {
  await assert.rejects(
    fetchCodevalancheDesktopUpdateCandidate({
      feedUrl: "https://updates.example.test/stable.json",
      currentVersion: "0.1.99",
      expectedChannel: "stable",
      cohort: "general",
      signerPins: SIGNER,
      trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
      feedFetch: async () => Response.json(signTestFeed({
        version: "0.2.0",
        commit: "0123456!!!",
        channel: "stable",
        autoUpdateReady: true,
        rolloutStage: "general",
        signerSubjectSha256: SIGNER.subjectSha256,
        signerThumbprintSha256: SIGNER.thumbprintSha256,
        installer: {
          url: "https://updates.example.test/Codevalanche-Setup-0.2.0.exe",
          fileName: "Codevalanche Setup 0.2.0.exe",
          sizeBytes: 1024,
          sha512: SHA512,
        },
      })),
    }),
    (error: unknown) => error instanceof CodevalancheDesktopUpdateFeedError
      && error.code === "update_feed_invalid",
  )
})
