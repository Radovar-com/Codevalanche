// Several PCs, part 1 (18 Dec 2026): `/pair` accepts `deviceKind:"pc"`, a PC's
// answer says it waits for approval, and the pairing key is the QR envelope as
// one line. Old phones are unchanged: their requests and answers still pass.
import assert from "node:assert/strict"
import test from "node:test"

import {
  validateCompanionPairDeviceKind,
  validateCompanionPairRequest,
  validateCompanionPairResponse,
  validateCompanionPairingEnvelope,
  validateCompanionPairingKey,
} from "../generated/companionValidators.js"

const nonce = "a".repeat(64)

test("a pairing client may say it is a phone, a browser or a PC, and nothing else", () => {
  for (const kind of ["phone", "browser", "pc"]) {
    assert.equal(validateCompanionPairDeviceKind(kind), true, kind)
    assert.equal(validateCompanionPairRequest({ nonce, deviceKind: kind, name: "Birou" }), true, kind)
    assert.equal(validateCompanionPairRequest({ code: "004213", deviceKind: kind }), true, kind)
  }
  for (const kind of ["tablet", "PC", "", 1, null]) {
    assert.equal(validateCompanionPairRequest({ nonce, deviceKind: kind }), false, String(kind))
  }
  // An old phone (no kind) and a later client's extra key both still pass.
  assert.equal(validateCompanionPairRequest({ nonce, name: "Pixel" }), true)
  assert.equal(validateCompanionPairRequest({ nonce, deviceKind: "pc", accountProof: "later" }), true)
})

test("only a waiting PC's answer carries approval, and only as pending", () => {
  const phone = { ok: true, deviceId: "dev_0123456789abcdef", deviceSecret: "b".repeat(64), host: "Acasa" }
  assert.equal(validateCompanionPairResponse(phone), true)
  assert.equal(validateCompanionPairResponse({ ...phone, approval: "pending" }), true)
  for (const approval of ["approved", "", true]) {
    assert.equal(validateCompanionPairResponse({ ...phone, approval }), false, String(approval))
  }
})

test("the pairing key is the envelope as one base64url line", () => {
  const spki = Buffer.alloc(32, 7).toString("base64")
  const bridgeId = Buffer.from(spki, "base64").subarray(0, 8).toString("hex")
  const envelope = { v: 3, bridgeId, tls: { spkiSha256: spki }, endpoints: ["https://192.168.1.20:7788"], nonce, code: "004213", expiresAt: 2_000_000, hostName: "Biroul lui Ștefan" }
  assert.equal(validateCompanionPairingEnvelope(envelope), true)
  const key = `cva-pair:${Buffer.from(JSON.stringify(envelope), "utf8").toString("base64url")}`
  assert.equal(validateCompanionPairingKey(key), true)
  assert.deepEqual(JSON.parse(Buffer.from(key.slice("cva-pair:".length), "base64url").toString("utf8")), envelope)
  for (const hostile of ["", "cva-pair:", `${key}==`, `CVA-PAIR:${key.slice(9)}`, `${key}\n`, `cva-pair:${"A".repeat(11_000)}`]) {
    assert.equal(validateCompanionPairingKey(hostile), false, hostile.slice(0, 40))
  }
})
