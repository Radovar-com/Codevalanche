// P26: the Windows delivery-kit verifier on a REAL Authenticode-signed PE.
//
// The fixture is the Node executable running this test (embedded Authenticode,
// trusted chain). Its signer subject/thumbprint are read separately and passed
// as the expected publisher, so the pin path is exercised end to end. A copy
// with ONE flipped byte must then be refused by Authenticode (HashMismatch), by
// the signed feed's sha512 and by the Tauri updater signature, each on its own.
// Feed and updater keys are throwaway keys generated in memory.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto"
import { copyFileSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync, writeSync, closeSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  WindowsDeliveryKitRefusal,
  checkWindowsInstallerAuthenticode,
  checkWindowsInstallerFeedIntegrity,
  verifyWindowsDeliveryKit,
} from "../../scripts/release/verify-windows-delivery-kit.mjs"
import { verifyTauriUpdaterSignature } from "../../scripts/release/tauri-updater-signature-verifier.mjs"
import { signCodevalancheDesktopUpdateFeed } from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts"
import { hashCodevalancheDesktopSignerIdentityValue } from "../../scripts/codevalanche-desktop-feed-signer-identity.mjs"
import { getEnvironment } from "../../lib/config/environment.ts"

const windows = process.platform === "win32"
const COMMIT = "0123456789abcdef0123456789abcdef01234567"

function probeEnv(file: string) {
  const env: NodeJS.ProcessEnv = { ...getEnvironment(), KIT_TARGET: file }
  for (const key of Object.keys(env)) if (key.toLowerCase() === "psmodulepath") delete env[key]
  return env
}

function realSigner(file: string) {
  const json = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$s=Get-AuthenticodeSignature -LiteralPath $env:KIT_TARGET;[pscustomobject]@{status=[string]$s.Status;type=[string]$s.SignatureType;subject=$s.SignerCertificate.Subject;thumbprint=$s.SignerCertificate.Thumbprint}|ConvertTo-Json -Compress"],
  { encoding: "utf8", env: probeEnv(file), windowsHide: true })
  return JSON.parse(json.trim()) as { status: string; type: string; subject: string; thumbprint: string }
}

const pins = (subject: string, thumbprint: string) => ({
  subjectSha256: hashCodevalancheDesktopSignerIdentityValue(subject),
  thumbprintSha256: hashCodevalancheDesktopSignerIdentityValue(thumbprint.toUpperCase()),
})

function feedKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  return { privateKey, publicPem: publicKey.export({ type: "spki", format: "pem" }).toString() }
}
function feedFor(bytes: Buffer, fileName: string, privateKey: KeyObject, extra: Record<string, unknown> = {}) {
  return signCodevalancheDesktopUpdateFeed({
    appName: "Codevalanche", version: "9.9.9", channel: "stable",
    installer: { url: `https://example.invalid/${fileName}`, fileName, sizeBytes: bytes.length, sha512: createHash("sha512").update(bytes).digest("base64") },
    ...extra,
  }, privateKey)
}

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64")
function updaterPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url")
  const keyId = randomBytes(8)
  const publicKeyBase64 = b64(`untrusted comment: minisign public key\n${Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64")}\n`)
  const signFile = (bytes: Buffer, file: string) => {
    const sig = sign(null, createHash("blake2b512").update(bytes).digest(), privateKey)
    const trusted = `timestamp:1760000000\tfile:${file}`
    const global = sign(null, Buffer.concat([sig, Buffer.from(trusted)]), privateKey)
    return b64(`untrusted comment: sig\n${Buffer.concat([Buffer.from("ED"), keyId, sig]).toString("base64")}\ntrusted comment: ${trusted}\n${global.toString("base64")}\n`)
  }
  return { publicKeyBase64, signFile }
}

function flipOneByte(file: string, offset: number) {
  const fd = openSync(file, "r+")
  try {
    const one = Buffer.alloc(1)
    readSync(fd, one, 0, 1, offset)
    one[0] ^= 0xff
    writeSync(fd, one, 0, 1, offset)
  } finally {
    closeSync(fd)
  }
}

function refusalCode(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof WindowsDeliveryKitRefusal, `expected a kit refusal, got ${String(error)}`)
    return error.code
  }
  assert.fail("expected a refusal, but the kit was accepted")
}

test("signed kit passes; one flipped byte is refused by Authenticode, feed integrity and the updater signature", { skip: !windows && "Authenticode probe needs Windows" }, () => {
  const signer = realSigner(process.execPath)
  assert.equal(signer.status, "Valid", "fixture executable must carry a valid Authenticode signature")
  assert.equal(signer.type, "Authenticode", "fixture must be embedded-signed, not catalog-signed")
  const identity = pins(signer.subject, signer.thumbprint)

  const dir = mkdtempSync(path.join(os.tmpdir(), "cv-kit-"))
  try {
    const fileName = "Codevalanche-Desktop-Setup-9.9.9-stable.exe"
    const installerPath = path.join(dir, fileName)
    copyFileSync(process.execPath, installerPath)
    const bytes = readFileSync(installerPath)
    const { privateKey, publicPem } = feedKey()
    const feed = feedFor(bytes, fileName, privateKey, { signerSubjectSha256: identity.subjectSha256, signerThumbprintSha256: identity.thumbprintSha256 })
    const updater = updaterPair()
    const updaterSignature = { signatureBase64: updater.signFile(bytes, fileName), publicKeyBase64: updater.publicKeyBase64, sourceCommit: COMMIT }
    const sha256 = createHash("sha256").update(bytes).digest("hex")

    const receipt = verifyWindowsDeliveryKit({ installerPath, identity, expectedSha256: sha256, feed, trustedFeedPublicKeys: [publicPem], requireFeed: true, updaterSignature })
    assert.equal(receipt.status, "verified")
    assert.equal(receipt.authenticode.thumbprintSha256, identity.thumbprintSha256)
    assert.equal(receipt.feed?.signerPinned, true)
    assert.equal(receipt.updaterSignature?.status, "verified")

    // Another publisher pinned: the same valid signature is not enough.
    assert.equal(refusalCode(() => checkWindowsInstallerAuthenticode({ installerPath, identity: pins("CN=Someone Else, O=Else, C=US", "00".repeat(20)) })), "authenticode_publisher_mismatch")
    // No pin configured: refused, never skipped.
    assert.equal(refusalCode(() => verifyWindowsDeliveryKit({ installerPath, identity: null })), "authenticode_publisher_pin_missing")
    // Feed signed by an untrusted key.
    assert.equal(refusalCode(() => verifyWindowsDeliveryKit({ installerPath, identity, feed, trustedFeedPublicKeys: [feedKey().publicPem] })), "feed_update_feed_signature_invalid")
    // A delivery record with another hash.
    assert.equal(refusalCode(() => verifyWindowsDeliveryKit({ installerPath, identity, expectedSha256: "0".repeat(64) })), "installer_sha256_mismatch")

    // ---- the modified copy: one byte flipped in the middle of the image ----
    flipOneByte(installerPath, Math.floor(bytes.length / 2))
    const tampered = readFileSync(installerPath)
    assert.equal(refusalCode(() => checkWindowsInstallerAuthenticode({ installerPath, identity })), "authenticode_invalid")
    assert.equal(refusalCode(() => checkWindowsInstallerFeedIntegrity({ installerBytes: tampered, installerFileName: fileName, feed, trustedFeedPublicKeys: [publicPem] })), "feed_installer_sha512_mismatch")
    assert.throws(() => verifyTauriUpdaterSignature({ ...updaterSignature, installerBytes: tampered, installerFileName: fileName }), /updater_signature_invalid/u)
    assert.equal(refusalCode(() => verifyWindowsDeliveryKit({ installerPath, identity, expectedSha256: sha256 })), "installer_sha256_mismatch")
    assert.equal(refusalCode(() => verifyWindowsDeliveryKit({ installerPath, identity, feed, trustedFeedPublicKeys: [publicPem], updaterSignature })), "authenticode_invalid")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an unsigned installer is refused even with every other check green", { skip: !windows && "Authenticode probe needs Windows" }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cv-kit-unsigned-"))
  try {
    const fileName = "Codevalanche-Desktop-Setup-unsigned.ps1"
    const installerPath = path.join(dir, fileName)
    writeFileSync(installerPath, "Write-Output 'unsigned candidate'\n")
    const bytes = readFileSync(installerPath)
    const { privateKey, publicPem } = feedKey()
    const identity = pins("CN=Codevalanche Publisher, O=Codevalanche, C=RO", "AB".repeat(20))
    assert.equal(refusalCode(() => verifyWindowsDeliveryKit({ installerPath, identity, feed: feedFor(bytes, fileName, privateKey), trustedFeedPublicKeys: [publicPem] })), "authenticode_unsigned")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("CLI refuses with exit code 2 when no publisher pin is configured", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cv-kit-cli-"))
  try {
    const installerPath = path.join(dir, "x.exe")
    writeFileSync(installerPath, "MZ")
    const env = { ...getEnvironment() }
    for (const key of Object.keys(env)) if (key.startsWith("CODEVALANCHE_DESKTOP_RELEASE_SIGNER_")) delete env[key]
    let status = 0
    let stderr = ""
    try {
      execFileSync(process.execPath, [path.resolve(import.meta.dirname, "../../scripts/release/verify-windows-delivery-kit.mjs"), "--installer", installerPath], { env, encoding: "utf8", stdio: "pipe" })
    } catch (error) {
      status = (error as { status: number }).status
      stderr = String((error as { stderr: string }).stderr)
    }
    assert.equal(status, 2)
    assert.match(stderr, /authenticode_publisher_pin_missing/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
