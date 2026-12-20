import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import test from "node:test"

import {
  TauriUpdaterSignatureRefusal,
  verifyTauriUpdaterSignature,
} from "../../scripts/release/tauri-updater-signature-verifier.mjs"

// Sign the exact tested name: rejecting a mismatched trusted comment would
// conceal a path validation failure. Keys and installer bytes are throwaway.
function signedInstaller(installerFileName: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const rawPublicKey = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url")
  const keyId = Buffer.from("0123456789abcdef", "hex")
  const installerBytes = Buffer.from("MZ throwaway installer for path validation")
  const signature = sign(null, createHash("blake2b512").update(installerBytes).digest(), privateKey)
  const trustedComment = `timestamp:1760000000\tfile:${installerFileName}`
  const globalSignature = sign(null, Buffer.concat([signature, Buffer.from(trustedComment)]), privateKey)
  const publicKeyLine = Buffer.concat([Buffer.from("Ed"), keyId, rawPublicKey]).toString("base64")
  const signatureLine = Buffer.concat([Buffer.from("ED"), keyId, signature]).toString("base64")
  return {
    installerBytes,
    installerFileName,
    publicKeyBase64: Buffer.from(`untrusted comment: fixture public key\n${publicKeyLine}\n`).toString("base64"),
    signatureBase64: Buffer.from(
      `untrusted comment: fixture signature\n${signatureLine}\ntrusted comment: ${trustedComment}\n${globalSignature.toString("base64")}\n`,
    ).toString("base64"),
    sourceCommit: "0123456789abcdef0123456789abcdef01234567",
    expectedProductionPublicKeySha256: createHash("sha256").update(rawPublicKey).digest("hex"),
  }
}

for (const installerFileName of [
  "..\\Setup.exe",
  "nested\\Setup.exe",
  "C:\\release\\Setup.exe",
  "C:Setup.exe",
  "../Setup.exe",
  "nested/Setup.exe",
]) {
  test(`a valid signature cannot authorize installer path ${JSON.stringify(installerFileName)} on any host`, () => {
    assert.throws(
      () => verifyTauriUpdaterSignature(signedInstaller(installerFileName)),
      (error: unknown) => error instanceof TauriUpdaterSignatureRefusal
        && error.code === "updater_installer_name_invalid",
    )
  })
}

test("a signed bare Windows installer name still produces a verified receipt", () => {
  const receipt = verifyTauriUpdaterSignature(signedInstaller("Codevalanche-Setup-0.2.9500.exe"))
  assert.equal(receipt.status, "verified")
  assert.equal(receipt.keyRole, "production")
  assert.equal(receipt.installerFileName, "Codevalanche-Setup-0.2.9500.exe")
})
