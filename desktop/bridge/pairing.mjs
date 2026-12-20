/**
 * Codevalanche Bridge — pairing + per-device request authentication (PURE).
 *
 * The bridge is the ONLY surface through which a phone reaches Codevalanche. The
 * sidecar itself stays bound to 127.0.0.1 (enforced in `sidecar-runtime.cjs`);
 * this module owns the trust decision for anything arriving from the LAN.
 *
 * Trust model (F2 — read-only mirror):
 *   1. The operator starts the bridge and opens a pairing window explicitly.
 *      A 6-digit code is minted, valid for a short TTL, usable exactly once.
 *   2. The phone redeems the code and receives `{deviceId, deviceSecret}`. The
 *      secret never travels again — it only signs.
 *   3. Every later request carries an HMAC-SHA256 signature over a canonical
 *      string. An unsigned, stale, or mis-signed request is refused.
 *
 * Deliberately pure: no `fs`, no `http`, no timers. The registry is passed in
 * and clock/entropy are injected, so every branch is exercisable by
 * `node --test` without a socket. `server.mjs` owns all the I/O.
 */
import { createHmac, randomInt, randomBytes, timingSafeEqual, createHash } from "node:crypto"

/** How long a freshly minted pairing code stays redeemable. */
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000

/** Accepted clock skew between the phone and this machine, in either direction. */
export const SIGNATURE_SKEW_TOLERANCE_MS = 120 * 1000

export const DEVICE_ID_HEADER = "x-codevalanche-device-id"
export const DEVICE_TIMESTAMP_HEADER = "x-codevalanche-device-timestamp"
export const DEVICE_SIGNATURE_HEADER = "x-codevalanche-device-signature"

/** Shape of the persisted registry. `server.mjs` reads/writes it as JSON. */
export function createEmptyDeviceRegistry() {
  return { version: 1, devices: [] }
}

// ── pairing codes ────────────────────────────────────────────────────────────

/**
 * Mint a pairing code. Only ONE code is ever outstanding: minting again
 * invalidates the previous one, so a code the operator has forgotten about
 * cannot be redeemed later by someone who glimpsed the screen.
 */
export function mintPairingCode({ now = Date.now, random = randomInt, entropy = randomBytes } = {}) {
  const code = String(random(0, 1_000_000)).padStart(6, "0")
  // The nonce is the SCANNED secret: the QR can carry entropy no human would
  // type, so the machine-readable path is not limited by the six digits the
  // manual path needs. Both redeem this one pending pairing, and spending
  // either closes the window.
  const nonce = entropy(32).toString("hex")
  const issuedAt = now()
  return { code, nonce, issuedAt, expiresAt: issuedAt + PAIRING_CODE_TTL_MS, redeemed: false }
}

/**
 * Constant-time equality over two strings, length-guarded.
 *
 * `timingSafeEqual` throws on a length mismatch, and the length itself is not a
 * secret here (both secrets have a fixed, published width), so comparing it
 * first is safe and keeps the digest comparison constant-time.
 */
function secretsMatch(expected, actual) {
  const expectedBuffer = Buffer.from(expected, "utf8")
  const actualBuffer = Buffer.from(actual, "utf8")
  if (expectedBuffer.length !== actualBuffer.length) return false
  return timingSafeEqual(expectedBuffer, actualBuffer)
}

/**
 * Normalise what the caller submitted into exactly one named secret.
 *
 * A bare string stays the typed code, which is what every existing caller
 * sends. The object form names `code` OR `nonce` — never both: accepting the
 * union would pass whenever EITHER half matched, which is a weaker check than
 * either one alone, so ambiguity fails closed.
 */
function readSubmittedSecret(submitted) {
  if (typeof submitted === "string") return { kind: "code", value: submitted }
  if (typeof submitted !== "object" || submitted === null || Array.isArray(submitted)) {
    return { kind: "invalid" }
  }
  // PRESENCE of the key is the intent, not the usefulness of its value. A
  // `{nonce: null}` submission is a malformed nonce and is refused as one —
  // reading it as "no secret named" would quietly move it onto the code path.
  const hasCode = Object.hasOwn(submitted, "code")
  const hasNonce = Object.hasOwn(submitted, "nonce")
  if (hasCode && hasNonce) return { kind: "ambiguous" }
  if (hasNonce) return { kind: "nonce", value: submitted.nonce }
  if (hasCode) return { kind: "code", value: submitted.code }
  return { kind: "invalid" }
}

/**
 * Decide whether a submitted secret may be redeemed. Returns a discriminated
 * result rather than throwing so the caller can map each reason to a response
 * without string-matching an error message.
 *
 * `submitted` is the six-digit code (a bare string, or `{code}`) or the scanned
 * `{nonce}`. The window's state — open, unspent, unexpired — is checked before
 * the secret is even read, so a closed window never reveals which secret would
 * have worked.
 */
export function evaluatePairingRedemption(pending, submitted, { now = Date.now } = {}) {
  if (!pending) return { ok: false, reason: "pairing_not_open" }
  if (pending.redeemed) return { ok: false, reason: "pairing_code_already_used" }
  if (now() > pending.expiresAt) return { ok: false, reason: "pairing_code_expired" }

  const secret = readSubmittedSecret(submitted)
  if (secret.kind === "ambiguous") return { ok: false, reason: "pairing_secret_ambiguous" }
  if (secret.kind === "invalid") return { ok: false, reason: "pairing_code_invalid" }

  if (secret.kind === "nonce") {
    // A pairing minted before nonces existed has none; it can still be redeemed
    // by its code, but never by a nonce that would compare against nothing.
    if (typeof pending.nonce !== "string" || !pending.nonce) {
      return { ok: false, reason: "pairing_nonce_invalid" }
    }
    if (typeof secret.value !== "string" || !secretsMatch(pending.nonce, secret.value)) {
      return { ok: false, reason: "pairing_nonce_invalid" }
    }
    return { ok: true }
  }

  // Constant-time compare: the code is short and guessable enough that a timing
  // oracle would meaningfully help an attacker on the same network.
  if (typeof secret.value !== "string") return { ok: false, reason: "pairing_code_invalid" }
  if (!secretsMatch(pending.code, secret.value.trim())) {
    return { ok: false, reason: "pairing_code_invalid" }
  }
  return { ok: true }
}

const MAX_DEVICE_NAME_UTF16_UNITS = 64
const UNNAMED_DEVICE = "unnamed device"

function isWellFormedUtf16(value) {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index)
    if (unit >= 0xD800 && unit <= 0xDBFF) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return false
      index += 1
    } else if (unit >= 0xDC00 && unit <= 0xDFFF) {
      return false
    }
  }
  return true
}

/** A JS string may contain lone surrogate code units even though Unicode cannot. */
export function isWellFormedDeviceName(value) {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_DEVICE_NAME_UTF16_UNITS
    && !value.includes("\0")
    && isWellFormedUtf16(value)
}

/** Truncate only between Unicode scalars while honoring JS's UTF-16 limit. */
function normalizeDeviceName(value) {
  if (typeof value !== "string") return UNNAMED_DEVICE
  const trimmed = value.trim()
  // `for...of` preserves a lone surrogate as its own one-unit string, so
  // validate before iterating rather than trusting scalar-looking iteration.
  if (!trimmed || trimmed.includes("\0") || !isWellFormedUtf16(trimmed)) return UNNAMED_DEVICE

  let normalized = ""
  for (const scalar of trimmed) {
    if (normalized.length + scalar.length > MAX_DEVICE_NAME_UTF16_UNITS) break
    normalized += scalar
  }
  return normalized || UNNAMED_DEVICE
}

// ── device platform ──────────────────────────────────────────────────────────

/** What a paired phone is (owner, 12 Oct 2026): the same two words push registration names. */
export function isCompanionDevicePlatform(value) {
  return value === "android" || value === "ios"
}

/** Fresh enrollment metadata, never inferred as browser from User-Agent/name. */
export function isCompanionDeviceKind(value) {
  return value === "browser" || value === "phone" || value === "legacy"
}
export function readCompanionDeviceKind(record) {
  if (isCompanionDeviceKind(record?.deviceKind)) return record.deviceKind
  return isCompanionDevicePlatform(record?.platform) ? "phone" : "legacy"
}

/**
 * The phone's platform as its HTTP client names itself, or null. Only this
 * word is ever kept: the User-Agent itself is read and dropped, never stored.
 *
 * Android: OkHttp, which React Native's fetch uses there (`okhttp/4.12.0`), or
 * the system client (`Dalvik/2.1.0 (Linux; U; Android 14; ...)`). iOS:
 * NSURLSession (`Codevalanche/1 CFNetwork/1494.0.7 Darwin/23.4.0`) or an
 * iPhone/iPad agent. A Mac browser says "Macintosh" and is not a phone. A
 * relayed request carries no User-Agent at all; one that names both, or
 * neither, answers null, and the name heuristic on the desktop stays in charge.
 */
export function readCompanionDevicePlatformFromUserAgent(userAgent) {
  if (typeof userAgent !== "string" || !userAgent || userAgent.length > 1024) return null
  const android = /\bAndroid\b|\bokhttp\/\d|\bDalvik\/\d/i.test(userAgent)
  const ios = /\b(?:iPhone|iPad|iPod)\b|\biOS\b/.test(userAgent)
    || (/\bCFNetwork\/\d/.test(userAgent) && /\bDarwin\/\d/.test(userAgent) && !/\bMacintosh\b/.test(userAgent))
  if (android === ios) return null
  return android ? "android" : "ios"
}

/**
 * Record a device's platform. `override`: the phone said it outright (its push
 * registration), which wins over one read from a User-Agent; a User-Agent only
 * fills a platform not known yet. Returns the SAME registry object when nothing
 * changes, so the caller can skip a write.
 */
export function stampDevicePlatform(registry, deviceId, platform, { override = false } = {}) {
  if (!isCompanionDevicePlatform(platform)) return registry
  const device = registry.devices.find((candidate) => candidate.deviceId === deviceId)
  if (!device || device.platform === platform || (!override && isCompanionDevicePlatform(device.platform))) return registry
  return {
    ...registry,
    devices: registry.devices.map((candidate) => (candidate.deviceId === deviceId ? { ...candidate, platform } : candidate)),
  }
}

/**
 * Enrol a device into the registry, returning the updated registry and the
 * secret to hand back exactly once. The registry is copied, never mutated, so a
 * failed write leaves the in-memory state untouched. `platform`, when the
 * pairing request named one (see `readCompanionDevicePlatformFromUserAgent`).
 */
export function enrolDevice(registry, { name, platform, deviceKind, now = Date.now, entropy = randomBytes } = {}) {
  const deviceId = `dev_${entropy(8).toString("hex")}`
  const deviceSecret = entropy(32).toString("hex")
  const createdAt = now()
  const device = {
    deviceId,
    name: normalizeDeviceName(name),
    secret: deviceSecret,
    createdAt,
    lastSeenAt: createdAt,
    deviceKind: isCompanionDeviceKind(deviceKind) ? deviceKind : isCompanionDevicePlatform(platform) ? "phone" : "legacy",
    ...(isCompanionDevicePlatform(platform) ? { platform } : {}),
  }
  return {
    registry: { ...registry, devices: [...registry.devices, device] },
    deviceId,
    deviceSecret,
  }
}

/**
 * A name the OWNER typed for a paired device (Devices screen, 17 Dec 2026).
 *
 * Stricter than what enrolment accepts from a phone: the owner's rename is
 * refused rather than silently cut, so the name saved is the name typed. Trimmed;
 * 1..64 UTF-16 units (the registry's limit); no control characters and no
 * bidirectional overrides or isolates, which could make a row read as another.
 */
export function normalizeDeviceRename(value) {
  if (typeof value !== "string") return { ok: false, error: "device_name_invalid" }
  const name = value.trim()
  if (!isWellFormedDeviceName(name) || /[\p{Cc}‪-‮⁦-⁩]/u.test(name)) {
    return { ok: false, error: "device_name_invalid" }
  }
  return { ok: true, name }
}

/** Rename one device. Copies, never mutates; the SAME registry when the id is unknown. */
export function renameDevice(registry, deviceId, name) {
  if (!registry.devices.some((device) => device.deviceId === deviceId)) return registry
  return {
    ...registry,
    devices: registry.devices.map((device) => (device.deviceId === deviceId ? { ...device, name } : device)),
  }
}

/** Remove a device. Revocation is immediate — the next signed request fails. */
export function revokeDevice(registry, deviceId) {
  return { ...registry, devices: registry.devices.filter((device) => device.deviceId !== deviceId) }
}

// ── request signing ──────────────────────────────────────────────────────────

/**
 * The exact bytes both sides sign. Any drift here is a total auth failure
 * rather than a silent weakening, which is the failure mode we want: the phone
 * and the bridge derive this string from the same spec and a mismatch is loud.
 *
 *   METHOD \n path-with-query \n timestamp-ms \n sha256(body)
 */
export function buildSignaturePayload({ method, path, timestamp, body }) {
  const bodyHash = createHash("sha256").update(body ?? "", "utf8").digest("hex")
  return `${String(method).toUpperCase()}\n${path}\n${timestamp}\n${bodyHash}`
}

/** Sign a canonical payload with a device secret. */
export function signRequest(secret, payload) {
  return createHmac("sha256", secret).update(payload, "utf8").digest("hex")
}

/**
 * Verify an inbound signed request against the registry.
 *
 * Fails closed on every ambiguity: unknown device, missing header, non-numeric
 * timestamp, skew outside tolerance, or signature mismatch. The reason codes are
 * for the operator's log — the HTTP response says only "unauthorized", so a
 * prober on the LAN learns nothing about which check tripped.
 */
export function verifySignedRequest(registry, { method, path, body, headers }, { now = Date.now } = {}) {
  const early = preverifySignedRequest(registry, headers, { now })
  if (!early.ok) return early
  const { device, timestamp, signature } = early

  const expected = signRequest(device.secret, buildSignaturePayload({ method, path, timestamp, body }))
  const expectedBuffer = Buffer.from(expected, "utf8")
  const actualBuffer = Buffer.from(signature, "utf8")
  if (expectedBuffer.length !== actualBuffer.length || !timingSafeEqual(expectedBuffer, actualBuffer)) {
    return { ok: false, reason: "signature_mismatch" }
  }

  return { ok: true, device }
}

/**
 * The checks that need no body: headers present, device paired, timestamp
 * well-formed and inside the skew window. The server runs them BEFORE it reads
 * a write's body, so an unpaired caller or a stale replay is refused without a
 * single body byte being buffered or hashed; `verifySignedRequest` runs them
 * again and then checks the HMAC over the exact bytes received.
 */
export function preverifySignedRequest(registry, headers, { now = Date.now } = {}) {
  const read = (name) => {
    const value = typeof headers?.get === "function" ? headers.get(name) : headers?.[name]
    return typeof value === "string" ? value : ""
  }

  const deviceId = read(DEVICE_ID_HEADER).trim()
  const timestamp = read(DEVICE_TIMESTAMP_HEADER).trim()
  const signature = read(DEVICE_SIGNATURE_HEADER).trim()
  if (!deviceId || !timestamp || !signature) return { ok: false, reason: "missing_device_headers" }

  const device = registry.devices.find((candidate) => candidate.deviceId === deviceId)
  if (!device) return { ok: false, reason: "unknown_device" }

  if (!/^\d+$/.test(timestamp)) return { ok: false, reason: "timestamp_malformed" }
  const skew = Math.abs(now() - Number(timestamp))
  if (skew > SIGNATURE_SKEW_TOLERANCE_MS) return { ok: false, reason: "timestamp_out_of_tolerance" }
  return { ok: true, device, timestamp, signature }
}

/** Stamp a successful request onto the device record (for the operator's UI). */
export function touchDevice(registry, deviceId, { now = Date.now } = {}) {
  return {
    ...registry,
    devices: registry.devices.map((device) =>
      device.deviceId === deviceId ? { ...device, lastSeenAt: now() } : device),
  }
}
