// P26: one mandatory verifier for a Windows delivery kit (installer + feed +
// optional Tauri updater signature). It VERIFIES only: it never signs, never
// reads a private key and has no "unsigned is fine" switch.
//
// A kit passes only when ALL of these hold for the EXACT installer bytes:
//   1. Authenticode: Windows reports the embedded signature `Valid` and the
//      signer leaf IS the configured publisher (subject + thumbprint pins, the
//      same CODEVALANCHE_DESKTOP_RELEASE_SIGNER_* inputs the feed writer and the
//      publisher use). No pin configured is a refusal, not a skip.
//   2. Integrity: SHA-256 equals the expected value when one is given (the
//      delivery record), and, when a feed is given, the feed signature verifies
//      against the trusted feed keys and its installer.fileName / sizeBytes /
//      sha512 equal the bytes, and its signer pins (if any) equal the observed
//      leaf.
//   3. Updater signature: when a Tauri `.sig` is given, it verifies over the
//      bytes (scripts/release/tauri-updater-signature-verifier.mjs).
//
// One flipped byte therefore fails three independent checks: Authenticode
// (HashMismatch), feed sha512/sha256 and the updater signature.

import { createHash } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

import {
  corroborateCodevalancheDesktopInstallerSigner,
  readCodevalancheDesktopFeedSignerIdentity,
} from "../codevalanche-desktop-feed-signer-identity.mjs"
import { readCodevalancheProcessSupervisorAuthenticodeIdentity } from "../prepare-codevalanche-process-supervisor-package.mjs"
import {
  CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS,
  verifyCodevalancheDesktopUpdateFeedSignature,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts"
import { readCodevalancheDesktopUpdateFeedSignerIdentity } from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSignerIdentity.ts"
import { verifyTauriUpdaterSignature } from "./tauri-updater-signature-verifier.mjs"
import { getEnvironment } from "../../lib/config/environment.ts"

const WINDOWS_DELIVERY_KIT_RECEIPT_SCHEMA = "codevalanche.windows-delivery-kit-verification@1"

export class WindowsDeliveryKitRefusal extends Error {
  /** @param {string} code @param {string} detail */
  constructor(code, detail) {
    super(`${code}: ${detail}`)
    this.code = code
  }
}

const refuse = (code, detail) => { throw new WindowsDeliveryKitRefusal(code, detail) }
const SHA256_HEX = /^[a-f0-9]{64}$/u

/**
 * Authenticode on the exact file. `identity` is `{ subjectSha256, thumbprintSha256 }`.
 * `readIdentity` is the product's own probe (Get-AuthenticodeSignature); it
 * throws on HashMismatch / untrusted / unreadable, which is a refusal here.
 */
export function checkWindowsInstallerAuthenticode({ installerPath, identity, readIdentity = readCodevalancheProcessSupervisorAuthenticodeIdentity }) {
  if (!identity || !SHA256_HEX.test(String(identity.subjectSha256 || "")) || !SHA256_HEX.test(String(identity.thumbprintSha256 || ""))) {
    refuse("authenticode_publisher_pin_missing", "no expected publisher identity configured; an unpinned signature is not accepted")
  }
  const result = corroborateCodevalancheDesktopInstallerSigner({ installerPath, identity, readIdentity })
  if (result.kind !== "corroborated") {
    const code = result.code === "feed_signer_installer_unsigned" ? "authenticode_unsigned"
      : result.code === "feed_signer_identity_installer_mismatch" ? "authenticode_publisher_mismatch"
        : "authenticode_invalid"
    refuse(code, result.detail)
  }
  return { status: "valid", subjectSha256: result.observed.subjectSha256, thumbprintSha256: result.observed.thumbprintSha256 }
}

/** Feed signature + feed installer record vs the exact bytes. */
export function checkWindowsInstallerFeedIntegrity({ installerBytes, installerFileName, feed, trustedFeedPublicKeys = CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS, observedSigner = null }) {
  const verified = verifyCodevalancheDesktopUpdateFeedSignature(feed, trustedFeedPublicKeys)
  if (!verified.ok) refuse(`feed_${verified.code}`, "the update feed signature does not verify against the trusted feed keys")
  const installer = verified.body.installer
  if (!installer || typeof installer !== "object") refuse("feed_installer_missing", "feed has no installer record")
  if (installer.fileName !== installerFileName) refuse("feed_installer_name_mismatch", `feed names ${JSON.stringify(installer.fileName)}, not ${JSON.stringify(installerFileName)}`)
  if (installer.sizeBytes !== installerBytes.length) refuse("feed_installer_size_mismatch", `feed says ${installer.sizeBytes} bytes, file has ${installerBytes.length}`)
  const sha512 = createHash("sha512").update(installerBytes).digest("base64")
  if (installer.sha512 !== sha512) refuse("feed_installer_sha512_mismatch", "installer bytes differ from the feed's sha512")
  const feedSigner = readCodevalancheDesktopUpdateFeedSignerIdentity(verified.body)
  if (feedSigner.kind === "refused") refuse("feed_signer_identity_invalid", feedSigner.detail ?? feedSigner.code)
  if (feedSigner.kind === "identity" && observedSigner
    && (feedSigner.identity.subjectSha256 !== observedSigner.subjectSha256 || feedSigner.identity.thumbprintSha256 !== observedSigner.thumbprintSha256)) {
    refuse("feed_signer_identity_mismatch", "the feed pins a different publisher than the installer's Authenticode leaf")
  }
  return { keyId: verified.keyId, sha512, signerPinned: feedSigner.kind === "identity" }
}

/**
 * The whole kit. Every check that has an input is mandatory; Authenticode is
 * always mandatory. Throws WindowsDeliveryKitRefusal on the first failure.
 */
export function verifyWindowsDeliveryKit(input) {
  const installerPath = path.resolve(String(input?.installerPath ?? ""))
  let installerBytes
  try {
    if (!statSync(installerPath).isFile()) throw new Error("not a file")
    installerBytes = readFileSync(installerPath)
  } catch {
    refuse("installer_missing", installerPath)
  }
  const installerFileName = path.basename(installerPath)
  const sha256 = createHash("sha256").update(installerBytes).digest("hex")
  if (input.expectedSha256 != null) {
    const expected = String(input.expectedSha256).trim().toLowerCase()
    if (!SHA256_HEX.test(expected)) refuse("expected_sha256_invalid", "expected SHA-256 must be 64 hex")
    if (expected !== sha256) refuse("installer_sha256_mismatch", `installer is ${sha256}, delivery record says ${expected}`)
  }
  const authenticode = checkWindowsInstallerAuthenticode({ installerPath, identity: input.identity, readIdentity: input.readIdentity })
  const feed = input.feed == null ? null : checkWindowsInstallerFeedIntegrity({
    installerBytes, installerFileName, feed: input.feed, trustedFeedPublicKeys: input.trustedFeedPublicKeys, observedSigner: authenticode,
  })
  if (input.requireFeed && !feed) refuse("feed_missing", "this kit must carry its update feed")
  let updaterSignature = null
  if (input.updaterSignature) {
    try {
      updaterSignature = verifyTauriUpdaterSignature({ ...input.updaterSignature, installerBytes, installerFileName })
    } catch (error) {
      refuse(`updater_${error?.code ?? "signature_refused"}`, error instanceof Error ? error.message : String(error))
    }
  }
  return {
    schema: WINDOWS_DELIVERY_KIT_RECEIPT_SCHEMA,
    status: "verified",
    installerFileName,
    installerSize: installerBytes.length,
    installerSha256: sha256,
    authenticode,
    feed,
    updaterSignature,
  }
}

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith("--")) throw new Error(`unexpected argument ${arg}`)
    if (arg === "--require-feed") { options["require-feed"] = true; continue }
    const value = argv[index + 1]
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`)
    options[arg.slice(2)] = value
    index += 1
  }
  return options
}

/**
 * CLI: --installer <exe> [--expected-sha256 <hex>] [--feed <feed.json>] [--require-feed]
 *      [--updater-signature <exe.sig> --updater-public-key <file> --source-commit <sha> [--expected-production-key-sha256 <hex>]]
 * The publisher pins come from CODEVALANCHE_DESKTOP_RELEASE_SIGNER_IDENTITY_PATH or the
 * CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256 / _THUMBPRINT_SHA256 pair.
 */
function runWindowsDeliveryKitCli(argv, env = getEnvironment()) {
  const options = parseArgs(argv)
  if (!options.installer) throw new Error("--installer is required")
  const resolved = readCodevalancheDesktopFeedSignerIdentity({ env })
  if (resolved.kind === "refused") refuse("authenticode_publisher_pin_invalid", `${resolved.code}: ${resolved.detail}`)
  return verifyWindowsDeliveryKit({
    installerPath: options.installer,
    expectedSha256: options["expected-sha256"] ?? null,
    identity: resolved.kind === "identity" ? resolved.identity : null,
    feed: options.feed ? JSON.parse(readFileSync(path.resolve(options.feed), "utf8")) : null,
    requireFeed: options["require-feed"] === true,
    updaterSignature: options["updater-signature"] ? {
      signatureBase64: readFileSync(path.resolve(options["updater-signature"]), "utf8"),
      publicKeyBase64: readFileSync(path.resolve(options["updater-public-key"] ?? ""), "utf8"),
      sourceCommit: options["source-commit"],
      expectedProductionPublicKeySha256: options["expected-production-key-sha256"] ?? null,
    } : null,
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.stdout.write(`${JSON.stringify(runWindowsDeliveryKitCli(process.argv.slice(2)), null, 2)}\n`)
  } catch (error) {
    process.stderr.write(`[delivery-kit] REFUSED ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = error instanceof WindowsDeliveryKitRefusal ? 2 : 1
  }
}
