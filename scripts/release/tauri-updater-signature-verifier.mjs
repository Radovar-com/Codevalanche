// Producer of the `updaterSignature` receipt the production-readiness gate
// consumes (`isBoundTauriUpdaterSignature`, windows-authenticode-policy.mjs).
//
// Until now the gate demanded a `tauri-ed25519` proof that nothing in the
// repository could produce: every real release was refused with
// `windows_updater_signature_unverified`, and the only way to make the gate
// green was to hand-write the receipt. This module VERIFIES; it never signs,
// never reads a secret key and never generates one.
//
// Input is the Tauri/minisign wire format exactly as `tauri signer sign`
// writes it:
//   * public key: base64 of the minisign public-key text
//       "untrusted comment: ...\n<base64(alg[2] || keyId[8] || pk[32])>\n"
//   * signature (`<installer>.sig`): base64 of the minisign signature text
//       "untrusted comment: ...\n<base64(alg[2] || keyId[8] || sig[64])>\n"
//       "trusted comment: ...\n<base64(globalSig[64])>\n"
// Algorithm "Ed" signs the bytes directly; "ED" signs BLAKE2b-512(bytes).
// The global signature covers sig[64] || trustedComment and is mandatory —
// otherwise the trusted comment (which names the file) could be swapped.
//
// Key role is fail-closed: "production" ONLY when the caller supplies the
// expected production public-key fingerprint (operator configuration, not a
// repository constant) and it equals SHA-256 of the raw 32-byte key. Any other
// key verifies as "unpinned", which the gate refuses. Authenticode (A2) is a
// separate, explicitly deferred decision and is not touched here.

import { createHash, createPublicKey, verify as verifySignature } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

export const TAURI_UPDATER_SIGNATURE_MECHANISM = "tauri-ed25519"

const SHA256_HEX = /^[a-f0-9]{64}$/u
const COMMIT_HEX = /^[a-f0-9]{40}$/u
const UNTRUSTED = "untrusted comment:"
const TRUSTED = "trusted comment: "

export class TauriUpdaterSignatureRefusal extends Error {
  /** @param {string} code @param {string} detail */
  constructor(code, detail) {
    super(`${code}: ${detail}`)
    this.code = code
  }
}

const refuse = (code, detail) => { throw new TauriUpdaterSignatureRefusal(code, detail) }
const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex")

/** Strict base64 (no whitespace, canonical padding) → Buffer, or refusal. */
function strictBase64(text, code, what) {
  const value = String(text ?? "").trim()
  if (value === "" || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value) || value.length % 4 !== 0) refuse(code, `${what} is not canonical base64`)
  const bytes = Buffer.from(value, "base64")
  if (bytes.toString("base64") !== value) refuse(code, `${what} is not canonical base64`)
  return bytes
}

/** Splits decoded minisign text into lines, tolerating a single CRLF style. */
function minisignLines(outerBase64, code, what) {
  const text = strictBase64(outerBase64, code, what).toString("utf8")
  if (text.includes("\0")) refuse(code, `${what} contains NUL`)
  return text.replace(/\r\n/gu, "\n").split("\n").filter((line, index, all) => !(line === "" && index === all.length - 1))
}

/** @returns {{ keyId: Buffer, rawPublicKey: Buffer }} */
export function parseTauriUpdaterPublicKey(publicKeyBase64) {
  const lines = minisignLines(publicKeyBase64, "updater_public_key_malformed", "public key")
  if (lines.length !== 2 || !lines[0].startsWith(UNTRUSTED)) refuse("updater_public_key_malformed", "public key must be an untrusted comment and one key line")
  const decoded = strictBase64(lines[1], "updater_public_key_malformed", "public key line")
  if (decoded.length !== 42) refuse("updater_public_key_malformed", `public key line has ${decoded.length} bytes, expected 42`)
  if (decoded.subarray(0, 2).toString("latin1") !== "Ed") refuse("updater_public_key_algorithm_unsupported", "public key algorithm must be Ed")
  return { keyId: decoded.subarray(2, 10), rawPublicKey: decoded.subarray(10, 42) }
}

/** @returns {{ prehashed: boolean, keyId: Buffer, signature: Buffer, trustedComment: string, globalSignature: Buffer, signatureFileBytes: Buffer }} */
export function parseTauriUpdaterSignature(signatureBase64) {
  const signatureFileBytes = strictBase64(signatureBase64, "updater_signature_malformed", "signature file")
  const lines = minisignLines(signatureBase64, "updater_signature_malformed", "signature file")
  if (lines.length !== 4 || !lines[0].startsWith(UNTRUSTED) || !lines[2].startsWith(TRUSTED)) {
    refuse("updater_signature_malformed", "signature must carry untrusted comment, signature, trusted comment and global signature")
  }
  const decoded = strictBase64(lines[1], "updater_signature_malformed", "signature line")
  if (decoded.length !== 74) refuse("updater_signature_malformed", `signature line has ${decoded.length} bytes, expected 74`)
  const algorithm = decoded.subarray(0, 2).toString("latin1")
  if (algorithm !== "Ed" && algorithm !== "ED") refuse("updater_signature_algorithm_unsupported", `signature algorithm ${JSON.stringify(algorithm)} is not Ed/ED`)
  const globalSignature = strictBase64(lines[3], "updater_signature_malformed", "global signature")
  if (globalSignature.length !== 64) refuse("updater_signature_malformed", "global signature must be 64 bytes")
  return {
    prehashed: algorithm === "ED",
    keyId: decoded.subarray(2, 10),
    signature: decoded.subarray(10, 74),
    trustedComment: lines[2].slice(TRUSTED.length),
    globalSignature,
    signatureFileBytes,
  }
}

function ed25519Key(rawPublicKey) {
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: rawPublicKey.toString("base64url") }, format: "jwk" })
}

/** `file:<name>` from a Tauri trusted comment ("timestamp:N\tfile:NAME"). */
function trustedCommentFile(trustedComment) {
  const fields = trustedComment.split("\t").map((field) => field.trim())
  const files = fields.filter((field) => field.startsWith("file:")).map((field) => field.slice(5))
  return files.length === 1 ? files[0] : null
}

/**
 * Verifies the detached updater signature over the EXACT installer bytes and
 * returns the receipt the gate consumes. Throws TauriUpdaterSignatureRefusal
 * on any failure — there is no "unsigned" success.
 *
 * @param {{ installerBytes: Buffer|Uint8Array, installerFileName: string, signatureBase64: string|null|undefined,
 *   publicKeyBase64: string, sourceCommit: string, expectedProductionPublicKeySha256?: string|null }} input
 */
export function verifyTauriUpdaterSignature(input) {
  const installerBytes = Buffer.isBuffer(input?.installerBytes) ? input.installerBytes : input?.installerBytes instanceof Uint8Array ? Buffer.from(input.installerBytes) : null
  if (!installerBytes || installerBytes.length === 0) refuse("updater_installer_missing", "installer bytes are required")
  const installerFileName = String(input.installerFileName ?? "")
  // Windows installer paths must also be refused when verification runs on a POSIX release host.
  if (installerFileName === "" || path.posix.basename(installerFileName) !== installerFileName || path.win32.basename(installerFileName) !== installerFileName) refuse("updater_installer_name_invalid", "installer file name must be a bare file name")
  if (!COMMIT_HEX.test(String(input.sourceCommit ?? ""))) refuse("updater_source_commit_invalid", "sourceCommit must be a full lowercase commit id")
  if (input.signatureBase64 == null || String(input.signatureBase64).trim() === "") refuse("updater_signature_missing", "installer has no updater signature; unsigned updates are refused")
  const expected = input.expectedProductionPublicKeySha256 == null ? null : String(input.expectedProductionPublicKeySha256).toLowerCase()
  if (expected !== null && !SHA256_HEX.test(expected)) refuse("updater_production_pin_invalid", "expected production key fingerprint must be 64 lowercase hex")

  const key = parseTauriUpdaterPublicKey(input.publicKeyBase64)
  const signature = parseTauriUpdaterSignature(input.signatureBase64)
  if (!signature.keyId.equals(key.keyId)) refuse("updater_signature_key_mismatch", "signature key id does not match the public key")
  const publicKey = ed25519Key(key.rawPublicKey)
  const message = signature.prehashed ? createHash("blake2b512").update(installerBytes).digest() : installerBytes
  if (!verifySignature(null, message, publicKey, signature.signature)) refuse("updater_signature_invalid", "signature does not verify over the installer bytes")
  const globalMessage = Buffer.concat([signature.signature, Buffer.from(signature.trustedComment, "utf8")])
  if (!verifySignature(null, globalMessage, publicKey, signature.globalSignature)) refuse("updater_trusted_comment_invalid", "global signature does not cover the trusted comment")
  const signedFile = trustedCommentFile(signature.trustedComment)
  if (signedFile !== installerFileName) refuse("updater_signature_file_mismatch", `trusted comment names ${JSON.stringify(signedFile)}, not ${JSON.stringify(installerFileName)}`)

  const publicKeySha256 = sha256Hex(key.rawPublicKey)
  return {
    mechanism: TAURI_UPDATER_SIGNATURE_MECHANISM,
    status: "verified",
    waived: false,
    keyRole: expected !== null && expected === publicKeySha256 ? "production" : "unpinned",
    algorithm: signature.prehashed ? "ED" : "Ed",
    keyId: Buffer.from(key.keyId).reverse().toString("hex").toUpperCase(),
    sourceCommit: String(input.sourceCommit),
    installerFileName,
    installerSha256: sha256Hex(installerBytes),
    installerSize: installerBytes.length,
    publicKeySha256,
    signatureSha256: sha256Hex(signature.signatureFileBytes),
  }
}

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith("--")) throw new Error(`unexpected argument ${arg}`)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`)
    options[arg.slice(2)] = value
    index += 1
  }
  return options
}

/** CLI: --installer <file> --signature <file.sig> --public-key <file> --source-commit <sha> [--expected-production-key-sha256 <hex>] */
export function runTauriUpdaterSignatureCli(argv) {
  const options = parseArgs(argv)
  for (const required of ["installer", "signature", "public-key", "source-commit"]) {
    if (!options[required]) throw new Error(`--${required} is required`)
  }
  const installerPath = path.resolve(options.installer)
  return verifyTauriUpdaterSignature({
    installerBytes: readFileSync(installerPath),
    installerFileName: path.basename(installerPath),
    signatureBase64: readFileSync(path.resolve(options.signature), "utf8"),
    publicKeyBase64: readFileSync(path.resolve(options["public-key"]), "utf8"),
    sourceCommit: options["source-commit"],
    expectedProductionPublicKeySha256: options["expected-production-key-sha256"] ?? null,
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.stdout.write(`${JSON.stringify(runTauriUpdaterSignatureCli(process.argv.slice(2)), null, 2)}\n`)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = error instanceof TauriUpdaterSignatureRefusal ? 2 : 1
  }
}
