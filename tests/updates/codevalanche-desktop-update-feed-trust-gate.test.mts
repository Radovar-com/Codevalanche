// S2-UPDATE review B1: an empty or malformed compiled update-feed trust list
// must never reach users silently. Throwaway keys only.

import assert from "node:assert/strict"
import crypto from "node:crypto"
import test from "node:test"

import {
  CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS,
  inspectCodevalancheDesktopUpdateFeedTrust,
  signCodevalancheDesktopUpdateFeed,
  verifyCodevalancheDesktopUpdateFeedSignature,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts"
import {
  assertCodevalancheDesktopUpdateFeedPublicationTrust,
  describeCodevalancheDesktopUpdateFeedTrustForLocalBuild,
} from "../../scripts/release/update-feed-trust-gate.mjs"
import { signCodevalancheDesktopUpdateFeedDocument } from "../../scripts/sign-codevalanche-desktop-update-feed.mjs"
import { TEST_FEED_KEY, TEST_FEED_TRUSTED_KEYS } from "../_helpers/codevalancheDesktopUpdateFeedSigningFixture.mts"

const MALFORMED_PEM = "-----BEGIN PUBLIC KEY-----\nnot-a-key\n-----END PUBLIC KEY-----\n"
const RSA_PEM = crypto.generateKeyPairSync("rsa", { modulusLength: 1024 }).publicKey.export({ type: "spki", format: "pem" }).toString()
const OTHER_KEY = crypto.generateKeyPairSync("ed25519")
const feed = { appName: "Codevalanche", version: "0.2.9500", channel: "dev", rolloutStage: "general" }

test("the compiled trust list is checked by the gate as it is shipped (today: empty, so publication is refused)", () => {
  if (CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS.length === 0) {
    assert.throws(() => assertCodevalancheDesktopUpdateFeedPublicationTrust(), /update_feed_trust_empty/u)
    assert.match(String(describeCodevalancheDesktopUpdateFeedTrustForLocalBuild()), /WARNING[\s\S]*update_feed_trust_empty[\s\S]*NEVER update itself/u)
  } else {
    assert.equal(inspectCodevalancheDesktopUpdateFeedTrust().malformed.length, 0, "a compiled entry is not an Ed25519 SPKI PEM")
    assert.equal(assertCodevalancheDesktopUpdateFeedPublicationTrust(), null)
  }
})

test("the gate refuses an empty list and names every malformed entry loudly", () => {
  assert.throws(() => assertCodevalancheDesktopUpdateFeedPublicationTrust({ trustedPublicKeyPems: [] }), /update_feed_trust_empty/u)
  assert.throws(
    () => assertCodevalancheDesktopUpdateFeedPublicationTrust({ trustedPublicKeyPems: [TEST_FEED_TRUSTED_KEYS[0], MALFORMED_PEM, RSA_PEM] }),
    /update_feed_trust_malformed: .*entries #1, #2/u,
  )
  assert.deepEqual(inspectCodevalancheDesktopUpdateFeedTrust([MALFORMED_PEM, TEST_FEED_TRUSTED_KEYS[0]]).malformed, [0])
  assert.equal(describeCodevalancheDesktopUpdateFeedTrustForLocalBuild(TEST_FEED_TRUSTED_KEYS), null)
  assert.match(String(describeCodevalancheDesktopUpdateFeedTrustForLocalBuild([MALFORMED_PEM])), /update_feed_trust_malformed/u)
})

test("a malformed compiled entry is not filtered silently: the client fails closed even next to a valid key", () => {
  const signed = signCodevalancheDesktopUpdateFeed(feed, TEST_FEED_KEY.privateKey)
  assert.equal(verifyCodevalancheDesktopUpdateFeedSignature(signed, TEST_FEED_TRUSTED_KEYS).ok, true)
  const result = verifyCodevalancheDesktopUpdateFeedSignature(signed, [...TEST_FEED_TRUSTED_KEYS, MALFORMED_PEM])
  assert.deepEqual(result, { ok: false, code: "update_feed_trust_not_configured" })
})

test("publication refuses a feed not signed by a compiled key and accepts one that is", () => {
  const signedByOther = signCodevalancheDesktopUpdateFeed(feed, OTHER_KEY.privateKey)
  assert.throws(
    () => assertCodevalancheDesktopUpdateFeedPublicationTrust({ trustedPublicKeyPems: TEST_FEED_TRUSTED_KEYS, feed: signedByOther }),
    /update_feed_publication_key_not_compiled/u,
  )
  assert.throws(
    () => assertCodevalancheDesktopUpdateFeedPublicationTrust({ trustedPublicKeyPems: TEST_FEED_TRUSTED_KEYS, feed }),
    /update_feed_publication_key_not_compiled/u,
  )
  const signed = signCodevalancheDesktopUpdateFeed(feed, TEST_FEED_KEY.privateKey)
  assert.match(String(assertCodevalancheDesktopUpdateFeedPublicationTrust({ trustedPublicKeyPems: TEST_FEED_TRUSTED_KEYS, feed: signed })), /^ed25519-[0-9a-f]{16}$/u)
})

test("the signer names an empty or malformed compiled list instead of a generic refusal", () => {
  const privateKeyPem = TEST_FEED_KEY.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  assert.throws(
    () => signCodevalancheDesktopUpdateFeedDocument({ feed, privateKeyPem, trustedPublicKeyPems: [] }),
    /update_feed_sign_key_not_trusted: update_feed_trust_empty/u,
  )
  assert.throws(
    () => signCodevalancheDesktopUpdateFeedDocument({ feed, privateKeyPem, trustedPublicKeyPems: [...TEST_FEED_TRUSTED_KEYS, MALFORMED_PEM] }),
    /update_feed_sign_key_not_trusted: update_feed_trust_malformed/u,
  )
})
