// The BUILD-HOST half of the update-feed signer identity.
//
// `lib/desktop/updates/codevalancheDesktopUpdateFeedSignerIdentity.ts` owns the feed
// contract - the two field names, what a pin must look like, and the one
// function that stamps one in. This module owns everything that only a build
// host can do: reading the owner's signing identity, deriving the pins from a
// certificate's own subject and thumbprint, and CORROBORATING that identity
// against the installer actually being published.
//
// The split is deliberate. `lib/desktop/**` is packaged into the shipped app;
// an identity-file reader has no business travelling with it.
//
// -- WHAT COUNTS AS AN IDENTITY ---------------------------------------------
// Two inputs, and the caller chooses one:
//
//   1. CODEVALANCHE_DESKTOP_RELEASE_SIGNER_IDENTITY_PATH -> a JSON file
//        {
//          "schema": "codevalanche.desktop.feed-signer-identity@1",
//          "channel": "stable",              // optional; checked when given
//          "subject": "CN=..., O=..., C=..." // the certificate's own subject
//          "thumbprint": "AABBCC...",        // its hex thumbprint
//          "subjectSha256": "...",           // optional corroboration
//          "thumbprintSha256": "..."         // optional corroboration
//        }
//      The digests are derived exactly the way the product derives them
//      (`hashIdentity` in lib/desktop/codevalancheDesktopAuthenticodeIdentity.cjs:
//      SHA-256 of the trimmed UTF-8 text, thumbprint uppercased first). When the
//      file carries BOTH forms they must agree, or it is refused: two sources of
//      truth that disagree is precisely the state a pin exists to prevent.
//
//   2. CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256 +
//      CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256 - the SAME two
//      variables the shell embeds at compile time and the sidecar reads at
//      runtime. One name for one thing.
//
// Both present is allowed only when they resolve to the same identity.
//
// NEITHER present is a first-class answer: `{ kind: "absent" }`, which every
// producer turns into "emit exactly the feed you emit today". That is the
// shipped unsigned dev channel, and it must not move.
//
// -- WHY A PROBE, NOT A DECLARATION -----------------------------------------
// An operator naming a certificate is not evidence that the installer carries
// it. `corroborateCodevalancheDesktopInstallerSigner` re-probes the exact
// installer with the product's own Authenticode leaf and refuses unless the
// observed leaf IS the declared identity. That is what makes "never invent a
// certificate" enforceable instead of aspirational.

import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"

import { resolveCodevalancheDesktopFeedSignerIdentity } from "../lib/desktop/updates/codevalancheDesktopUpdateFeedSignerIdentity.ts"

export const CODEVALANCHE_DESKTOP_FEED_SIGNER_IDENTITY_SCHEMA = "codevalanche.desktop.feed-signer-identity@1"
export const CODEVALANCHE_DESKTOP_SIGNER_IDENTITY_PATH_ENV = "CODEVALANCHE_DESKTOP_RELEASE_SIGNER_IDENTITY_PATH"
export const CODEVALANCHE_DESKTOP_SIGNER_SUBJECT_SHA256_ENV = "CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256"
export const CODEVALANCHE_DESKTOP_SIGNER_THUMBPRINT_SHA256_ENV = "CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256"

const THUMBPRINT_TEXT = /^[0-9a-fA-F]{40,128}$/u
// Words an operator leaves behind when a template was never filled in. Matched
// on the RAW text before hashing, because after hashing every placeholder looks
// like a perfectly well-formed digest.
const PLACEHOLDER_TEXT =
  /(?:^|[^a-z])(?:todo|tbd|placeholder|changeme|change_me|fixme|example|sample|xxxx+)(?:[^a-z]|$)/iu

function refused(code, detail) {
  return { kind: "refused", code, detail }
}

/**
 * SHA-256 of the trimmed UTF-8 text - byte-for-byte the same derivation
 * `hashIdentity` performs in codevalancheDesktopAuthenticodeIdentity.cjs, and
 * the same one `sha256_hex` reproduces in the Rust updater-verification crate.
 * Three implementations of one rule is a hazard, so this one is pinned against
 * the other two by test.
 */
export function hashCodevalancheDesktopSignerIdentityValue(value) {
  return createHash("sha256").update(Buffer.from(String(value ?? "").trim(), "utf8")).digest("hex")
}

function deriveFromCertificateText(subject, thumbprint) {
  if (typeof subject !== "string" || !subject.trim() || !subject.includes("=")) {
    return refused(
      "feed_signer_identity_subject_invalid",
      "`subject` must be the certificate's own distinguished name.",
    )
  }
  if (typeof thumbprint !== "string" || !THUMBPRINT_TEXT.test(thumbprint.trim())) {
    return refused(
      "feed_signer_identity_thumbprint_invalid",
      "`thumbprint` must be the certificate's hex thumbprint.",
    )
  }
  if (PLACEHOLDER_TEXT.test(subject) || PLACEHOLDER_TEXT.test(thumbprint)) {
    return refused("feed_signer_identity_placeholder", "The signing identity still contains template text.")
  }
  return {
    kind: "derived",
    subjectSha256: hashCodevalancheDesktopSignerIdentityValue(subject),
    // Uppercased first: Get-AuthenticodeSignature reports an uppercase
    // thumbprint and the product hashes exactly what it reported.
    thumbprintSha256: hashCodevalancheDesktopSignerIdentityValue(thumbprint.trim().toUpperCase()),
  }
}

function readIdentityFile(filePath, channel, readTextFile) {
  let raw
  try {
    raw = readTextFile(filePath)
  } catch (error) {
    return refused("feed_signer_identity_file_unreadable", `${filePath}: ${error?.message || "unreadable"}`)
  }
  if (typeof raw !== "string") return refused("feed_signer_identity_file_unreadable", `${filePath}: missing`)
  let document
  try {
    document = JSON.parse(raw.replace(/^\uFEFF/u, ""))
  } catch (error) {
    return refused("feed_signer_identity_file_invalid", `${filePath}: ${error.message}`)
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    return refused("feed_signer_identity_file_invalid", `${filePath}: not a JSON object`)
  }
  if (document.schema !== CODEVALANCHE_DESKTOP_FEED_SIGNER_IDENTITY_SCHEMA) {
    return refused(
      "feed_signer_identity_schema_invalid",
      `expected ${CODEVALANCHE_DESKTOP_FEED_SIGNER_IDENTITY_SCHEMA}`,
    )
  }
  // A stable certificate stamped onto a dev feed, or a dev one onto stable, is
  // the mistake this field exists to catch - so it is checked, never inferred.
  const declaredChannel = typeof document.channel === "string" ? document.channel.trim() : ""
  if (declaredChannel && channel && declaredChannel !== channel) {
    return refused(
      "feed_signer_identity_channel_mismatch",
      `identity is for ${declaredChannel}, release is ${channel}`,
    )
  }

  const hasCertificateText = document.subject !== undefined || document.thumbprint !== undefined
  const hasDigests = document.subjectSha256 !== undefined || document.thumbprintSha256 !== undefined
  if (!hasCertificateText && !hasDigests) {
    return refused(
      "feed_signer_identity_file_invalid",
      `${filePath}: carries neither a certificate nor its digests`,
    )
  }

  let subjectSha256 = hasDigests ? document.subjectSha256 : null
  let thumbprintSha256 = hasDigests ? document.thumbprintSha256 : null
  if (hasCertificateText) {
    const derived = deriveFromCertificateText(document.subject, document.thumbprint)
    if (derived.kind === "refused") return derived
    const declaredSubject = String(subjectSha256 ?? "").trim().toLowerCase()
    const declaredThumbprint = String(thumbprintSha256 ?? "").trim().toLowerCase()
    if (
      hasDigests
      && (declaredSubject !== derived.subjectSha256 || declaredThumbprint !== derived.thumbprintSha256)
    ) {
      return refused(
        "feed_signer_identity_disagrees",
        "the declared digests are not the digests of the declared certificate",
      )
    }
    subjectSha256 = derived.subjectSha256
    thumbprintSha256 = derived.thumbprintSha256
  }
  return { kind: "candidate", subjectSha256, thumbprintSha256 }
}

/**
 * Resolves the signing identity for one release, or says there is none.
 *
 * Returns `{ kind: "absent" }`, `{ kind: "identity", identity, source }`, or
 * `{ kind: "refused", code, detail }`. There is no fourth answer and no
 * permissive default: every producer treats a refusal as an abort.
 */
export function readCodevalancheDesktopFeedSignerIdentity(input = {}) {
  const env = input.env || process.env
  const channel = input.channel ? String(input.channel).trim() : ""
  const readTextFile =
    input.readTextFile || ((filePath) => (existsSync(filePath) ? readFileSync(filePath, "utf8") : undefined))

  const identityPath = String(env[CODEVALANCHE_DESKTOP_SIGNER_IDENTITY_PATH_ENV] || "").trim()
  const envSubject = String(env[CODEVALANCHE_DESKTOP_SIGNER_SUBJECT_SHA256_ENV] || "").trim()
  const envThumbprint = String(env[CODEVALANCHE_DESKTOP_SIGNER_THUMBPRINT_SHA256_ENV] || "").trim()

  let fromFile = null
  if (identityPath) {
    const candidate = readIdentityFile(identityPath, channel, readTextFile)
    if (candidate.kind === "refused") return candidate
    const resolved = resolveCodevalancheDesktopFeedSignerIdentity(candidate)
    if (resolved.kind !== "identity") {
      return resolved.kind === "absent"
        ? refused("feed_signer_identity_file_invalid", `${identityPath}: carries no usable digests`)
        : resolved
    }
    fromFile = resolved.identity
  }

  const fromEnv = resolveCodevalancheDesktopFeedSignerIdentity({
    subjectSha256: envSubject,
    thumbprintSha256: envThumbprint,
  })
  if (fromEnv.kind === "refused") return fromEnv

  if (fromFile && fromEnv.kind === "identity") {
    if (
      fromFile.subjectSha256 !== fromEnv.identity.subjectSha256
      || fromFile.thumbprintSha256 !== fromEnv.identity.thumbprintSha256
    ) {
      return refused(
        "feed_signer_identity_source_conflict",
        "the identity file and the environment name two different signers",
      )
    }
  }
  if (fromFile) return { kind: "identity", identity: fromFile, source: identityPath }
  if (fromEnv.kind === "identity") {
    return {
      kind: "identity",
      identity: fromEnv.identity,
      source: CODEVALANCHE_DESKTOP_SIGNER_SUBJECT_SHA256_ENV,
    }
  }
  return { kind: "absent" }
}

/**
 * Re-probes the installer and refuses unless its real Authenticode leaf IS the
 * declared identity.
 *
 * This is the step that makes stamping honest. Without it the pipeline would
 * write whatever pins it was handed into a feed, and a pinned client would
 * happily download an installer signed by somebody else and only discover it at
 * the native gate - after the bytes were on disk.
 */
export function corroborateCodevalancheDesktopInstallerSigner(input) {
  const { installerPath, identity, readIdentity } = input
  if (!installerPath) return refused("feed_signer_installer_missing", "no installer path to probe")
  let observed
  try {
    observed = readIdentity(installerPath)
  } catch (error) {
    return refused("feed_signer_installer_probe_failed", `${installerPath}: ${error?.message || "probe failed"}`)
  }
  if (!observed || observed.status !== "valid") {
    return refused(
      "feed_signer_installer_unsigned",
      `${installerPath} reports ${observed?.status || "no"} Authenticode status;`
        + " a signer identity cannot be stamped onto it",
    )
  }
  if (
    observed.subjectSha256 !== identity.subjectSha256
    || observed.thumbprintSha256 !== identity.thumbprintSha256
  ) {
    return refused(
      "feed_signer_identity_installer_mismatch",
      `${installerPath} is signed by a different certificate than the declared release signer`,
    )
  }
  return { kind: "corroborated", observed }
}
