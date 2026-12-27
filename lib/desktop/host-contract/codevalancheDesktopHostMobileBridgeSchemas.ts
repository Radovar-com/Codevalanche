import { deviceNameUnits as MAX_DEVICE_NAME_LENGTH, listedDeviceKeys, type ListedDevice } from "../../generated/contracts/desktop-host/device-receipts.ts"
import { hostDisplayLength } from "../../generated/contracts/desktop-display-bounds.ts"
import {
  pairingResult, pairingErrors, MobileStateKeys, AccessActivationKeys, STATE_ERRORS, STATE_ERROR_DETAILS, AccessChangedKeys,
  accessErrors, approveErrors, bridgeStatuses, delegations, failedStatuses, maxEndpointLength, maxEndpoints, maxListedDevices,
  maxQrPayloadLength, pairingStates, renameErrors, revokeAllErrors, transports, stateScope, type PairingState, type AccessChanged,
} from "../../generated/contracts/desktop-host/bridge-display.ts"
import { DevicesRemovedKeys, type DevicesRemoved, DeviceRemovedKeys, DeviceAlreadyRemovedKeys, type DeviceRemoved, type DeviceAlreadyRemoved } from "../../generated/contracts/desktop-host/device-receipts.ts"
import { DeviceApprovedKeys, type DeviceApproved, DeviceRenamedKeys, DevicesListedKeys, type DeviceRenamed, type DevicesListed } from "../../generated/contracts/desktop-host/device-receipts.ts"
import { isBoundedArray, readExactSerializableArray } from "../../core/readExactSerializableArray.ts"
import { readExactSerializableRecordOrNull as readExactSerializableRecord } from "./readExactSerializableRecord.ts"

// ---------------------------------------------------------------------------
// Cutover completion — the remaining mobile-bridge methods.
//
// Observed in the retired Electron `mobile-bridge.cjs` (ported to desktop/bridge/host.mjs)
// (`installCodevalancheDesktopMobileBridgeIpc` for the request wrapping and the
// sender refusal, `getState` / `openPairing` / `listDevices` / `revokeDevice` /
// `readAudit` for the answers), plus the bridge runtime those answers come
// from: `desktop/bridge/server.mjs` (the device projection),
// `desktop/bridge/pairing.mjs` (the device-id shape) and `codevalanche-phone-bridge/src/audit.rs` (the audit envelope,
// its closed outcome vocabulary and its 200-entry read ceiling).
//
// The schemas below define the cutover contract at the Tauri boundary.
// ---------------------------------------------------------------------------

export type CodevalancheDesktopMobileBridgeDevice = Readonly<ListedDevice>

/** Devices screen: the owner's new name for one paired device. */
export type CodevalancheDesktopMobileBridgeRenameDeviceRequest = {
  readonly deviceId: string
  readonly name: string
}

export type CodevalancheDesktopMobileBridgeDeviceRequest = {
  readonly deviceId: string
}

/** `dev_` plus 8 random bytes as lower hex — `enrolDevice` in pairing.mjs. */
const DEVICE_ID_PATTERN = /^dev_[0-9a-f]{16}$/u
const MAX_SAFE_MS = Number.MAX_SAFE_INTEGER
const SPKI_SHA256_BASE64 = /^[A-Za-z0-9+/]{43}=$/u
/** The 4-digit number both PCs show while one waits for approval. */
const MATCH_NUMBER_PATTERN = /^[0-9]{4}$/u
/** The one-line pairing key for a PC: `cva-pair:` + base64url of `qrPayload`. */
const PAIRING_KEY_PREFIX = "cva-pair:"
/** `mintPairingCode`: six digits, zero-padded. */
const PAIRING_CODE_PATTERN = /^[0-9]{6}$/u

const MOBILE_BRIDGE_STATE_ERRORS: ReadonlySet<string> = new Set(STATE_ERRORS)
const MOBILE_BRIDGE_ERROR_DETAILS: ReadonlySet<string> = new Set(STATE_ERROR_DETAILS)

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
  if (!isBoundedText(value, maxEndpointLength)) return false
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
  if (typeof value !== "string" || value.trim() !== value || HOST_NAME_FORBIDDEN.test(value) || /^[0-9.]+$/u.test(value)) return false
  const length = [...value].length
  return length >= hostDisplayLength.min && length <= hostDisplayLength.max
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
  if (!isBoundedText(text, maxQrPayloadLength)) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return false
  }
  const qrKeys = ["v", "bridgeId", "tls", "endpoints", "nonce", "code", "expiresAt"] as const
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
  const payloadEndpoints = readExactSerializableArray(payload?.endpoints, maxEndpoints)
  const resultEndpoints = readExactSerializableArray(endpoints, maxEndpoints)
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

type UnreadDevice = Partial<Record<keyof ListedDevice, unknown>> & Record<typeof listedDeviceKeys[number], unknown>

function isCodevalancheDesktopMobileBridgeDevice(
  value: unknown,
): value is CodevalancheDesktopMobileBridgeDevice {
  const keys = listedDeviceKeys
  // The platform and the kind are the optional keys, and only known values
  // cross. A PC waiting for approval adds `approval` and `matchNumber` together.
  let record: UnreadDevice | null = null
  for (const waiting of [[], ["approval", "matchNumber"]] as const) {
    for (const optional of [[], ["platform"], ["deviceKind"], ["platform", "deviceKind"]] as const) {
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

type AccessError = typeof accessErrors[number]
function isUnauthorized(value: unknown): boolean {
  const record = readExactSerializableRecord(value, ["ok", "error"])
  return record?.ok === false && record.error === ("unauthorized_sender" satisfies AccessError)
}

/**
 * The phone companion preview flag's refusal (lib/desktop/codevalancheFeatureFlags.ts),
 * the same closed two-key envelope on every method, mirroring the shell's
 * `is_feature_disabled_result` in the shell's mobile bridge command module
 * (desktop/src-tauri/src/commands).
 */
function isCodevalancheDesktopMobileBridgeFeatureDisabledResult(value: unknown): boolean {
  const record = readExactSerializableRecord(value, ["ok", "error"])
  return record?.ok === false && record.error === ("feature_disabled" satisfies AccessError)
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
  const trial = readExactSerializableRecord(value, AccessActivationKeys)
  if (trial?.temporary === true) return isEpochMs(trial.expiresAt)
  return trial?.temporary === false && trial.expiresAt === null
}

function isCodevalancheDesktopMobileBridgeStateRequest(value: unknown): boolean {
  return value === null || readExactSerializableRecord(value, ["scope"])?.scope === stateScope
}

// Phone callers always get the original LAN contract. The scope of the read
// is never inferred from an address supplied by the responding listener.
export function isCodevalancheDesktopMobileBridgeStateResult(value: unknown, request: unknown = null): boolean {
  if (!isCodevalancheDesktopMobileBridgeStateRequest(request)) return false
  if (isUnauthorized(value) || isCodevalancheDesktopMobileBridgeFeatureDisabledResult(value)) return true
  const base = MobileStateKeys
  // `pairing` is present only on the LAN transport, and `error` / `errorDetail`
  // only when there is one, so the envelope has a small closed set of key sets
  // rather than optional fields the producer could invent.
  const record = readExactSerializableRecord(value, base)
    ?? readExactSerializableRecord(value, [...base, "error"])
    ?? readExactSerializableRecord(value, [...base, "error", "errorDetail"])
  if (!record) return false
  if (typeof record.status !== "string" || !bridgeStatuses.has(record.status)) return false
  if (record.ok !== !failedStatuses.has(record.status)) return false
  if (typeof record.accessEnabled !== "boolean") return false
  if (!isAccessActivation(record.accessActivation)) return false
  // Only a standing decision can be a trial. "Off, and expiring" is not a state
  // the authority can be in, and a card that rendered it would offer a countdown
  // on a transport nobody enabled.
  if (record.accessEnabled !== true && (record.accessActivation as { temporary?: unknown }).temporary === true) {
    return false
  }
  if (typeof record.delegation !== "string" || !delegations.has(record.delegation)) {
    return false
  }
  if (!isCount(record.port) || (record.port as number) < 1 || (record.port as number) > 65_535) return false
  if (!isBoundedArray(record.endpoints, maxEndpoints, isBridgeEndpoint)) return false
  const endpoints = readExactSerializableArray(record.endpoints, maxEndpoints)
  if (!endpoints) return false
  // A bridge that is not ready advertises nothing: an endpoint the phone cannot
  // reach is worse than no endpoint.
  if (record.status !== "ready" && (record.endpoints as readonly unknown[]).length > 0) return false
  if (!isCount(record.deviceCount)) return false
  if (record.lastAuditAt !== null && !isEpochMs(record.lastAuditAt)) return false
  if (typeof record.transport !== "string" || !transports.has(record.transport)) {
    return false
  }
  if (record.boundHost !== "127.0.0.1" && record.boundHost !== "0.0.0.0") return false
  if (
    "pairing" in record
    && !(typeof record.pairing === "string" && pairingStates.has(record.pairing))
  ) return false
  if (request !== null) {
    // The PC listener stays on this computer and advertises nothing until a
    // pairing window is open or a PC is paired; on the LAN it says so exactly
    // as the phone listener does.
    if (record.boundHost === "127.0.0.1" && endpoints.length !== 0) return false
    if (record.boundHost === "0.0.0.0" && (
      record.status !== "ready" || record.pairing !== ("available" satisfies PairingState) || endpoints.length === 0
    )) return false
  } else if (record.pairing === ("available" satisfies PairingState)) {
    if (record.status !== "ready" || record.boundHost !== "0.0.0.0" || endpoints.length === 0) return false
  }
  if (record.pairing === ("requires_tls" satisfies PairingState)) {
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
  const failed = failedStatuses.has(record.status)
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
type CodevalancheDesktopMobileBridgeAccessResult =
  | AccessChanged
  | { readonly ok: false; readonly error: typeof accessErrors[number] }

const MOBILE_BRIDGE_ACCESS_ERRORS: ReadonlySet<string> = new Set(accessErrors)

export function isCodevalancheDesktopMobileBridgeAccessResult(
  value: unknown,
  expected: boolean,
): value is CodevalancheDesktopMobileBridgeAccessResult {
  const success = readExactSerializableRecord(value, AccessChangedKeys)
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
  // `pairingKey` only while PCs may pair, and only the key of this payload.
  const success = readExactSerializableRecord(value, pairingResult.required)
    ?? readExactSerializableRecord(value, pairingResult.extended)
  if (
    success?.ok === true
    && typeof success.code === "string"
    && PAIRING_CODE_PATTERN.test(success.code)
    && isEpochMs(success.expiresAt)
    && isBoundedArray(success.endpoints, maxEndpoints, isBridgeEndpoint)
    && Array.isArray(success.endpoints)
    && success.endpoints.length > 0
    && isBoundedText(success.qrPayload, maxQrPayloadLength)
    && isCompletePairingPayload(success.qrPayload, success.code, success.expiresAt, success.endpoints)
    && (!("pairingKey" in success) || success.pairingKey === codevalanchePairingKeyOf(success.qrPayload))
  ) return true

  const failure = readExactSerializableRecord(value, pairingResult.failure)
  return failure?.ok === false
    && typeof failure.error === "string"
    && pairingErrors.has(failure.error)
}

export function isDevicesListed(value: unknown): value is DevicesListed<CodevalancheDesktopMobileBridgeDevice> {
  const success = readExactSerializableRecord(value, DevicesListedKeys)
  return success?.ok === true
    && isBoundedArray(success.devices, maxListedDevices, isCodevalancheDesktopMobileBridgeDevice)
}

function isCodevalancheDesktopMobileBridgeListDevicesResult(value: unknown): boolean {
  if (isCodevalancheDesktopMobileBridgeFeatureDisabledResult(value)) return true
  if (isDevicesListed(value)) return true

  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false
    && (failure.error === ("unauthorized_sender" satisfies AccessError) || failure.error === ("bridge_not_ready" satisfies AccessError))
}

export function isDeviceRemoved(value: unknown): value is DeviceRemoved | DeviceAlreadyRemoved {
  const revoked = readExactSerializableRecord(value, DeviceRemovedKeys)
  if (
    revoked?.ok === true
    && isCount(revoked.deviceCount)
    && typeof revoked.pushTokenRemoved === "boolean"
  ) return true

  const alreadyRevoked = readExactSerializableRecord(
    value,
    DeviceAlreadyRemovedKeys,
  )
  if (
    alreadyRevoked?.ok === true
    && isCount(alreadyRevoked.deviceCount)
    && alreadyRevoked.accessAlreadyRevoked === true
    && typeof alreadyRevoked.pushTokenRemoved === "boolean"
  ) return true

  return false
}

export function isDeviceRenamed(value: unknown): value is DeviceRenamed {
  const renamed = readExactSerializableRecord(value, DeviceRenamedKeys)
  return renamed?.ok === true && isCodevalancheDesktopMobileBridgeDeviceRename(renamed.name)
}

function isCodevalancheDesktopMobileBridgeRenameDeviceResult(value: unknown): boolean {
  if (isCodevalancheDesktopMobileBridgeFeatureDisabledResult(value)) return true
  if (isDeviceRenamed(value)) return true
  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false
    && typeof failure.error === "string"
    && renameErrors.has(failure.error)
}

/** "Allow" on a PC waiting for approval: nothing but the answer. */
export function isDeviceApproved(value: unknown): value is DeviceApproved {
  return readExactSerializableRecord(value, DeviceApprovedKeys)?.ok === true
}

function isCodevalancheDesktopMobileBridgeApproveDeviceResult(value: unknown): boolean {
  if (isCodevalancheDesktopMobileBridgeFeatureDisabledResult(value)) return true
  if (isDeviceApproved(value)) return true
  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false
    && typeof failure.error === "string"
    && approveErrors.has(failure.error)
}

/** "Revoke all others": counts only — never the ids of what was removed. */
export function isDevicesRemoved(value: unknown): value is DevicesRemoved {
  const revoked = readExactSerializableRecord(value, DevicesRemovedKeys)
  return revoked?.ok === true
    && isCount(revoked.deviceCount)
    && isCount(revoked.revokedCount)
    && isCount(revoked.pushTokensRemoved)
}

function isCodevalancheDesktopMobileBridgeRevokeAllDevicesResult(value: unknown): boolean {
  if (isCodevalancheDesktopMobileBridgeFeatureDisabledResult(value)) return true
  if (isDevicesRemoved(value)) return true
  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false
    && typeof failure.error === "string"
    && revokeAllErrors.has(failure.error)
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
