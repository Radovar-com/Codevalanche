/**
 * Local pairing over the LAN — the envelope contract and the nonce, pinned.
 *
 * These are the checks a phone makes BEFORE it discloses the pairing secret,
 * so every one of them is a refusal test. The parser is pure and shared: the
 * desktop mints with it, and `docs/LAN-PAIRING-DESIGN.md` is the spec the
 * mobile client implements against.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"

import {
  LAN_PAIRING_ENVELOPE_VERSION,
  buildLanPairingEnvelope,
  deriveBridgeId,
  parsePairingEnvelope,
} from "../pairingEnvelope.mjs"
import {
  PAIRING_CODE_TTL_MS,
  evaluatePairingRedemption,
  mintPairingCode,
} from "../pairing.mjs"

/** A stand-in SPKI digest: 32 bytes, base64 — the shape the Rust host emits. */
const SPKI = createHash("sha256").update("codevalanche-test-identity").digest("base64")
const ENDPOINT = "https://192.168.1.20:7788"

function envelope(overrides = {}) {
  return JSON.stringify({
    v: LAN_PAIRING_ENVELOPE_VERSION,
    bridgeId: deriveBridgeId(SPKI),
    tls: { spkiSha256: SPKI },
    endpoints: [ENDPOINT],
    nonce: "a".repeat(64),
    code: "123456",
    expiresAt: 10_000,
    ...overrides,
  })
}

// ── the envelope the desktop mints ───────────────────────────────────────────

test("the LAN envelope names the version, the identity, the pin and an https endpoint", () => {
  const text = buildLanPairingEnvelope({
    code: "654321",
    nonce: "b".repeat(64),
    endpoints: [ENDPOINT],
    expiresAt: 41_000,
    spkiSha256: SPKI,
  })
  const payload = JSON.parse(text)
  assert.deepEqual(
    Object.keys(payload),
    ["v", "bridgeId", "tls", "endpoints", "nonce", "code", "expiresAt"],
    "the v3 payload carries exactly the declared fields, in the declared order",
  )
  assert.equal(payload.v, 3)
  assert.deepEqual(payload.tls, { spkiSha256: SPKI })
  assert.equal(payload.bridgeId, deriveBridgeId(SPKI))
  assert.match(payload.bridgeId, /^[0-9a-f]{16}$/)
  assert.deepEqual(payload.endpoints, [ENDPOINT])
})

test("bridgeId is DERIVED from the pin, so the two can never disagree", () => {
  assert.equal(
    deriveBridgeId(SPKI),
    Buffer.from(SPKI, "base64").subarray(0, 8).toString("hex"),
  )
})

test("minting refuses a plaintext endpoint instead of publishing one", () => {
  assert.throws(
    () => buildLanPairingEnvelope({
      code: "654321",
      nonce: "b".repeat(64),
      endpoints: ["http://192.168.1.20:7788"],
      expiresAt: 41_000,
      spkiSha256: SPKI,
    }),
    /endpoint/i,
    "a LAN envelope must never carry an unauthenticated origin",
  )
})

test("minting refuses to publish an envelope with no TLS identity", () => {
  assert.throws(
    () => buildLanPairingEnvelope({
      code: "654321",
      nonce: "b".repeat(64),
      endpoints: [ENDPOINT],
      expiresAt: 41_000,
      spkiSha256: "",
    }),
    /spki/i,
  )
})

// ── what the phone refuses, before disclosing anything ───────────────────────

test("a well-formed current envelope parses, and reports what to pin", () => {
  const verdict = parsePairingEnvelope(envelope(), { now: () => 9_000 })
  assert.equal(verdict.ok, true)
  assert.equal(verdict.envelope.tls.spkiSha256, SPKI)
  assert.equal(verdict.envelope.endpoints[0], ENDPOINT)
  assert.equal(verdict.envelope.nonce, "a".repeat(64))
})

test("an unknown version is refused rather than best-guessed", () => {
  const verdict = parsePairingEnvelope(envelope({ v: 99 }), { now: () => 9_000 })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, "envelope_version_unsupported")
})

test("DELETE-THE-LINE: a plaintext endpoint refuses the WHOLE envelope", () => {
  // Downgrading to http here would hand the nonce to anyone on the Wi-Fi.
  const verdict = parsePairingEnvelope(
    envelope({ endpoints: ["http://192.168.1.20:7788"] }),
    { now: () => 9_000 },
  )
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, "envelope_endpoint_insecure")
})

test("one plaintext endpoint among https ones still refuses the envelope", () => {
  const verdict = parsePairingEnvelope(
    envelope({ endpoints: [ENDPOINT, "http://10.0.0.5:7788"] }),
    { now: () => 9_000 },
  )
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, "envelope_endpoint_insecure")
})

test("an expired envelope is refused — replaying a photographed QR gains nothing", () => {
  const verdict = parsePairingEnvelope(envelope({ expiresAt: 10_000 }), { now: () => 10_001 })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, "envelope_expired")
})

test("a bridgeId that disagrees with the pin is refused as inconsistent", () => {
  const verdict = parsePairingEnvelope(
    envelope({ bridgeId: "0".repeat(16) }),
    { now: () => 9_000 },
  )
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, "envelope_identity_inconsistent")
})

test("a missing pin is refused — there would be nothing to verify the socket against", () => {
  const verdict = parsePairingEnvelope(envelope({ tls: {} }), { now: () => 9_000 })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, "envelope_pin_missing")
})

test("a malformed nonce is refused rather than sent", () => {
  for (const bad of ["", "xyz", "a".repeat(63), "A".repeat(64), 12345, null]) {
    const verdict = parsePairingEnvelope(envelope({ nonce: bad }), { now: () => 9_000 })
    assert.equal(verdict.ok, false, `nonce ${String(bad)} must be refused`)
    assert.equal(verdict.reason, "envelope_nonce_invalid")
  }
})

test("junk that is not JSON at all is refused without throwing", () => {
  for (const junk of ["", "not json", "[]", "null", "42"]) {
    const verdict = parsePairingEnvelope(junk, { now: () => 9_000 })
    assert.equal(verdict.ok, false, `${JSON.stringify(junk)} must be refused`)
    assert.equal(verdict.reason, "envelope_malformed")
  }
})

test("no endpoints at all is refused — there is nowhere to verify", () => {
  const verdict = parsePairingEnvelope(envelope({ endpoints: [] }), { now: () => 9_000 })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, "envelope_endpoint_missing")
})

// ── the nonce, on the pending pairing ────────────────────────────────────────

test("minting a pairing also mints a single-use high-entropy nonce", () => {
  const pending = mintPairingCode({ now: () => 1_000 })
  assert.match(pending.nonce, /^[0-9a-f]{64}$/)
  assert.equal(pending.expiresAt - pending.issuedAt, PAIRING_CODE_TTL_MS)
})

test("two mints never produce the same nonce", () => {
  const seen = new Set()
  for (let index = 0; index < 64; index += 1) seen.add(mintPairingCode().nonce)
  assert.equal(seen.size, 64)
})

test("the nonce is not derivable from the six digits shown on screen", () => {
  const pending = mintPairingCode({ now: () => 1_000 })
  assert.ok(!pending.nonce.includes(pending.code), "the nonce must carry its own entropy")
})

test("a scanned nonce redeems the pending pairing", () => {
  const pending = mintPairingCode({ now: () => 1_000 })
  const verdict = evaluatePairingRedemption(pending, { nonce: pending.nonce }, { now: () => 2_000 })
  assert.equal(verdict.ok, true)
})

test("a typed code still redeems the same pending pairing", () => {
  const pending = mintPairingCode({ now: () => 1_000 })
  assert.equal(evaluatePairingRedemption(pending, pending.code, { now: () => 2_000 }).ok, true)
  assert.equal(
    evaluatePairingRedemption(pending, { code: pending.code }, { now: () => 2_000 }).ok,
    true,
    "the object form accepts the typed code too",
  )
})

test("a wrong nonce is refused, and says nonce — not which half was wrong", () => {
  const pending = mintPairingCode({ now: () => 1_000 })
  const verdict = evaluatePairingRedemption(pending, { nonce: "f".repeat(64) }, { now: () => 2_000 })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, "pairing_nonce_invalid")
})

test("a nonce of the wrong length is refused without a comparison", () => {
  const pending = mintPairingCode({ now: () => 1_000 })
  for (const bad of ["", "f".repeat(63), "f".repeat(65), 42, null, {}]) {
    const verdict = evaluatePairingRedemption(pending, { nonce: bad }, { now: () => 2_000 })
    assert.equal(verdict.ok, false)
    assert.equal(verdict.reason, "pairing_nonce_invalid")
  }
})

test("an expired pairing refuses the nonce too, not only the code", () => {
  const pending = mintPairingCode({ now: () => 1_000 })
  const verdict = evaluatePairingRedemption(
    pending,
    { nonce: pending.nonce },
    { now: () => 1_000 + PAIRING_CODE_TTL_MS + 1 },
  )
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, "pairing_code_expired")
})

test("FAIL-CLOSED: naming both a code and a nonce is refused as ambiguous", () => {
  // Accepting the union would let a caller pair with whichever half happened to
  // be right, which is a weaker check than either one alone.
  const pending = mintPairingCode({ now: () => 1_000 })
  const verdict = evaluatePairingRedemption(
    pending,
    { code: pending.code, nonce: pending.nonce },
    { now: () => 2_000 },
  )
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, "pairing_secret_ambiguous")
})

test("an empty submission is refused, never treated as a match", () => {
  const pending = mintPairingCode({ now: () => 1_000 })
  for (const bad of [{}, null, undefined, [], 42]) {
    const verdict = evaluatePairingRedemption(pending, bad, { now: () => 2_000 })
    assert.equal(verdict.ok, false, `${JSON.stringify(bad)} must be refused`)
  }
})

test("a closed pairing window refuses a nonce that was valid a moment ago", () => {
  const verdict = evaluatePairingRedemption(null, { nonce: "a".repeat(64) }, { now: () => 2_000 })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, "pairing_not_open")
})
