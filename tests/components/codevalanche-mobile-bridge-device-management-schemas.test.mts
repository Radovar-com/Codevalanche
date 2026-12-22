import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { CODEVALANCHE_DESKTOP_MOBILE_BRIDGE_CUTOVER_SCHEMA_IDS, CODEVALANCHE_MOBILE_BRIDGE_PARITY_GUARDS } from "../../lib/desktop/host-contract/codevalancheDesktopHostMobileBridgeSchemas.ts"
import { CODEVALANCHE_DESKTOP_HOST_CAPABILITIES } from "../../lib/desktop/codevalancheDesktopHostContract.ts"

const { codevalanchePairingKeyOf, isCodevalancheDesktopMobileBridgeApproveDeviceResult, isCodevalancheDesktopMobileBridgeDevice, isCodevalancheDesktopMobileBridgeDeviceRequest, isCodevalancheDesktopMobileBridgeListDevicesResult, isCodevalancheDesktopMobileBridgeOpenPairingResult, isCodevalancheDesktopMobileBridgeRenameDeviceRequest, isCodevalancheDesktopMobileBridgeRenameDeviceResult, isCodevalancheDesktopMobileBridgeRevokeAllDevicesResult } = CODEVALANCHE_MOBILE_BRIDGE_PARITY_GUARDS

const DEVICE_ID = "dev_0123456789abcdef"
const repoRoot = path.resolve(import.meta.dirname, "..", "..")

test("Devices screen: rename and revoke-all are published methods with their own closed schemas", () => {
  assert.deepEqual(CODEVALANCHE_DESKTOP_MOBILE_BRIDGE_CUTOVER_SCHEMA_IDS["mobileBridge.renameDevice"], [
    "CodevalancheDesktopMobileBridgeRenameDeviceRequest",
    "CodevalancheDesktopMobileBridgeRenameDeviceResult",
  ])
  assert.deepEqual(CODEVALANCHE_DESKTOP_MOBILE_BRIDGE_CUTOVER_SCHEMA_IDS["mobileBridge.revokeAllDevices"], [
    "CodevalancheDesktopMobileBridgeEmptyRequest",
    "CodevalancheDesktopMobileBridgeRevokeAllDevicesResult",
  ])
  const capabilities = new Map(CODEVALANCHE_DESKTOP_HOST_CAPABILITIES.map((entry) => [entry.path, entry]))
  for (const [contractPath, responseSchema] of [
    ["mobileBridge.renameDevice", "CodevalancheDesktopMobileBridgeRenameDeviceResult"],
    ["mobileBridge.revokeAllDevices", "CodevalancheDesktopMobileBridgeRevokeAllDevicesResult"],
  ]) {
    const capability = capabilities.get(contractPath)
    assert.equal(capability?.kind, "command", contractPath)
    assert.equal(capability?.mutability, "write", contractPath)
    assert.equal(capability?.responseSchema, responseSchema, contractPath)
  }
})

test("a rename request carries a device id and a clean, trimmed name of at most 64 UTF-16 units", () => {
  assert.equal(isCodevalancheDesktopMobileBridgeRenameDeviceRequest({ deviceId: DEVICE_ID, name: "Kitchen iPad" }), true)
  assert.equal(isCodevalancheDesktopMobileBridgeRenameDeviceRequest({ deviceId: DEVICE_ID, name: "📱".repeat(32) }), true)
  for (const hostile of [
    { deviceId: DEVICE_ID, name: "" },
    { deviceId: DEVICE_ID, name: " padded " },
    { deviceId: DEVICE_ID, name: "a".repeat(65) },
    { deviceId: DEVICE_ID, name: "📱".repeat(33) },
    { deviceId: DEVICE_ID, name: "tab\there" },
    { deviceId: DEVICE_ID, name: "c1\u0085" },
    { deviceId: DEVICE_ID, name: "rtl‮x" },
    { deviceId: DEVICE_ID, name: "\uD83D" },
    { deviceId: "dev_ZZZZ", name: "fine" },
    { deviceId: DEVICE_ID },
    { deviceId: DEVICE_ID, name: "fine", extra: true },
  ]) assert.equal(isCodevalancheDesktopMobileBridgeRenameDeviceRequest(hostile), false, JSON.stringify(hostile))
})

test("rename and revoke-all answers stay closed: no device ids, no secrets, only known refusals", () => {
  assert.equal(isCodevalancheDesktopMobileBridgeRenameDeviceResult({ ok: true, name: "Kitchen iPad" }), true)
  for (const error of ["unauthorized_sender", "bridge_not_ready", "device_id_invalid", "device_name_invalid", "device_not_found", "device_registry_rename_failed", "feature_disabled"]) {
    assert.equal(isCodevalancheDesktopMobileBridgeRenameDeviceResult({ ok: false, error }), true, error)
  }
  for (const hostile of [{ ok: true }, { ok: true, name: "" }, { ok: true, name: "x", secret: "s" }, { ok: false, error: "nope" }]) {
    assert.equal(isCodevalancheDesktopMobileBridgeRenameDeviceResult(hostile), false, JSON.stringify(hostile))
  }
  assert.equal(isCodevalancheDesktopMobileBridgeRevokeAllDevicesResult({ ok: true, deviceCount: 0, revokedCount: 2, pushTokensRemoved: 1 }), true)
  for (const error of ["unauthorized_sender", "bridge_not_ready", "device_registry_revoke_failed", "feature_disabled"]) {
    assert.equal(isCodevalancheDesktopMobileBridgeRevokeAllDevicesResult({ ok: false, error }), true, error)
  }
  for (const hostile of [
    { ok: true, deviceCount: 0, revokedCount: 2 },
    { ok: true, deviceCount: -1, revokedCount: 2, pushTokensRemoved: 0 },
    { ok: true, deviceCount: 0, revokedCount: 2, pushTokensRemoved: 0, revokedDeviceIds: [] },
    { ok: false, error: "device_not_found" },
  ]) assert.equal(isCodevalancheDesktopMobileBridgeRevokeAllDevicesResult(hostile), false, JSON.stringify(hostile))
})

test("a listed device may say it is a phone or a browser, and nothing else", () => {
  const device = { deviceId: DEVICE_ID, name: "Owner phone", createdAt: 1, lastSeenAt: 2 }
  assert.equal(isCodevalancheDesktopMobileBridgeDevice({ ...device, deviceKind: "phone" }), true)
  assert.equal(isCodevalancheDesktopMobileBridgeDevice({ ...device, deviceKind: "browser", platform: "android" }), true)
  for (const deviceKind of ["legacy", "tablet", 1]) {
    assert.equal(isCodevalancheDesktopMobileBridgeDevice({ ...device, deviceKind }), false, String(deviceKind))
  }
})

test("the shell wires both methods end to end: Tauri command, permission, preload and contract snapshot", () => {
  const read = (relative: string) => readFileSync(path.join(repoRoot, relative), "utf8")
  for (const [command, contractPath] of [
    ["mobile_bridge_rename_device", "mobileBridge.renameDevice"],
    ["mobile_bridge_revoke_all_devices", "mobileBridge.revokeAllDevices"],
    ["mobile_bridge_approve_device", "mobileBridge.approveDevice"],
  ]) {
    assert.ok(read("desktop/src-tauri/build.rs").includes(`"${command}"`), `build.rs ${command}`)
    assert.ok(read("desktop/src-tauri/permissions/desktop-host.toml").includes(`"${command}"`), `permission ${command}`)
    assert.ok(read("desktop/src-tauri/src/lib.rs").includes(`host_bridge::${command},`), `lib.rs ${command}`)
    assert.ok(read("desktop/src-tauri/src/host_bridge.rs").includes(`${command} => ("${contractPath}", HostGroup::MobileBridge)`), `host_bridge ${command}`)
    assert.ok(read("desktop/src-tauri/src/desktop-host-bridge.js").includes(`'${command}'`), `preload ${command}`)
    assert.ok(read("desktop/src-tauri/desktop-host-contract.snapshot.json").includes(`"${contractPath}"`), `snapshot ${contractPath}`)
  }
})

test("TypeScript and Rust share the Devices screen corpus", () => {
  const corpus = JSON.parse(readFileSync(path.join(repoRoot, "desktop/src-tauri/tests/mobile-bridge-result-parity.json"), "utf8")).deviceManagement
  for (const request of corpus.validRenameRequests) assert.equal(isCodevalancheDesktopMobileBridgeRenameDeviceRequest(request), true, JSON.stringify(request))
  for (const request of corpus.invalidRenameRequests) assert.equal(isCodevalancheDesktopMobileBridgeRenameDeviceRequest(request), false, JSON.stringify(request))
  for (const result of corpus.validRenameResults) assert.equal(isCodevalancheDesktopMobileBridgeRenameDeviceResult(result), true, JSON.stringify(result))
  for (const result of corpus.invalidRenameResults) assert.equal(isCodevalancheDesktopMobileBridgeRenameDeviceResult(result), false, JSON.stringify(result))
  for (const result of corpus.validRevokeAllResults) assert.equal(isCodevalancheDesktopMobileBridgeRevokeAllDevicesResult(result), true, JSON.stringify(result))
  for (const result of corpus.invalidRevokeAllResults) assert.equal(isCodevalancheDesktopMobileBridgeRevokeAllDevicesResult(result), false, JSON.stringify(result))
})

test("several PCs: the pairing key, a PC waiting for approval and Allow share the Rust corpus", () => {
  assert.deepEqual(CODEVALANCHE_DESKTOP_MOBILE_BRIDGE_CUTOVER_SCHEMA_IDS["mobileBridge.approveDevice"], [
    "CodevalancheDesktopMobileBridgeDeviceRequest",
    "CodevalancheDesktopMobileBridgeApproveDeviceResult",
  ])
  const corpus = JSON.parse(readFileSync(path.join(repoRoot, "desktop/src-tauri/tests/mobile-bridge-result-parity.json"), "utf8")).pcs
  for (const result of corpus.validPairingResults) assert.equal(isCodevalancheDesktopMobileBridgeOpenPairingResult(result), true, JSON.stringify(result))
  for (const result of corpus.invalidPairingResults) assert.equal(isCodevalancheDesktopMobileBridgeOpenPairingResult(result), false, JSON.stringify(result))
  for (const result of corpus.validDeviceLists) assert.equal(isCodevalancheDesktopMobileBridgeListDevicesResult(result), true, JSON.stringify(result))
  for (const result of corpus.invalidDeviceLists) assert.equal(isCodevalancheDesktopMobileBridgeListDevicesResult(result), false, JSON.stringify(result))
  for (const request of corpus.validApproveRequests) assert.equal(isCodevalancheDesktopMobileBridgeDeviceRequest(request), true, JSON.stringify(request))
  for (const request of corpus.invalidApproveRequests) assert.equal(isCodevalancheDesktopMobileBridgeDeviceRequest(request), false, JSON.stringify(request))
  for (const result of corpus.validApproveResults) assert.equal(isCodevalancheDesktopMobileBridgeApproveDeviceResult(result), true, JSON.stringify(result))
  for (const result of corpus.invalidApproveResults) assert.equal(isCodevalancheDesktopMobileBridgeApproveDeviceResult(result), false, JSON.stringify(result))
})

test("the pairing key encodes the UTF-8 bytes of the QR payload, as the host does", () => {
  // A host name outside ASCII must survive: base64url over UTF-8, no padding.
  const payload = JSON.stringify({ v: 3, hostName: "Biroul lui Ștefan" })
  const key = codevalanchePairingKeyOf(payload)
  assert.match(key, /^cva-pair:[A-Za-z0-9_-]+$/u)
  const decoded = Buffer.from(key.slice("cva-pair:".length), "base64url").toString("utf8")
  assert.equal(decoded, payload)
  assert.equal(isCodevalancheDesktopMobileBridgeDevice({
    deviceId: DEVICE_ID, name: "Birou", createdAt: 1, lastSeenAt: 2, deviceKind: "pc", approval: "pending", matchNumber: "0042",
  }), true)
})
