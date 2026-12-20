// The update FEED's own signature (S2-UPDATE).
//
// Until this unit the feed was trusted because of where it was fetched from:
// whoever could write a release asset on the releases repository (or answer
// for its host) decided which installer every client downloaded, whether the
// rollout was paused, and which versions were still acceptable. The installer
// itself is SHA-512-bound by the feed, so the feed was the root of trust and
// it carried no signature.
//
// Now the feed body is signed with Ed25519 and verified against public keys
// COMPILED into the app (CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS
// below — bundled with the sidecar, not read from disk or the environment).
// An unsigned feed, a feed signed by any other key, and a feed whose body was
// changed after signing are all refused before a single field is believed.
//
// Wire shape (backward compatible): the signature travels INSIDE the feed as
// one extra top-level field, `feedSignature`. Installed 0.2.9426 clients parse
// the feed leniently and ignore unknown fields, so one signed feed can be
// served to both generations.
//
// The signed message is a domain tag followed by the canonical JSON (sorted
// keys, no whitespace) of the feed WITHOUT `feedSignature`. The domain tag
// keeps a feed signature from ever being valid as any other Codevalanche
// signature (harness manifest, runtime packs) and vice versa.
//
// The signed body may also carry two publisher controls that only mean
// anything because they are signed:
//   * `updatesHalted: true` — the remote kill switch: no client offers,
//     downloads or installs the feed's release while it is set;
//   * `minimumVersion` — every client below it is told the update is
//     REQUIRED and receives it regardless of its rollout cohort.

import crypto from "node:crypto"
import { isRecord } from "../../isRecord.ts"

export const CODEVALANCHE_DESKTOP_UPDATE_FEED_SIGNATURE_SCHEMA = "codevalanche.desktop-update-feed-signature@1"
export const CODEVALANCHE_DESKTOP_UPDATE_FEED_SIGNATURE_DOMAIN = "codevalanche.desktop-update-feed@1\n"

/**
 * The compiled feed trust. EMPTY on purpose until the release operator adds the
 * public half of the dedicated feed-signing key (generated offline, never in
 * this repository's tooling): an empty list trusts nothing, so a build made
 * before that step refuses every feed (`update_feed_trust_not_configured`)
 * instead of silently accepting unsigned ones. Each entry is an Ed25519 SPKI
 * PEM. Two entries allow a planned key rotation.
 */
export const CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS: readonly string[] = Object.freeze([
  // Pinned public key for verifying production feed signatures.
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA7mkRn/oDcxMbcmUIQ90mB0ufeEcq9Uy8pDPj5ABgslM=\n-----END PUBLIC KEY-----\n",
])

export type CodevalancheDesktopUpdateFeedSignatureRefusal =
  | "update_feed_trust_not_configured"
  | "update_feed_unsigned"
  | "update_feed_signature_invalid"

export type CodevalancheDesktopUpdateFeedSignatureResult =
  | { readonly ok: true; readonly body: Record<string, unknown>; readonly keyId: string }
  | { readonly ok: false; readonly code: CodevalancheDesktopUpdateFeedSignatureRefusal }

const KEY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u
const SIGNATURE_BYTES = 64

/** Deterministic JSON: object keys sorted by code unit, no whitespace. */
export function canonicalizeCodevalancheDesktopUpdateFeedJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("update_feed_canonical_number_invalid")
    if (value === undefined) throw new Error("update_feed_canonical_undefined")
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalizeCodevalancheDesktopUpdateFeedJson(item)).join(",")}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalizeCodevalancheDesktopUpdateFeedJson(record[key])}`)
    .join(",")}}`
}

function signedMessage(body: Record<string, unknown>): Buffer {
  return Buffer.from(
    `${CODEVALANCHE_DESKTOP_UPDATE_FEED_SIGNATURE_DOMAIN}${canonicalizeCodevalancheDesktopUpdateFeedJson(body)}`,
    "utf8",
  )
}

function ed25519PublicKey(pem: string): crypto.KeyObject | null {
  try {
    const key = crypto.createPublicKey(pem)
    return key.asymmetricKeyType === "ed25519" ? key : null
  } catch {
    return null
  }
}

/** The stable key id of a trusted key: first 16 hex of SHA-256 over its SPKI DER. */
export function codevalancheDesktopUpdateFeedKeyId(publicKeyPem: string): string | null {
  const key = ed25519PublicKey(publicKeyPem)
  if (!key) return null
  const der = key.export({ type: "spki", format: "der" })
  return `ed25519-${crypto.createHash("sha256").update(der).digest("hex").slice(0, 16)}`
}

/**
 * Signs a feed body (publisher side). The private key never leaves the caller;
 * tests pass throwaway keys. Any existing `feedSignature` is replaced.
 */
export function signCodevalancheDesktopUpdateFeed(
  feed: Record<string, unknown>,
  privateKey: crypto.KeyObject | string,
): Record<string, unknown> {
  const key = typeof privateKey === "string" ? crypto.createPrivateKey(privateKey) : privateKey
  if (key.asymmetricKeyType !== "ed25519") throw new Error("update_feed_signing_key_not_ed25519")
  const { feedSignature: _previous, ...body } = feed
  const publicPem = crypto.createPublicKey(key).export({ type: "spki", format: "pem" }).toString()
  const keyId = codevalancheDesktopUpdateFeedKeyId(publicPem)
  if (!keyId) throw new Error("update_feed_signing_key_not_ed25519")
  const signature = crypto.sign(null, signedMessage(body), key).toString("base64")
  return {
    ...body,
    feedSignature: { schema: CODEVALANCHE_DESKTOP_UPDATE_FEED_SIGNATURE_SCHEMA, keyId, signature },
  }
}

/**
 * S2-UPDATE review B1: what a trust list actually contains. A malformed entry is
 * REPORTED (by index), never silently dropped, so the release gate can refuse
 * it loudly and the client can fail closed on it.
 */
export function inspectCodevalancheDesktopUpdateFeedTrust(
  trustedPublicKeyPems: readonly string[] = CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS,
): { readonly keyIds: readonly string[]; readonly malformed: readonly number[] } {
  const keyIds: string[] = []
  const malformed: number[] = []
  trustedPublicKeyPems.forEach((pem, index) => {
    const keyId = typeof pem === "string" ? codevalancheDesktopUpdateFeedKeyId(pem) : null
    if (keyId) keyIds.push(keyId)
    else malformed.push(index)
  })
  return { keyIds, malformed }
}

/**
 * Verifies a fetched feed document against the trusted keys and returns the
 * signed body (without `feedSignature`). Fail closed: no trusted keys, no
 * signature, a malformed envelope, or one byte of drift all refuse.
 */
export function verifyCodevalancheDesktopUpdateFeedSignature(
  document: unknown,
  trustedPublicKeyPems: readonly string[] = CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS,
): CodevalancheDesktopUpdateFeedSignatureResult {
  const trusted = trustedPublicKeyPems
    .map((pem) => ({ key: ed25519PublicKey(pem), keyId: codevalancheDesktopUpdateFeedKeyId(pem) }))
  // B1: one unusable entry means the trust list is misconfigured; fail closed
  // instead of silently trusting whatever subset still parses.
  if (trusted.length === 0 || trusted.some((entry) => !entry.key || !entry.keyId)) {
    return { ok: false, code: "update_feed_trust_not_configured" }
  }
  if (!isRecord(document)) return { ok: false, code: "update_feed_unsigned" }
  const envelope = document.feedSignature
  if (envelope === undefined) return { ok: false, code: "update_feed_unsigned" }
  if (
    !isRecord(envelope)
    || Object.keys(envelope).length !== 3
    || envelope.schema !== CODEVALANCHE_DESKTOP_UPDATE_FEED_SIGNATURE_SCHEMA
    || typeof envelope.keyId !== "string"
    || !KEY_ID_PATTERN.test(envelope.keyId)
    || typeof envelope.signature !== "string"
    || !/^[A-Za-z0-9+/]+={0,2}$/u.test(envelope.signature)
  ) return { ok: false, code: "update_feed_signature_invalid" }
  const raw = Buffer.from(envelope.signature, "base64")
  if (raw.length !== SIGNATURE_BYTES || raw.toString("base64") !== envelope.signature) {
    return { ok: false, code: "update_feed_signature_invalid" }
  }
  const { feedSignature: _envelope, ...body } = document
  let message: Buffer
  try {
    message = signedMessage(body)
  } catch {
    return { ok: false, code: "update_feed_signature_invalid" }
  }
  const signer = (trusted as { key: crypto.KeyObject; keyId: string }[]).find((entry) => entry.keyId === envelope.keyId)
  if (!signer || !crypto.verify(null, message, signer.key, raw)) {
    return { ok: false, code: "update_feed_signature_invalid" }
  }
  return { ok: true, body, keyId: signer.keyId }
}
