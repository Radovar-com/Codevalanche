import assert from "node:assert/strict"
import test from "node:test"
import { isCodevalancheDesktopHostUpdateResponseForPath as decode } from "../lib/desktop/host-contract/codevalancheDesktopHostUpdateSchemas.ts"

// Exact existing install_unsigned_dev_with_spawn producer result. Admission is native,
// before this structural renderer decoder; pinned native builds reject this mode.
function unsigned(audited = true) {
  return {
    ok: true, version: "0.2.0", audited,
    updaterVerification: {
      mode: "sha512_unsigned_dev",
      checks: { size: "pass", sha512: "pass", authenticode: "not_evaluated" },
      detail: "unsigned dev build: bytes match the dev feed; silent install relaunches the app",
    },
    handoffIdentity: null, processId: 4242,
  }
}

test("the renderer decodes the already-admitted existing unsigned-dev install result exactly", () => {
  assert.equal(decode("updates.installAndRestart", unsigned(true)), true)
  assert.equal(decode("updates.installAndRestart", unsigned(false)), true)
})

test("managed open decodes the exact native projection, not an install audited-true field", () => {
  const { audited: _audited, ...open } = unsigned(true)
  assert.equal(decode("updates.openStagedInstaller", open), true)
  assert.equal(decode("updates.openStagedInstaller", unsigned(false)), true)
  assert.equal(decode("updates.openStagedInstaller", unsigned(true)), false)
})

test("unsigned result decoding never treats failed, claimed-signed or unbounded verification as admitted", () => {
  for (const changes of [
    { mode: "pinned-sha256" },
    { checks: { size: "fail", sha512: "pass", authenticode: "not_evaluated" } },
    { checks: { size: "pass", sha512: "fail", authenticode: "not_evaluated" } },
    { checks: { size: "pass", sha512: "pass", authenticode: "pass" } },
    { detail: "x".repeat(2049) },
    { detail: "line\ncontrol" },
    { extra: true },
  ]) {
    const value = unsigned()
    value.updaterVerification = { ...value.updaterVerification, ...changes } as typeof value.updaterVerification
    assert.equal(decode("updates.installAndRestart", value), false)
  }
  assert.equal(decode("updates.installAndRestart", { ...unsigned(), processId: 0 }), false)
  assert.equal(decode("updates.installAndRestart", { ...unsigned(), handoffIdentity: {} }), false)
  assert.equal(decode("updates.installAndRestart", { ...unsigned(), extra: true }), false)
})

test("the signed admitted branch still requires every signed check and its real handoff identity", () => {
  const signed = {
    ok: true, version: "0.2.0", audited: true, processId: 4242,
    updaterVerification: {
      state: "admitted", armed: true, ok: true, reason: "rust_gate_admitted", detail: "Rust validated staged bytes",
      exeSource: "packaged", exePath: "C:/owned-fixture/update.exe", signerPolicyMode: "pinned-sha256", refusalCode: null,
      checks: { size: "pass", sha512: "pass", manifest_binding: "pass", version_anti_rollback: "pass", authenticode: "pass" },
      signer: { subject: "fixture signer", thumbprint: "A".repeat(40) }, exitCode: 0,
    },
    handoffIdentity: { volumeSerialNumber: "A".repeat(16), fileId: "B".repeat(16), sizeBytes: 1, linkCount: 1, attributes: 0 },
  }
  assert.equal(decode("updates.installAndRestart", signed), true)
  assert.equal(decode("updates.installAndRestart", { ...signed, handoffIdentity: null }), false)
  assert.equal(decode("updates.installAndRestart", { ...signed, updaterVerification: { ...signed.updaterVerification, checks: { ...signed.updaterVerification.checks, authenticode: "not_evaluated" } } }), false)
})
