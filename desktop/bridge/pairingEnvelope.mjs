/**
 * Codevalanche Bridge — the LAN pairing envelope (PURE).
 *
 * This is the wire contract between the desktop that shows a QR and the phone
 * that scans it. It is deliberately free of `fs`, `http` and timers so both
 * halves can be tested without a socket, and so the mobile client can mirror it
 * line for line from `docs/LAN-PAIRING-DESIGN.md`.
 *
 * The parser exists to REFUSE. Every check below runs before the phone
 * discloses the pairing secret, so a wrong answer here is not a bad user
 * experience — it is a disclosed credential.
 */
import { createHash } from "node:crypto"
import { validateCompanionPairingCode, validateCompanionPairingEnvelopeNonce, validateCompanionPairingEnvelopeExpiresAt } from "./generated/companionValidators.js"

/** The only envelope version this build mints or accepts. */
export const LAN_PAIRING_ENVELOPE_VERSION = 3

/** A SHA-256 digest is 32 bytes. A pin that is not is not a fingerprint. */
const SPKI_DIGEST_BYTES = 32

/** The nonce is 32 bytes of entropy, rendered lowercase hex. */
const NONCE_PATTERN = { test: validateCompanionPairingEnvelopeNonce }

/**
 * Stable per-installation bridge identity: the first 8 bytes of the SPKI
 * digest, hex. DERIVED rather than stored, so it cannot drift from the pin it
 * summarises — the phone recomputes it and refuses a mismatch.
 */
export function deriveBridgeId(spkiSha256Base64) {
  return Buffer.from(String(spkiSha256Base64 ?? ""), "base64")
    .subarray(0, 8)
    .toString("hex")
}

/** True when `value` is a plain object — arrays and null are not. */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Decoded pin bytes, or null when the string is not a 32-byte digest. */
function decodePin(spkiSha256Base64) {
  if (typeof spkiSha256Base64 !== "string" || !spkiSha256Base64.trim()) return null
  const decoded = Buffer.from(spkiSha256Base64, "base64")
  return decoded.length === SPKI_DIGEST_BYTES ? decoded : null
}

/** An origin the phone may verify a pinned certificate against. */
function isSecureEndpoint(value) {
  if (typeof value !== "string" || !value) return false
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  // https only, and no credentials smuggled into the authority.
  return parsed.protocol === "https:" && !parsed.username && !parsed.password
}

/**
 * Mint the envelope the desktop renders as a QR.
 *
 * Throws rather than returning a degraded payload: a LAN envelope that names a
 * plaintext origin, or carries no identity to pin, is not a weaker envelope —
 * it is an invitation to hand the nonce to whoever answers first.
 */
/**
 * The PC's name for the phone's "connecting to <name>" line (phone thread,
 * 17 Dec 2026), top-level `hostName`. Optional: older phones ignore unknown
 * keys. 1–64 characters after trimming, and nothing that looks like an
 * address: no IP, no host:port, no URL, no `/`, `\\`, `@`, `:`, and no control or
 * direction-override characters. A name that fails is left out, never altered.
 */
export const PAIRING_HOST_NAME_MAX = 64
// eslint-disable-next-line no-control-regex
const HOST_NAME_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029/\\@:]/u
export function normalizePairingHostName(value) {
  if (typeof value !== "string") return null
  const name = value.trim()
  const length = [...name].length
  if (length < 1 || length > PAIRING_HOST_NAME_MAX || HOST_NAME_FORBIDDEN.test(name) || /^[0-9.]+$/u.test(name)) return null
  return name
}

export function buildLanPairingEnvelope({ code, nonce, endpoints, expiresAt, spkiSha256, hostName }) {
  if (!decodePin(spkiSha256)) {
    throw new Error("lan_pairing_envelope_spki_invalid: a LAN envelope needs a 32-byte SPKI pin")
  }
  if (!Array.isArray(endpoints) || endpoints.length === 0) {
    throw new Error("lan_pairing_envelope_endpoint_missing: a LAN envelope needs an endpoint")
  }
  if (!endpoints.every(isSecureEndpoint)) {
    throw new Error("lan_pairing_envelope_endpoint_insecure: every LAN endpoint must be https")
  }
  if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) {
    throw new Error("lan_pairing_envelope_nonce_invalid: the nonce must be 32 bytes of hex")
  }
  if (!validateCompanionPairingCode(code)) {
    throw new Error("lan_pairing_envelope_code_invalid: the code must be the six digits on screen")
  }
  if (!validateCompanionPairingEnvelopeExpiresAt(expiresAt)) {
    throw new Error("lan_pairing_envelope_expiry_invalid: the envelope must expire")
  }
  // Field order is part of the contract: the payload is pinned byte-for-byte by
  // test, so an accidental reshuffle is a visible change rather than a silent one.
  return JSON.stringify({
    v: LAN_PAIRING_ENVELOPE_VERSION,
    bridgeId: deriveBridgeId(spkiSha256),
    tls: { spkiSha256 },
    endpoints: [...endpoints],
    nonce,
    code,
    expiresAt,
    ...(normalizePairingHostName(hostName) ? { hostName: normalizePairingHostName(hostName) } : {}),
  })
}

/**
 * Parse and validate a scanned envelope.
 *
 * Returns a discriminated verdict rather than throwing, so the scanner can map
 * each reason to a sentence for the operator without string-matching an error.
 * Nothing here is a warning: an `ok:false` verdict means the phone must not
 * open the connection at all.
 */
export function parsePairingEnvelope(text, { now = Date.now } = {}) {
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    return { ok: false, reason: "envelope_malformed" }
  }
  if (!isPlainObject(payload)) return { ok: false, reason: "envelope_malformed" }

  if (payload.v !== LAN_PAIRING_ENVELOPE_VERSION) {
    return { ok: false, reason: "envelope_version_unsupported" }
  }

  const spkiSha256 = isPlainObject(payload.tls) ? payload.tls.spkiSha256 : undefined
  if (typeof spkiSha256 !== "string" || !spkiSha256.trim()) {
    return { ok: false, reason: "envelope_pin_missing" }
  }
  if (!decodePin(spkiSha256)) return { ok: false, reason: "envelope_pin_invalid" }

  // The summary must agree with the thing it summarises. A disagreement means
  // the envelope was edited, so neither half is trustworthy.
  if (payload.bridgeId !== deriveBridgeId(spkiSha256)) {
    return { ok: false, reason: "envelope_identity_inconsistent" }
  }

  if (!Array.isArray(payload.endpoints) || payload.endpoints.length === 0) {
    return { ok: false, reason: "envelope_endpoint_missing" }
  }
  // ONE insecure origin refuses the whole envelope. Filtering the bad ones out
  // and continuing would let an attacker who can append an endpoint decide the
  // transport by being listed first.
  if (!payload.endpoints.every(isSecureEndpoint)) {
    return { ok: false, reason: "envelope_endpoint_insecure" }
  }

  if (typeof payload.nonce !== "string" || !NONCE_PATTERN.test(payload.nonce)) {
    return { ok: false, reason: "envelope_nonce_invalid" }
  }

  if (!validateCompanionPairingEnvelopeExpiresAt(payload.expiresAt) || now() > payload.expiresAt) {
    return { ok: false, reason: "envelope_expired" }
  }

  return {
    ok: true,
    envelope: {
      v: payload.v,
      bridgeId: payload.bridgeId,
      tls: { spkiSha256 },
      endpoints: [...payload.endpoints],
      nonce: payload.nonce,
      code: typeof payload.code === "string" ? payload.code : null,
      expiresAt: payload.expiresAt,
    },
  }
}

/** The SPKI digest of a served certificate, base64 — what the pin is compared to. */
export function spkiSha256OfCertificate(derSubjectPublicKeyInfo) {
  return createHash("sha256").update(derSubjectPublicKeyInfo).digest("base64")
}
