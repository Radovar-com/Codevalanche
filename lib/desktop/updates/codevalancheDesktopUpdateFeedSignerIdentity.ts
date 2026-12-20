// The signer identity a published update feed carries — the one missing link in
// the pinned-channel chain.
//
// The chain, end to end:
//
//   shell (compile-time option_env!) -> trusted_signer_pins            [Rust]
//        -> CODEVALANCHE_DESKTOP_RELEASE_SIGNER_{SUBJECT,THUMBPRINT}_SHA256
//        -> resolveCodevalancheDesktopUpdateFeedRuntimeConfig().signerPins
//        -> selectCodevalancheDesktopUpdateCandidate compares those pins
//           against feed.signerSubjectSha256 / feed.signerThumbprintSha256
//        -> candidate.signerPins -> download.json `signerPins`
//        -> resolve_staged_installer -> build_verification_job, which refuses
//           unless the staged pins EQUAL the shell's trusted pins
//        -> the native updater-verification satellite checks the installer's
//           real Authenticode leaf against `signerPolicy: pinned-sha256`.
//
// Every link existed except one: no producer ever wrote the two feed fields, so
// a PINNED client refused every feed this pipeline could build with
// `update_signer_identity_mismatch` (recorded as a gap in
// WORKER3-COMPLEMENT-31-20260903.md §5.2). This module is that link, and only
// that link: the two field names, the shape a pin must have, and the single
// function that stamps one into a feed.
//
// It carries NO input reading on purpose. Certificates, identity files and
// Authenticode probes are build-host concerns and `lib/desktop/**` is PACKAGED
// into the shipped app; that half lives in
// `scripts/codevalanche-desktop-feed-signer-identity.mjs`, which every producer
// imports.
//
// Refusing a placeholder is part of the contract rather than a courtesy: a feed
// stamped with `0000…` or with the SHA-256 of the empty string would satisfy the
// selector's shape check on a client whose pins happened to be equally fake, so
// the pipeline must never be able to emit one.

/** The two feed fields `selectCodevalancheDesktopUpdateCandidate` compares. */
export const CODEVALANCHE_DESKTOP_FEED_SIGNER_SUBJECT_FIELD = "signerSubjectSha256"
export const CODEVALANCHE_DESKTOP_FEED_SIGNER_THUMBPRINT_FIELD = "signerThumbprintSha256"

/** Canonical form: exactly what the shell embeds and the selector compares. */
const CANONICAL_PIN = /^[a-f0-9]{64}$/u
/** A repeated nibble — `"a".repeat(64)`, `"0".repeat(64)` — is a fixture, not a digest. */
const REPEATED_NIBBLE = /^([a-f0-9])\1{63}$/u
/** SHA-256 of the empty string: what hashing a missing subject produces. */
const EMPTY_STRING_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

export type CodevalancheDesktopFeedSignerIdentity = { readonly subjectSha256: string; readonly thumbprintSha256: string }

export type CodevalancheDesktopFeedSignerIdentityRefusal =
  | "feed_signer_identity_incomplete" | "feed_signer_identity_invalid"
  | "feed_signer_identity_placeholder" | "feed_signer_identity_degenerate"

export type CodevalancheDesktopFeedSignerIdentityResolution =
  | { readonly kind: "absent" }
  | { readonly kind: "identity"; readonly identity: CodevalancheDesktopFeedSignerIdentity }
  | { readonly kind: "refused"; readonly code: CodevalancheDesktopFeedSignerIdentityRefusal; readonly detail: string }

const refused = (code: CodevalancheDesktopFeedSignerIdentityRefusal, detail: string) =>
  ({ kind: "refused", code, detail }) as CodevalancheDesktopFeedSignerIdentityResolution
/** True for digests no certificate could have produced. */
const isPlaceholder = (pin: string) => pin === EMPTY_STRING_SHA256 || REPEATED_NIBBLE.test(pin)
const asPin = (value: unknown) => (typeof value === "string" ? value : null)

/**
 * Turns a candidate pin pair into one of exactly three answers. Absent is a
 * legitimate answer — it is the unsigned dev channel, which must keep working
 * byte-for-byte as it does today — but "half a pair" never is: one pin alone is
 * a half-check wearing the shape of a check, the same rule the shell, the
 * sidecar and the Rust staged-record reader all already enforce.
 */
export function resolveCodevalancheDesktopFeedSignerIdentity(input: {
  readonly subjectSha256?: string | null
  readonly thumbprintSha256?: string | null
}): CodevalancheDesktopFeedSignerIdentityResolution {
  const subjectSha256 = String(input.subjectSha256 ?? "").trim()
  const thumbprintSha256 = String(input.thumbprintSha256 ?? "").trim()
  if (!subjectSha256 && !thumbprintSha256) return { kind: "absent" }
  if (!subjectSha256 || !thumbprintSha256) return refused("feed_signer_identity_incomplete", "Both signer pins are required, or neither.")
  if (!CANONICAL_PIN.test(subjectSha256) || !CANONICAL_PIN.test(thumbprintSha256)) return refused("feed_signer_identity_invalid", "Signer pins must be canonical lowercase SHA-256 hex.")
  if (isPlaceholder(subjectSha256) || isPlaceholder(thumbprintSha256)) return refused("feed_signer_identity_placeholder", "A placeholder digest is not a signer identity.")
  // The subject digest and the thumbprint digest hash two different strings, so
  // an equal pair is a copied value rather than a measured one.
  if (subjectSha256 === thumbprintSha256) return refused("feed_signer_identity_degenerate", "Subject and thumbprint digests cannot be equal.")
  return { kind: "identity", identity: { subjectSha256, thumbprintSha256 } }
}

/**
 * Stamps the identity into a feed, or returns the feed UNTOUCHED when there is
 * none. The untouched branch is the whole reason this is a function and not two
 * assignments: the shipped unsigned dev channel must keep emitting exactly the
 * bytes it emits today, and that is provable only if there is one place where
 * "no identity" means "no change".
 */
export function stampCodevalancheDesktopUpdateFeedSignerIdentity<Feed extends object>(
  feed: Feed,
  identity: CodevalancheDesktopFeedSignerIdentity | null,
): Feed {
  if (!identity) return feed
  return {
    ...feed,
    [CODEVALANCHE_DESKTOP_FEED_SIGNER_SUBJECT_FIELD]: identity.subjectSha256,
    [CODEVALANCHE_DESKTOP_FEED_SIGNER_THUMBPRINT_FIELD]: identity.thumbprintSha256,
  }
}

/** Reads back what a feed document carries, with the same three answers. */
export function readCodevalancheDesktopUpdateFeedSignerIdentity(feed: unknown): CodevalancheDesktopFeedSignerIdentityResolution {
  const document = (feed && typeof feed === "object" ? feed : {}) as Record<string, unknown>
  return resolveCodevalancheDesktopFeedSignerIdentity({
    subjectSha256: asPin(document[CODEVALANCHE_DESKTOP_FEED_SIGNER_SUBJECT_FIELD]),
    thumbprintSha256: asPin(document[CODEVALANCHE_DESKTOP_FEED_SIGNER_THUMBPRINT_FIELD]),
  })
}
