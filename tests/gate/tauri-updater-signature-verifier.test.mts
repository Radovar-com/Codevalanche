// The production-readiness gate demands a `tauri-ed25519` updater-signature
// receipt bound to the exact installer. These tests pin the PRODUCER of that
// receipt: real Ed25519 verification of the Tauri/minisign wire format over the
// installer bytes, with every tamper/unsigned/foreign-key case refused, and the
// produced receipt accepted by the gate's own consumer only when the key is the
// configured production key. Keys are generated per test run in memory; no
// real signing key is read, written or needed.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  TauriUpdaterSignatureRefusal,
  verifyTauriUpdaterSignature,
} from "../../scripts/release/tauri-updater-signature-verifier.mjs"
import { isBoundTauriUpdaterSignature } from "../../scripts/release/windows-authenticode-policy.mjs"

const COMMIT = "0123456789abcdef0123456789abcdef01234567"
const FILE = "Codevalanche-Desktop-Setup-0.2.9500.exe"
const INSTALLER = Buffer.concat([Buffer.from("MZ fixture installer "), randomBytes(4096)])

type Pair = { privateKey: KeyObject; raw: Buffer; keyId: Buffer }
function keyPair(): Pair {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url")
  return { privateKey, raw, keyId: randomBytes(8) }
}
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64")
function publicKeyFile(pair: Pair, algorithm = "Ed") {
  const line = Buffer.concat([Buffer.from(algorithm, "latin1"), pair.keyId, pair.raw]).toString("base64")
  return b64(`untrusted comment: minisign public key: fixture\n${line}\n`)
}
function signatureFile(pair: Pair, bytes: Buffer, options: { prehashed?: boolean; file?: string; trustedComment?: string; keyId?: Buffer; globalOver?: string; algorithm?: string } = {}) {
  const prehashed = options.prehashed ?? true
  const message = prehashed ? createHash("blake2b512").update(bytes).digest() : bytes
  const sig = sign(null, message, pair.privateKey)
  const trusted = options.trustedComment ?? `timestamp:1760000000\tfile:${options.file ?? FILE}`
  const global = sign(null, Buffer.concat([sig, Buffer.from(options.globalOver ?? trusted, "utf8")]), pair.privateKey)
  const algorithm = options.algorithm ?? (prehashed ? "ED" : "Ed")
  const line = Buffer.concat([Buffer.from(algorithm, "latin1"), options.keyId ?? pair.keyId, sig]).toString("base64")
  return b64(`untrusted comment: signature from tauri secret key\n${line}\ntrusted comment: ${trusted}\n${global.toString("base64")}\n`)
}
const fingerprint = (pair: Pair) => createHash("sha256").update(pair.raw).digest("hex")
const installerFact = { fileName: FILE, sha256: createHash("sha256").update(INSTALLER).digest("hex") }

function verify(pair: Pair, overrides: Record<string, unknown> = {}) {
  return verifyTauriUpdaterSignature({
    installerBytes: INSTALLER,
    installerFileName: FILE,
    signatureBase64: signatureFile(pair, INSTALLER),
    publicKeyBase64: publicKeyFile(pair),
    sourceCommit: COMMIT,
    expectedProductionPublicKeySha256: fingerprint(pair),
    ...overrides,
  } as Parameters<typeof verifyTauriUpdaterSignature>[0])
}
function refusedWith(code: string, fn: () => unknown) {
  assert.throws(fn, (error: unknown) => error instanceof TauriUpdaterSignatureRefusal && (error as { code: string }).code === code, `expected ${code}`)
}

test("a production-key Tauri signature over the exact installer yields a receipt the gate accepts", () => {
  const pair = keyPair()
  for (const prehashed of [true, false]) {
    const receipt = verify(pair, { signatureBase64: signatureFile(pair, INSTALLER, { prehashed }) })
    assert.equal(receipt.mechanism, "tauri-ed25519")
    assert.equal(receipt.status, "verified")
    assert.equal(receipt.waived, false)
    assert.equal(receipt.keyRole, "production")
    assert.equal(receipt.algorithm, prehashed ? "ED" : "Ed")
    assert.equal(receipt.installerSha256, installerFact.sha256)
    assert.equal(receipt.publicKeySha256, fingerprint(pair))
    assert.equal(isBoundTauriUpdaterSignature(receipt, COMMIT, installerFact), true)
    // The same receipt is NOT accepted for another commit or another installer.
    assert.equal(isBoundTauriUpdaterSignature(receipt, "f".repeat(40), installerFact), false)
    assert.equal(isBoundTauriUpdaterSignature(receipt, COMMIT, { ...installerFact, sha256: "e".repeat(64) }), false)
  }
})

test("tampered installer bytes are refused (one flipped byte, appended byte, truncated)", () => {
  const pair = keyPair()
  const signature = signatureFile(pair, INSTALLER)
  const flipped = Buffer.from(INSTALLER); flipped[100] ^= 0x01
  for (const bytes of [flipped, Buffer.concat([INSTALLER, Buffer.from([0])]), INSTALLER.subarray(0, INSTALLER.length - 1)]) {
    refusedWith("updater_signature_invalid", () => verify(pair, { installerBytes: bytes, signatureBase64: signature }))
  }
})

test("unsigned installers are refused, never reported as an unsigned success", () => {
  const pair = keyPair()
  for (const signatureBase64 of [undefined, null, "", "   "]) {
    refusedWith("updater_signature_missing", () => verify(pair, { signatureBase64 }))
  }
})

test("a signature from a different key, or a swapped key id, is refused", () => {
  const pair = keyPair(), foreign = keyPair()
  refusedWith("updater_signature_key_mismatch", () => verify(pair, { signatureBase64: signatureFile(foreign, INSTALLER) }))
  // Same key id forged onto a foreign signature: the Ed25519 check still fails.
  refusedWith("updater_signature_invalid", () => verify(pair, { signatureBase64: signatureFile(foreign, INSTALLER, { keyId: pair.keyId }) }))
})

test("the trusted comment is covered: swapped file name or forged comment is refused", () => {
  const pair = keyPair()
  refusedWith("updater_signature_file_mismatch", () => verify(pair, { signatureBase64: signatureFile(pair, INSTALLER, { file: "Other-Setup.exe" }) }))
  refusedWith("updater_trusted_comment_invalid", () => verify(pair, { signatureBase64: signatureFile(pair, INSTALLER, { globalOver: `timestamp:1\tfile:Other-Setup.exe` }) }))
  refusedWith("updater_signature_file_mismatch", () => verify(pair, { signatureBase64: signatureFile(pair, INSTALLER, { trustedComment: "timestamp:1760000000" }) }))
})

test("a valid signature from a non-production key verifies as unpinned and the gate refuses it", () => {
  const pair = keyPair(), production = keyPair()
  for (const expected of [null, undefined, fingerprint(production)]) {
    const receipt = verify(pair, { expectedProductionPublicKeySha256: expected })
    assert.equal(receipt.keyRole, "unpinned")
    assert.equal(isBoundTauriUpdaterSignature(receipt, COMMIT, installerFact), false)
  }
  refusedWith("updater_production_pin_invalid", () => verify(pair, { expectedProductionPublicKeySha256: "not-hex" }))
})

test("malformed or foreign-algorithm inputs are refused before any crypto verdict", () => {
  const pair = keyPair()
  refusedWith("updater_signature_malformed", () => verify(pair, { signatureBase64: "%%%not-base64%%%" }))
  refusedWith("updater_signature_malformed", () => verify(pair, { signatureBase64: b64("untrusted comment: x\nAAAA\n") }))
  refusedWith("updater_signature_algorithm_unsupported", () => verify(pair, { signatureBase64: signatureFile(pair, INSTALLER, { algorithm: "XX" }) }))
  refusedWith("updater_public_key_algorithm_unsupported", () => verify(pair, { publicKeyBase64: publicKeyFile(pair, "XX") }))
  refusedWith("updater_public_key_malformed", () => verify(pair, { publicKeyBase64: b64("untrusted comment: x\nAAAA\n") }))
  refusedWith("updater_installer_missing", () => verify(pair, { installerBytes: Buffer.alloc(0) }))
  refusedWith("updater_installer_name_invalid", () => verify(pair, { installerFileName: "..\\evil.exe" }))
  refusedWith("updater_source_commit_invalid", () => verify(pair, { sourceCommit: "HEAD" }))
})

test("signed installer names cannot contain POSIX or Windows path components on any host", async (t) => {
  const pair = keyPair()
  for (const installerFileName of ["../evil.exe", "..\\evil.exe", "nested/evil.exe", "nested\\evil.exe"]) {
    await t.test(installerFileName, () => {
      refusedWith("updater_installer_name_invalid", () => verify(pair, {
        installerFileName,
        signatureBase64: signatureFile(pair, INSTALLER, { file: installerFileName }),
      }))
    })
  }
})

test("the CLI verifies files on disk and exits 2 on a tampered installer", (t) => {
  const pair = keyPair()
  const scratch = mkdtempSync(path.join(os.tmpdir(), "cv-updater-sig-"))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const installer = path.join(scratch, FILE)
  writeFileSync(installer, INSTALLER)
  writeFileSync(`${installer}.sig`, signatureFile(pair, INSTALLER))
  writeFileSync(path.join(scratch, "updater.pub"), publicKeyFile(pair))
  const script = fileURLToPath(new URL("../../scripts/release/tauri-updater-signature-verifier.mjs", import.meta.url))
  const run = () => spawnSync(process.execPath, [script, "--installer", installer, "--signature", `${installer}.sig`, "--public-key", path.join(scratch, "updater.pub"), "--source-commit", COMMIT, "--expected-production-key-sha256", fingerprint(pair)], { encoding: "utf8", windowsHide: true })
  const ok = run()
  assert.equal(ok.status, 0, ok.stderr)
  const receipt = JSON.parse(ok.stdout)
  assert.equal(isBoundTauriUpdaterSignature(receipt, COMMIT, installerFact), true)
  const tampered = Buffer.from(INSTALLER); tampered[7] ^= 0xff
  writeFileSync(installer, tampered)
  const bad = run()
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /updater_signature_invalid/u)
  assert.equal(bad.stdout, "")
})
