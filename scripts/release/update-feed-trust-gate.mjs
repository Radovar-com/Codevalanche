// S2-UPDATE review B1: the compiled update-feed trust list must never reach
// users empty or broken without someone deciding so out loud.
//
// The app verifies every update feed against the Ed25519 public keys compiled
// into lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts. That list cannot
// change after installation, so a build shipped with an EMPTY list (or with an
// entry that does not parse as an Ed25519 SPKI PEM) refuses every feed forever
// and its users can only recover by reinstalling by hand.
//
//   * publication paths (the public publisher, the feed signer, a --publish
//     build) call assertCodevalancheDesktopUpdateFeedPublicationTrust and are
//     REFUSED when the list is empty, holds a malformed entry, or does not
//     contain the key the published feed is signed with;
//   * a local (owner-fast) build that publishes nothing may proceed, but prints
//     describeCodevalancheDesktopUpdateFeedTrustForLocalBuild's loud warning.

import {
  CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS,
  inspectCodevalancheDesktopUpdateFeedTrust,
  verifyCodevalancheDesktopUpdateFeedSignature,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts"

const TRUST_SOURCE = "lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS"

function trustProblem(trustedPublicKeyPems) {
  if (!Array.isArray(trustedPublicKeyPems) || trustedPublicKeyPems.length === 0) {
    return `update_feed_trust_empty: ${TRUST_SOURCE} is empty; every client built from this commit would refuse every update feed forever`
  }
  const { malformed } = inspectCodevalancheDesktopUpdateFeedTrust(trustedPublicKeyPems)
  if (malformed.length > 0) {
    return `update_feed_trust_malformed: ${TRUST_SOURCE} entr${malformed.length === 1 ? "y" : "ies"} #${malformed.join(", #")}`
      + " not an Ed25519 SPKI public-key PEM; every client built from this commit would refuse every update feed"
  }
  return null
}

/**
 * Throws unless the trust list is usable AND (when a feed is given) the feed is
 * signed by one of its keys. Returns the signing key id of the feed, if any.
 */
export function assertCodevalancheDesktopUpdateFeedPublicationTrust({
  trustedPublicKeyPems = CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS,
  feed,
} = {}) {
  const problem = trustProblem(trustedPublicKeyPems)
  if (problem) throw new Error(problem)
  if (feed === undefined) return null
  const verified = verifyCodevalancheDesktopUpdateFeedSignature(feed, trustedPublicKeyPems)
  if (!verified.ok) {
    throw new Error(
      `update_feed_publication_key_not_compiled: the feed is not signed by a key in ${TRUST_SOURCE} (${verified.code});`
      + " every client would refuse it — sign it with scripts/sign-codevalanche-desktop-update-feed.mjs and the compiled key",
    )
  }
  return verified.keyId
}

/** The loud warning a local, non-publishing build prints; null when the trust list is usable. */
export function describeCodevalancheDesktopUpdateFeedTrustForLocalBuild(
  trustedPublicKeyPems = CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS,
) {
  const problem = trustProblem(trustedPublicKeyPems)
  if (!problem) return null
  const bar = "!".repeat(78)
  return [
    bar,
    "WARNING: LOCAL BUILD WITH AN UNUSABLE UPDATE-FEED TRUST LIST",
    problem,
    "This build can NEVER update itself. Do not hand it to users; publication paths refuse it.",
    bar,
  ].join("\n")
}
