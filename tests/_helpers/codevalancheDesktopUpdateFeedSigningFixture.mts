// Throwaway Ed25519 keys for update-feed signature tests. Generated per process,
// never written anywhere, never a production key. Tests hand the public half to
// the feed reader through its test-only `trustedFeedKeys` input.
import crypto from "node:crypto"

import { signCodevalancheDesktopUpdateFeed } from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts"

function throwawayPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519")
  return { privateKey, publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString() }
}

export const TEST_FEED_KEY = throwawayPair()
export const OTHER_FEED_KEY = throwawayPair()
export const TEST_FEED_TRUSTED_KEYS: readonly string[] = Object.freeze([TEST_FEED_KEY.publicKeyPem])

export function signTestFeed<T extends Record<string, unknown>>(feed: T, key = TEST_FEED_KEY): Record<string, unknown> {
  return signCodevalancheDesktopUpdateFeed(feed, key.privateKey)
}
