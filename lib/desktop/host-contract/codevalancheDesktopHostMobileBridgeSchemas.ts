import { readExactSerializableRecordOrNull as readExactSerializableRecord } from "./readExactSerializableRecord.ts"

// ---------------------------------------------------------------------------
// Cutover completion — the remaining mobile-bridge methods.
//
// Observed in the retired Electron `mobile-bridge.cjs` (ported to desktop/bridge/host.mjs)
// (`installCodevalancheDesktopMobileBridgeIpc` for the request wrapping and the
// sender refusal, `getState` / `openPairing` / `listDevices` / `revokeDevice` /
// `readAudit` for the answers), plus the bridge runtime those answers come
// from: `desktop/bridge/server.mjs` (the device projection),
// `desktop/bridge/pairing.mjs` (the device-id shape) and `desktop/bridge/audit.mjs` (the audit envelope, its
// closed outcome vocabulary and its 200-entry read ceiling).
//
// The schemas below define the cutover contract at the Tauri boundary.
// ---------------------------------------------------------------------------

export type CodevalancheDesktopMobileBridgeDevice = {
  readonly deviceId: string
  readonly name: string
  readonly createdAt: number
  readonly lastSeenAt: number
  /** Owner, 12 Oct 2026: the phone's real platform, when the bridge learned it. */
  readonly platform?: "android" | "ios"
  /** What the record says the device is; absent for an unclassified old record.
   * `pc`: another Codevalanche desktop (several PCs, 18 Dec 2026). */
  readonly deviceKind?: "phone" | "browser" | "pc"
  /** Only on a PC the owner has not allowed yet, together with `matchNumber`. */
  readonly approval?: "pending"
  /** The 4 digits both PCs show while this one waits for approval. */
  readonly matchNumber?: string
}

/** Devices screen: the owner's new name for one paired device. */
export type CodevalancheDesktopMobileBridgeRenameDeviceRequest = {
  readonly deviceId: string
  readonly name: string
}

export type CodevalancheDesktopMobileBridgeDeviceRequest = {
  readonly deviceId: string
}

type CodevalancheDesktopMobileBridgeReadAuditRequest = {
  readonly limit: number
}

/** `dev_` plus 8 random bytes as lower hex — `enrolDevice` in pairing.mjs. */
const DEVICE_ID_PATTERN = /^dev_[0-9a-f]{16}$/u
/** `enrolDevice` slices the name to 64 characters. */
const MAX_DEVICE_NAME_LENGTH = 64
/** `BRIDGE_AUDIT_READ_LIMIT` in audit.mjs. */
const MAX_AUDIT_ENTRIES = 200
const MAX_DEVICES = 256
const MAX_ENDPOINTS = 32
const MAX_ENDPOINT_LENGTH = 2_048
const MAX_QR_PAYLOAD_LENGTH = 8_192
const MAX_ROUTE_ID_LENGTH = 128
const MAX_DECISION_LENGTH = 128
const MAX_RUN_ID_LENGTH = 128
const MAX_SAFE_MS = Number.MAX_SAFE_INTEGER
const SHA256_HEX = /^[0-9a-f]{64}$/u
const SPKI_SHA256_BASE64 = /^[A-Za-z0-9+/]{43}=$/u
/** The 4-digit number both PCs show while one waits for approval. */
const MATCH_NUMBER_PATTERN = /^[0-9]{4}$/u
/** The one-line pairing key for a PC: `cva-pair:` + base64url of `qrPayload`. */
const PAIRING_KEY_PREFIX = "cva-pair:"
/** `mintPairingCode`: six digits, zero-padded. */
const PAIRING_CODE_PATTERN = /^[0-9]{6}$/u

/**
 * The TRANSPORT's states. Not the owner's decision, which is `accessEnabled`.
 *
 * `disabled` is the inert authority: no certificate, no helper, no socket, and
 * nothing but an explicit enable may leave it. `blocked` is a transport that
 * could not come up under a decision that still stands — a busy port, a refused
 * permission — and is reversible; `error` is terminal. Keeping them apart is
 * what lets the card offer "retry" for one and "connect your phone" for the
 * other instead of one shrug for both.
 */
const MOBILE_BRIDGE_STATUSES: ReadonlySet<string> = new Set([
  "disabled",
  "stopped",
  "starting",
  "ready",
  "stopping",
  "blocked",
  "error",
])
/** The statuses that carry an error and are not `ok`. */
const MOBILE_BRIDGE_FAILED_STATUSES: ReadonlySet<string> = new Set(["blocked", "error"])
/**
 * Which account this bridge may act for.
 *
 * `local-owner` is the shell's own per-install identity, handed down only on
 * the `SessionAuthority::LocalOwner` branch. `unavailable` is the honest answer
 * under Accounts: the bridge has no delegated identity, the sidecar's
 * session-gated routes refuse it, and the card must say so rather than
 * presenting a link that 401s every protected operation.
 */
const MOBILE_BRIDGE_DELEGATIONS: ReadonlySet<string> = new Set(["local-owner", "unavailable"])
/** `lan_relay`: LAN plus the connected outbound companion relay (host.mjs). */
const MOBILE_BRIDGE_TRANSPORTS: ReadonlySet<string> = new Set(["lan", "lan_relay"])
const MOBILE_BRIDGE_PAIRING_STATES: ReadonlySet<string> = new Set(["available", "requires_tls"])
/** `BRIDGE_AUDIT_OUTCOMES` in audit.mjs. `scopes_changed` and
 * `writes_gate_changed` are retired but stay readable in older chains. */
const MOBILE_BRIDGE_AUDIT_OUTCOMES: ReadonlySet<string> = new Set([
  "device_paired",
  "device_revoked",
  "scopes_changed",
  "write_relayed",
  "write_detached",
  "write_refused",
  "write_unknown",
  "replay_refused",
  "writes_gate_changed",
  // A PC the owner allowed on this PC (phase 2, 18 Dec 2026).
  "device_approved",
])
const MOBILE_BRIDGE_PAIRING_ERRORS: ReadonlySet<string> = new Set([
  "unauthorized_sender",
  "bridge_not_ready",
  "remote_relay_not_configured",
  "remote_relay_unavailable",
  "lan_pairing_requires_tls",
  "lan_pairing_envelope_unavailable",
  "lan_pairing_no_network",
  "lan_pairing_nonce_unavailable",
  "lan_pairing_envelope_invalid",
])
const MOBILE_BRIDGE_REVOKE_ERRORS: ReadonlySet<string> = new Set([
  "unauthorized_sender",
  "bridge_not_ready",
  "device_id_invalid",
  "device_not_found",
  "device_registry_revoke_failed",
  "push_token_store_unavailable",
  "push_token_revoke_failed",
])
const MOBILE_BRIDGE_RENAME_ERRORS: ReadonlySet<string> = new Set([
  "unauthorized_sender",
  "bridge_not_ready",
  "device_id_invalid",
  "device_name_invalid",
  "device_not_found",
  "device_registry_rename_failed",
])
const MOBILE_BRIDGE_APPROVE_ERRORS: ReadonlySet<string> = new Set([
  "unauthorized_sender",
  "bridge_not_ready",
  "device_id_invalid",
  "device_not_found",
  "device_registry_approve_failed",
])
const MOBILE_BRIDGE_REVOKE_ALL_ERRORS: ReadonlySet<string> = new Set([
  "unauthorized_sender",
  "bridge_not_ready",
  "device_registry_revoke_failed",
])
const MOBILE_BRIDGE_STATE_ERRORS: ReadonlySet<string> = new Set([
  "invalid_configuration",
  "port_in_use",
  "bridge_module_missing",
  "registry_unreadable",
  "remote_relay_unavailable",
  "unknown",
])
const MOBILE_BRIDGE_ERROR_DETAILS: ReadonlySet<string> = new Set([
  "bridge_tls_options_invalid",
  "bridge_tls_material_unreadable",
  "bridge_start_failed",
  "bridge_request_failed",
  "node_runtime_unresolved",
  "bridge_host_absent",
  "host_lock_poisoned",
  "host_unavailable",
  "host_spawn_failed",
  "host_write_failed",
  "host_timeout",
  "host_exited",
  "host_frame_invalid",
  "host_cancelled",
  "shell_stopping",
])
const MOBILE_BRIDGE_AUDIT_ERRORS: ReadonlySet<string> = new Set([
  "unauthorized_sender",
  "bridge_not_ready",
  "audit_unreadable",
  "audit_chain_invalid",
])

function readExactSerializableArray(
  value: unknown,
  maximumLength: number,
): readonly unknown[] | null {
  try {
    if (!Array.isArray(value) || value.length > maximumLength) return null
    if (Object.getPrototypeOf(value) !== Array.prototype) return null
    const keys = Reflect.ownKeys(value)
    if (
      keys.length !== value.length + 1
      || keys[value.length] !== "length"
      || keys.slice(0, -1).some((key, index) => key !== String(index))
    ) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const entries: unknown[] = []
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = descriptors[String(index)]
      if (!descriptor || descriptor.enumerable !== true || !("value" in descriptor)) return null
      entries.push(descriptor.value)
    }
    return entries
  } catch {
    return null
  }
}

function isBoundedArray(
  value: unknown,
  maximumLength: number,
  guard: (entry: unknown) => boolean,
): boolean {
  const entries = readExactSerializableArray(value, maximumLength)
  return entries !== null && entries.every(guard)
}

function isEpochMs(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_SAFE_MS
}

function isCount(value: unknown): value is number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= 0
    && value <= Number.MAX_SAFE_INTEGER
}

function isWellFormedUtf16(value: string): boolean {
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

function isBoundedText(value: unknown, maximumLength: number): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= maximumLength
    && !value.includes("\0")
    && isWellFormedUtf16(value)
}

/** An endpoint the phone is told to connect to must carry the pinned TLS channel. */
function isBridgeEndpoint(value: unknown): value is string {
  if (!isBoundedText(value, MAX_ENDPOINT_LENGTH)) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === "https:"
      && !parsed.username
      && !parsed.password
  } catch {
    return false
  }
}

function deriveBridgeId(pin: string): string | null {
  if (!SPKI_SHA256_BASE64.test(pin)) return null
  try {
    const decoded = globalThis.atob(pin)
    if (decoded.length !== 32) return null
    return Array.from(decoded.slice(0, 8), (character) =>
      character.charCodeAt(0).toString(16).padStart(2, "0")).join("")
  } catch {
    return null
  }
}

// eslint-disable-next-line no-control-regex
const HOST_NAME_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029/\\@:]/u
/** The QR's optional `hostName`: 1–64 characters, nothing that looks like an address. */
function isPairingHostName(value: unknown): boolean {
  return typeof value === "string" && value.trim() === value && !HOST_NAME_FORBIDDEN.test(value)
    && !/^[0-9.]+$/u.test(value) && [...value].length >= 1 && [...value].length <= 64
}

const RELAY_ID = /^[A-Za-z0-9_-]{1,128}$/u
/** `{v:1,url,roomId,pairDeviceId,epoch}`, the exact shape the phone parses. */
function isRelayQrDescriptor(value: unknown): boolean {
  const relay = readExactSerializableRecord(value, ["v", "url", "roomId", "pairDeviceId", "epoch"])
  if (!relay || relay.v !== 1 || typeof relay.roomId !== "string" || !RELAY_ID.test(relay.roomId)
    || typeof relay.pairDeviceId !== "string" || !RELAY_ID.test(relay.pairDeviceId)
    || typeof relay.epoch !== "number" || !Number.isSafeInteger(relay.epoch) || relay.epoch < 1
    || typeof relay.url !== "string" || relay.url.length > 2048 || relay.url.includes("#")) return false
  try {
    const url = new URL(relay.url)
    return url.protocol === "wss:" && !url.username && !url.password && !url.search
      && url.pathname === `/v1/companion-relay/${relay.roomId}` && url.href === relay.url
  } catch {
    return false
  }
}

function isCompletePairingPayload(
  text: unknown,
  code: unknown,
  expiresAt: unknown,
  endpoints: unknown,
): boolean {
  if (!isBoundedText(text, MAX_QR_PAYLOAD_LENGTH)) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return false
  }
  const qrKeys = ["v", "bridgeId", "tls", "endpoints", "nonce", "code", "expiresAt"]
  // `relay` is added by the host only while the companion relay is connected.
  // Optional: `relay` while the companion relay is connected, `hostName` (the
  // PC's name the phone shows before pairing).
  const payload = readExactSerializableRecord(parsed, qrKeys)
    ?? readExactSerializableRecord(parsed, [...qrKeys, "relay"])
    ?? readExactSerializableRecord(parsed, [...qrKeys, "hostName"])
    ?? readExactSerializableRecord(parsed, [...qrKeys, "hostName", "relay"])
  if (payload && "relay" in payload && !isRelayQrDescriptor(payload.relay)) return false
  if (payload && "hostName" in payload && !isPairingHostName(payload.hostName)) return false
  const tls = readExactSerializableRecord(payload?.tls, ["spkiSha256"])
  const payloadEndpoints = readExactSerializableArray(payload?.endpoints, MAX_ENDPOINTS)
  const resultEndpoints = readExactSerializableArray(endpoints, MAX_ENDPOINTS)
  if (!payload || !tls || !payloadEndpoints || !resultEndpoints) return false
  const pin = tls.spkiSha256
  return payload.v === 3
    && typeof pin === "string"
    && payload.bridgeId === deriveBridgeId(pin)
    && typeof payload.nonce === "string"
    && /^[0-9a-f]{64}$/u.test(payload.nonce)
    && payload.code === code
    && payload.expiresAt === expiresAt
    && payloadEndpoints.length === resultEndpoints.length
    && payloadEndpoints.every((entry, index) => entry === resultEndpoints[index] && isBridgeEndpoint(entry))
}

function isCodevalancheDesktopMobileBridgeDevice(
  value: unknown,
): value is CodevalancheDesktopMobileBridgeDevice {
  const keys = ["deviceId", "name", "createdAt", "lastSeenAt"]
  // The platform and the kind are the optional keys, and only known values
  // cross. A PC waiting for approval adds `approval` and `matchNumber` together.
  let record: Record<string, unknown> | null = null
  for (const waiting of [[], ["approval", "matchNumber"]]) {
    for (const optional of [[], ["platform"], ["deviceKind"], ["platform", "deviceKind"]]) {
      record ??= readExactSerializableRecord(value, [...keys, ...optional, ...waiting])
    }
  }
  return record !== null
    && (!("platform" in record) || record.platform === "android" || record.platform === "ios")
    && (!("deviceKind" in record) || record.deviceKind === "phone" || record.deviceKind === "browser" || record.deviceKind === "pc")
    && (!("approval" in record) || (
      record.approval === "pending"
      && record.deviceKind === "pc"
      && typeof record.matchNumber === "string"
      && MATCH_NUMBER_PATTERN.test(record.matchNumber)
    ))
    && typeof record.deviceId === "string"
    && DEVICE_ID_PATTERN.test(record.deviceId)
    && isBoundedText(record.name, MAX_DEVICE_NAME_LENGTH)
    && isEpochMs(record.createdAt)
    && isEpochMs(record.lastSeenAt)
}

function isCodevalancheDesktopMobileBridgeDeviceRequest(
  value: unknown,
): value is CodevalancheDesktopMobileBridgeDeviceRequest {
  const record = readExactSerializableRecord(value, ["deviceId"])
  return typeof record?.deviceId === "string" && DEVICE_ID_PATTERN.test(record.deviceId)
}

/**
 * The owner's rename, as `normalizeDeviceRename` in pairing.mjs accepts it:
 * already trimmed, 1..64 UTF-16 units, well-formed, no control characters and
 * no bidirectional overrides or isolates.
 */
export function isCodevalancheDesktopMobileBridgeDeviceRename(value: unknown): value is string {
  return isBoundedText(value, MAX_DEVICE_NAME_LENGTH)
    && value.trim() === value
    && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value)
}

function isCodevalancheDesktopMobileBridgeRenameDeviceRequest(
  value: unknown,
): value is CodevalancheDesktopMobileBridgeRenameDeviceRequest {
  const record = readExactSerializableRecord(value, ["deviceId", "name"])
  return typeof record?.deviceId === "string"
    && DEVICE_ID_PATTERN.test(record.deviceId)
    && isCodevalancheDesktopMobileBridgeDeviceRename(record.name)
}

export function isCodevalancheDesktopMobileBridgeReadAuditRequest(
  value: unknown,
): value is CodevalancheDesktopMobileBridgeReadAuditRequest {
  const record = readExactSerializableRecord(value, ["limit"])
  return typeof record?.limit === "number"
    && Number.isInteger(record.limit)
    && record.limit >= 1
    && record.limit <= MAX_AUDIT_ENTRIES
}

function isUnauthorized(value: unknown): boolean {
  const record = readExactSerializableRecord(value, ["ok", "error"])
  return record?.ok === false && record.error === "unauthorized_sender"
}

/**
 * The phone companion preview flag's refusal (lib/desktop/codevalancheFeatureFlags.ts),
 * the same closed two-key envelope on every method, mirroring the shell's
 * `is_feature_disabled_result` in the shell's mobile bridge command module
 * (desktop/src-tauri/src/commands).
 */
function isCodevalancheDesktopMobileBridgeFeatureDisabledResult(value: unknown): boolean {
  const record = readExactSerializableRecord(value, ["ok", "error"])
  return record?.ok === false && record.error === "feature_disabled"
}

/**
 * WHETHER THE STANDING DECISION IS A TRIAL, AND WHEN IT RUNS OUT.
 *
 * `enable` from a state with no paired device is a trial: the owner said "let me
 * try", not "keep this open", so the AUTHORITY gives it the pairing window as a
 * deadline and turns it off itself if nothing pairs. This pair of fields is the
 * renderer's only view of that — it owns none of it. It used to own all of it
 * (`temporaryActivationRef` plus a pairing-expiry effect), which meant closing
 * Settings left the activation on with nobody watching the clock.
 *
 * `temporary: false` carries no deadline, because there is none to show.
 */
function isAccessActivation(value: unknown): boolean {
  const trial = readExactSerializableRecord(value, ["temporary", "expiresAt"])
  if (trial?.temporary === true) return isEpochMs(trial.expiresAt)
  return trial?.temporary === false && trial.expiresAt === null
}

function isCodevalancheDesktopMobileBridgeStateRequest(value: unknown): boolean {
  return value === null || readExactSerializableRecord(value, ["scope"])?.scope === "local_pc"
}

// Phone callers always get the original LAN contract. The scope of the read
// is never inferred from an address supplied by the responding listener.
export function isCodevalancheDesktopMobileBridgeStateResult(value: unknown, request: unknown = null): boolean {
  if (!isCodevalancheDesktopMobileBridgeStateRequest(request)) return false
  if (isUnauthorized(value) || isCodevalancheDesktopMobileBridgeFeatureDisabledResult(value)) return true
  const base = [
    "ok",
    "status",
    "accessEnabled",
    // Whether that decision is a trial the authority will expire, and when.
    "accessActivation",
    "delegation",
    "port",
    "endpoints",
    "deviceCount",
    "lastAuditAt",
    "transport",
    "boundHost",
    "pairing",
  ]
  // `pairing` is present only on the LAN transport, and `error` / `errorDetail`
  // only when there is one, so the envelope has a small closed set of key sets
  // rather than optional fields the producer could invent.
  const record = readExactSerializableRecord(value, base)
    ?? readExactSerializableRecord(value, [...base, "error"])
    ?? readExactSerializableRecord(value, [...base, "error", "errorDetail"])
  if (!record) return false
  if (typeof record.status !== "string" || !MOBILE_BRIDGE_STATUSES.has(record.status)) return false
  if (record.ok !== !MOBILE_BRIDGE_FAILED_STATUSES.has(record.status)) return false
  if (typeof record.accessEnabled !== "boolean") return false
  if (!isAccessActivation(record.accessActivation)) return false
  // Only a standing decision can be a trial. "Off, and expiring" is not a state
  // the authority can be in, and a card that rendered it would offer a countdown
  // on a transport nobody enabled.
  if (record.accessEnabled !== true && (record.accessActivation as { temporary?: unknown }).temporary === true) {
    return false
  }
  if (typeof record.delegation !== "string" || !MOBILE_BRIDGE_DELEGATIONS.has(record.delegation)) {
    return false
  }
  if (!isCount(record.port) || (record.port as number) < 1 || (record.port as number) > 65_535) return false
  if (!isBoundedArray(record.endpoints, MAX_ENDPOINTS, isBridgeEndpoint)) return false
  const endpoints = readExactSerializableArray(record.endpoints, MAX_ENDPOINTS)
  if (!endpoints) return false
  // A bridge that is not ready advertises nothing: an endpoint the phone cannot
  // reach is worse than no endpoint.
  if (record.status !== "ready" && (record.endpoints as readonly unknown[]).length > 0) return false
  if (!isCount(record.deviceCount)) return false
  if (record.lastAuditAt !== null && !isEpochMs(record.lastAuditAt)) return false
  if (typeof record.transport !== "string" || !MOBILE_BRIDGE_TRANSPORTS.has(record.transport)) {
    return false
  }
  if (record.boundHost !== "127.0.0.1" && record.boundHost !== "0.0.0.0") return false
  if (
    "pairing" in record
    && !(typeof record.pairing === "string" && MOBILE_BRIDGE_PAIRING_STATES.has(record.pairing))
  ) return false
  if (request !== null) {
    // The PC listener stays on this computer and advertises nothing until a
    // pairing window is open or a PC is paired; on the LAN it says so exactly
    // as the phone listener does.
    if (record.boundHost === "127.0.0.1" && endpoints.length !== 0) return false
    if (record.boundHost === "0.0.0.0" && (
      record.status !== "ready" || record.pairing !== "available" || endpoints.length === 0
    )) return false
  } else if (record.pairing === "available") {
    if (record.status !== "ready" || record.boundHost !== "0.0.0.0" || endpoints.length === 0) return false
  }
  if (record.pairing === "requires_tls") {
    if (record.boundHost !== "127.0.0.1" || endpoints.length !== 0) return false
  }
  if (
    "error" in record
    && !(typeof record.error === "string" && MOBILE_BRIDGE_STATE_ERRORS.has(record.error))
  ) return false
  if (
    "errorDetail" in record
    && !(typeof record.errorDetail === "string" && MOBILE_BRIDGE_ERROR_DETAILS.has(record.errorDetail))
  ) {
    return false
  }
  // An error belongs to exactly the statuses that fail. A `disabled` bridge is
  // not a broken one and must not present a remedy the owner has to act on.
  const failed = MOBILE_BRIDGE_FAILED_STATUSES.has(record.status)
  if (failed && !("error" in record)) return false
  if (!failed && "error" in record) return false
  if ("errorDetail" in record && !("error" in record)) return false
  return true
}

/**
 * `mobileBridge.enable` / `mobileBridge.disable`.
 *
 * A success states the decision it just made. The renderer switches the whole
 * card on it, so an enable that answered `accessEnabled: false` — or said
 * nothing — would leave the UI and the transport disagreeing about whether
 * remote access is on.
 */
type CodevalancheDesktopMobileBridgeAccessError =
  | "unauthorized_sender"
  | "access_settings_persist_failed"
  | "access_change_failed"
  | "bridge_not_ready"
  | "feature_disabled"

type CodevalancheDesktopMobileBridgeAccessResult =
  | { readonly ok: true; readonly accessEnabled: boolean }
  | { readonly ok: false; readonly error: CodevalancheDesktopMobileBridgeAccessError }

const MOBILE_BRIDGE_ACCESS_ERRORS: ReadonlySet<string> = new Set([
  "unauthorized_sender",
  "access_settings_persist_failed",
  "access_change_failed",
  "bridge_not_ready",
  "feature_disabled",
])

export function isCodevalancheDesktopMobileBridgeAccessResult(
  value: unknown,
  expected: boolean,
): value is CodevalancheDesktopMobileBridgeAccessResult {
  const success = readExactSerializableRecord(value, ["ok", "accessEnabled"])
  if (success?.ok === true) return success.accessEnabled === expected
  const refusal = readExactSerializableRecord(value, ["ok", "error"])
  return refusal?.ok === false
    && typeof refusal.error === "string"
    && MOBILE_BRIDGE_ACCESS_ERRORS.has(refusal.error)
}

/** base64url without padding of the UTF-8 bytes, as the host encodes it. */
function base64UrlOfText(text: string): string {
  let binary = ""
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "")
}

/** The pairing key a PC pastes: exactly the QR payload, as one line. */
function codevalanchePairingKeyOf(qrPayload: string): string {
  return `${PAIRING_KEY_PREFIX}${base64UrlOfText(qrPayload)}`
}

function isCodevalancheDesktopMobileBridgeOpenPairingResult(value: unknown): boolean {
  if (isCodevalancheDesktopMobileBridgeFeatureDisabledResult(value)) return true
  const keys = ["ok", "code", "expiresAt", "endpoints", "qrPayload"]
  // `pairingKey` only while PCs may pair, and only the key of this payload.
  const success = readExactSerializableRecord(value, keys)
    ?? readExactSerializableRecord(value, [...keys, "pairingKey"])
  if (
    success?.ok === true
    && typeof success.code === "string"
    && PAIRING_CODE_PATTERN.test(success.code)
    && isEpochMs(success.expiresAt)
    && isBoundedArray(success.endpoints, MAX_ENDPOINTS, isBridgeEndpoint)
    && Array.isArray(success.endpoints)
    && success.endpoints.length > 0
    && isBoundedText(success.qrPayload, MAX_QR_PAYLOAD_LENGTH)
    && isCompletePairingPayload(success.qrPayload, success.code, success.expiresAt, success.endpoints)
    && (!("pairingKey" in success) || success.pairingKey === codevalanchePairingKeyOf(success.qrPayload))
  ) return true

  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false
    && typeof failure.error === "string"
    && MOBILE_BRIDGE_PAIRING_ERRORS.has(failure.error)
}

function isCodevalancheDesktopMobileBridgeListDevicesResult(value: unknown): boolean {
  if (isCodevalancheDesktopMobileBridgeFeatureDisabledResult(value)) return true
  const success = readExactSerializableRecord(value, ["ok", "devices"])
  if (
    success?.ok === true
    && isBoundedArray(success.devices, MAX_DEVICES, isCodevalancheDesktopMobileBridgeDevice)
  ) return true

  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false
    && (failure.error === "unauthorized_sender" || failure.error === "bridge_not_ready")
}

export function isCodevalancheDesktopMobileBridgeRevokeDeviceResult(value: unknown): boolean {
  const revoked = readExactSerializableRecord(value, ["ok", "deviceCount", "pushTokenRemoved"])
  if (
    revoked?.ok === true
    && isCount(revoked.deviceCount)
    && typeof revoked.pushTokenRemoved === "boolean"
  ) return true

  const alreadyRevoked = readExactSerializableRecord(
    value,
    ["ok", "deviceCount", "accessAlreadyRevoked", "pushTokenRemoved"],
  )
  if (
    alreadyRevoked?.ok === true
    && isCount(alreadyRevoked.deviceCount)
    && alreadyRevoked.accessAlreadyRevoked === true
    && typeof alreadyRevoked.pushTokenRemoved === "boolean"
  ) return true

  // The truthful partial outcome: access is gone, push cleanup is not.
  const partial = readExactSerializableRecord(
    value,
    ["ok", "error", "accessRevoked", "deviceCount"],
  )
  if (
    partial?.ok === false
    && typeof partial.error === "string"
    && MOBILE_BRIDGE_REVOKE_ERRORS.has(partial.error)
    && partial.accessRevoked === true
    && isCount(partial.deviceCount)
  ) return true

  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false
    && typeof failure.error === "string"
    && MOBILE_BRIDGE_REVOKE_ERRORS.has(failure.error)
}

function isCodevalancheDesktopMobileBridgeRenameDeviceResult(value: unknown): boolean {
  if (isCodevalancheDesktopMobileBridgeFeatureDisabledResult(value)) return true
  const renamed = readExactSerializableRecord(value, ["ok", "name"])
  if (renamed?.ok === true && isCodevalancheDesktopMobileBridgeDeviceRename(renamed.name)) return true
  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false
    && typeof failure.error === "string"
    && MOBILE_BRIDGE_RENAME_ERRORS.has(failure.error)
}

/** "Allow" on a PC waiting for approval: nothing but the answer. */
function isCodevalancheDesktopMobileBridgeApproveDeviceResult(value: unknown): boolean {
  if (isCodevalancheDesktopMobileBridgeFeatureDisabledResult(value)) return true
  const approved = readExactSerializableRecord(value, ["ok"])
  if (approved?.ok === true) return true
  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false
    && typeof failure.error === "string"
    && MOBILE_BRIDGE_APPROVE_ERRORS.has(failure.error)
}

/** "Revoke all others": counts only — never the ids of what was removed. */
function isCodevalancheDesktopMobileBridgeRevokeAllDevicesResult(value: unknown): boolean {
  if (isCodevalancheDesktopMobileBridgeFeatureDisabledResult(value)) return true
  const revoked = readExactSerializableRecord(value, ["ok", "deviceCount", "revokedCount", "pushTokensRemoved"])
  if (
    revoked?.ok === true
    && isCount(revoked.deviceCount)
    && isCount(revoked.revokedCount)
    && isCount(revoked.pushTokensRemoved)
  ) return true
  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false
    && typeof failure.error === "string"
    && MOBILE_BRIDGE_REVOKE_ALL_ERRORS.has(failure.error)
}

function isAuditEntry(value: unknown): boolean {
  const base = ["schema", "at", "deviceId", "routeId", "outcome", "previousHash", "sha256"]
  const record = readExactSerializableRecord(value, base)
    ?? readExactSerializableRecord(value, [...base, "runId"])
    ?? readExactSerializableRecord(value, [...base, "decision"])
    ?? readExactSerializableRecord(value, [...base, "runId", "decision"])
    ?? readExactSerializableRecord(value, [...base, "operationId"])
    ?? readExactSerializableRecord(value, [...base, "operationId", "runId"])
    ?? readExactSerializableRecord(value, [...base, "operationId", "decision"])
    ?? readExactSerializableRecord(value, [...base, "operationId", "runId", "decision"])
  if (!record) return false
  return record.schema === "codevalanche-mobile-bridge-audit-v1"
    && isEpochMs(record.at)
    // The append path writes an empty string when the device is absent, so an
    // empty device id is a real observed value rather than a hole.
    && typeof record.deviceId === "string"
    && (record.deviceId === "" || DEVICE_ID_PATTERN.test(record.deviceId))
    && typeof record.routeId === "string"
    && record.routeId.length <= MAX_ROUTE_ID_LENGTH
    && typeof record.outcome === "string"
    && MOBILE_BRIDGE_AUDIT_OUTCOMES.has(record.outcome)
    // The FIRST entry of a chain has nothing before it, and `createBridgeAuditLog`
    // writes `chain.tailHash`, which `verifyBridgeAuditChain` seeds as `null`.
    // Requiring a string here made this guard reject every fresh profile's audit
    // window. The producer cannot be changed to `""` instead: the value is
    // hashed into the entry, so an existing chain would stop verifying.
    && (record.previousHash === null
      || (typeof record.previousHash === "string"
        && (record.previousHash === "" || SHA256_HEX.test(record.previousHash))))
    && typeof record.sha256 === "string"
    && SHA256_HEX.test(record.sha256)
    && (!("runId" in record) || isBoundedText(record.runId, MAX_RUN_ID_LENGTH))
    && (!("decision" in record) || isBoundedText(record.decision, MAX_DECISION_LENGTH))
    && (!("operationId" in record) || (typeof record.operationId === "string"
      && /^[A-Za-z0-9_.:-]{1,128}$/u.test(record.operationId)))
}

function readAuditEntries(value: unknown): readonly Record<string, unknown>[] | null {
  const entries = readExactSerializableArray(value, MAX_AUDIT_ENTRIES)
  if (!entries || !entries.every(isAuditEntry)) return null
  return entries as readonly Record<string, unknown>[]
}

/** Validate the links visible in a bounded tail using its global start index. */
function isHealthyAuditWindow(entries: readonly Record<string, unknown>[], total: number): boolean {
  if (total < entries.length) return false
  if (entries.length === 0) return total === 0
  const startIndex = total - entries.length
  for (let index = 0; index < entries.length; index += 1) {
    const globalIndex = startIndex + index
    const previousHash = entries[index]?.previousHash
    if (globalIndex === 0) {
      if (previousHash !== null) return false
    } else if (!(typeof previousHash === "string" && SHA256_HEX.test(previousHash))) {
      return false
    }
    if (index > 0 && previousHash !== entries[index - 1]?.sha256) return false
  }
  return true
}

export function isCodevalancheDesktopMobileBridgeReadAuditResult(value: unknown): boolean {
  if (isCodevalancheDesktopMobileBridgeFeatureDisabledResult(value)) return true
  const healthy = readExactSerializableRecord(value, ["ok", "entries", "total", "chainValid"])
  const healthyEntries = healthy ? readAuditEntries(healthy.entries) : null
  if (
    healthy?.ok === true
    && healthyEntries !== null
    && isCount(healthy.total)
    && healthy.chainValid === true
    && isHealthyAuditWindow(healthyEntries, healthy.total as number)
  ) return true

  // A broken chain still returns what survives, and says so loudly.
  const corrupt = readExactSerializableRecord(
    value,
    ["ok", "entries", "total", "chainValid", "corruptIndex", "error"],
  )
  const corruptEntries = corrupt ? readAuditEntries(corrupt.entries) : null
  if (
    corrupt?.ok === false
    && corruptEntries !== null
    && isCount(corrupt.total)
    && (corrupt.total as number) >= corruptEntries.length
    && corrupt.chainValid === false
    && isCount(corrupt.corruptIndex)
    && (corrupt.corruptIndex as number) < (corrupt.total as number)
    && corrupt.error === "audit_chain_invalid"
  ) return true

  const unreadable = readExactSerializableRecord(
    value,
    ["ok", "error", "entries", "total", "chainValid"],
  )
  if (
    unreadable?.ok === false
    && unreadable.error === "audit_unreadable"
    && isBoundedArray(unreadable.entries, 0, () => false)
    && unreadable.total === 0
    && unreadable.chainValid === false
  ) return true

  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false
    && typeof failure.error === "string"
    && MOBILE_BRIDGE_AUDIT_ERRORS.has(failure.error)
}

export const CODEVALANCHE_DESKTOP_MOBILE_BRIDGE_CUTOVER_SCHEMA_IDS = Object.freeze({
  "mobileBridge.approveDevice": Object.freeze([
    "CodevalancheDesktopMobileBridgeDeviceRequest",
    "CodevalancheDesktopMobileBridgeApproveDeviceResult",
  ]),
  "mobileBridge.disable": Object.freeze([
    "CodevalancheDesktopMobileBridgeEmptyRequest",
    "CodevalancheDesktopMobileBridgeAccessResult",
  ]),
  "mobileBridge.enable": Object.freeze([
    "CodevalancheDesktopMobileBridgeEmptyRequest",
    "CodevalancheDesktopMobileBridgeAccessResult",
  ]),
  "mobileBridge.getState": Object.freeze([
    "CodevalancheDesktopMobileBridgeStateRequest",
    "CodevalancheDesktopMobileBridgeStateResult",
  ]),
  "mobileBridge.listDevices": Object.freeze([
    "CodevalancheDesktopMobileBridgeEmptyRequest",
    "CodevalancheDesktopMobileBridgeListDevicesResult",
  ]),
  "mobileBridge.openPairing": Object.freeze([
    "CodevalancheDesktopMobileBridgeEmptyRequest",
    "CodevalancheDesktopMobileBridgeOpenPairingResult",
  ]),
  "mobileBridge.readAudit": Object.freeze([
    "CodevalancheDesktopMobileBridgeReadAuditRequest",
    "CodevalancheDesktopMobileBridgeReadAuditResult",
  ]),
  "mobileBridge.renameDevice": Object.freeze([
    "CodevalancheDesktopMobileBridgeRenameDeviceRequest",
    "CodevalancheDesktopMobileBridgeRenameDeviceResult",
  ]),
  "mobileBridge.revokeAllDevices": Object.freeze([
    "CodevalancheDesktopMobileBridgeEmptyRequest",
    "CodevalancheDesktopMobileBridgeRevokeAllDevicesResult",
  ]),
  "mobileBridge.revokeDevice": Object.freeze([
    "CodevalancheDesktopMobileBridgeDeviceRequest",
    "CodevalancheDesktopMobileBridgeRevokeDeviceResult",
  ]),
})

/** The checks the parity corpus shared with the shell and the phone reads. */
export const CODEVALANCHE_MOBILE_BRIDGE_PARITY_GUARDS = {
  codevalanchePairingKeyOf,
  isCodevalancheDesktopMobileBridgeApproveDeviceResult,
  isCodevalancheDesktopMobileBridgeDevice,
  isCodevalancheDesktopMobileBridgeDeviceRequest,
  isCodevalancheDesktopMobileBridgeListDevicesResult,
  isCodevalancheDesktopMobileBridgeOpenPairingResult,
  isCodevalancheDesktopMobileBridgeRenameDeviceRequest,
  isCodevalancheDesktopMobileBridgeRenameDeviceResult,
  isCodevalancheDesktopMobileBridgeRevokeAllDevicesResult,
  isCodevalancheDesktopMobileBridgeStateRequest,
} as const
