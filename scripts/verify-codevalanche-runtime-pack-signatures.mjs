// Verifies that EVERY runtime-pack descriptor shipped in desktop/runtime-packs
// is bound by one of the two authenticity regimes the product actually uses.
//
// WHY THIS EXISTS — a correction, recorded rather than quietly fixed.
//
// I previously reported "three descriptors, two .sig files, so the Codex pack
// ships unsigned" as a defect. That was an incomplete reading of
// lib/ai/runtimePackRegistry.ts, and this script encodes what is actually true
// so the question is answered by a command instead of by eyeballing a
// directory listing:
//
//   REGIME A — on-demand pack sources (ON_DEMAND_RUNTIME_PACK_SOURCES).
//     The registry short-circuits these BEFORE the `.sig` lookup:
//         if (ON_DEMAND_RUNTIME_PACK_SOURCES.some(s => s.packId === descriptor.packId)) {
//           ...; continue;   // never reaches the .sig read
//         }
//     Their descriptor is bound by `descriptorSha256`, pinned IN CODE, and their
//     payload by a publisher block (`authenticode+npm` for Codex, an ed25519
//     sidecar named by `signatureFile` for llama.cpp). A missing `.sig` next to
//     an `authenticode+npm` descriptor is therefore CORRECT, not a gap.
//
//   REGIME B — everything else. The registry reads `<descriptor>.sig` and
//     `continue`s (fail-closed skip) if it is missing or does not verify against
//     the pinned public key.
//
// A descriptor bound by NEITHER regime is a real defect: it would either be
// silently skipped at runtime, or admitted with nothing pinning its bytes.
//
// Usage:
//   node scripts/verify-codevalanche-runtime-pack-signatures.mjs
//   node scripts/verify-codevalanche-runtime-pack-signatures.mjs --receipt <path>

import crypto from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const PACKS_DIR = path.join(repoRoot, "desktop", "runtime-packs")
const PUBLIC_KEY = path.join(PACKS_DIR, "codevalanche-pack-signing-public.pem")
const REGISTRY = path.join(repoRoot, "lib", "ai", "runtimePackRegistry.ts")
// The on-demand sources and their descriptorSha256 pins live here since the
// registry split; the registry imports them.
const SOURCES = path.join(repoRoot, "lib", "ai", "runtimePackSources.ts")
// The Codex package step of the installer build pins the descriptor of each processor.
const CODEX_PACKAGE = path.join(repoRoot, "scripts", "prepare-codevalanche-codex-cli-package.mjs")
const DESCRIPTOR_SUFFIX = ".codevalanche-runtime-pack.json"

/**
 * Reads the in-code pins out of the registry source. Deliberately a source
 * read rather than an import: this script must work without a TypeScript
 * loader, and the pins are the thing being checked, so reading them from the
 * file that declares them is the point.
 */
export function readCodevalancheOnDemandPackPins(registrySource) {
  const pins = new Map()
  const pattern = /descriptorFile:\s*"([^"]+)",\s*\n\s*descriptorSha256:\s*"([a-f0-9]{64})"/gu
  let match = pattern.exec(registrySource)
  while (match) {
    pins.set(match[1], match[2])
    match = pattern.exec(registrySource)
  }
  const signatureFiles = new Set(
    [...registrySource.matchAll(/signatureFile:\s*"([^"]+)"/gu)].map((entry) => entry[1]),
  )
  return { pins, signatureFiles }
}

/** The two Codex pins of the installer build: that build stops when a descriptor's bytes differ from them. */
export function readCodevalancheCodexPackagePins(packageSource) {
  const version = /const CODEX_PACKAGE_VERSION = "([^"]+)"/u.exec(packageSource)?.[1]
  const pair = /const CODEX_DESCRIPTOR_SHA256 = arch === "arm64"\s*\? "([a-f0-9]{64})"\s*: "([a-f0-9]{64})"/u.exec(packageSource)
  if (!version || !pair) return new Map()
  return new Map([["win32-arm64", pair[1]], ["win32-x64", pair[2]]]
    .map(([platform, sha256]) => [`codex-cli-${version}-${platform}${DESCRIPTOR_SUFFIX}`, sha256]))
}

export function verifyCodevalancheRuntimePackSignatures(options = {}) {
  const packsDir = options.packsDir ? path.resolve(options.packsDir) : PACKS_DIR
  const errors = []
  const results = []

  if (!existsSync(packsDir)) return { ok: false, errors: ["runtime_packs_dir_missing"], results }
  if (!existsSync(PUBLIC_KEY)) return { ok: false, errors: ["pinned_public_key_missing"], results }
  if (!existsSync(REGISTRY)) return { ok: false, errors: ["runtime_pack_registry_missing"], results }

  const publicKey = crypto.createPublicKey(readFileSync(PUBLIC_KEY, "utf8"))
  const pinSource = [REGISTRY, SOURCES].filter((file) => existsSync(file)).map((file) => readFileSync(file, "utf8")).join("\n")
  const { pins, signatureFiles } = readCodevalancheOnDemandPackPins(pinSource)

  if (existsSync(CODEX_PACKAGE)) {
    for (const [name, sha256] of readCodevalancheCodexPackagePins(readFileSync(CODEX_PACKAGE, "utf8"))) {
      if (pins.has(name) && pins.get(name) !== sha256) errors.push(`runtime_pack_descriptor_pins_disagree:${name}`)
      else pins.set(name, sha256)
    }
  }

  const descriptors = readdirSync(packsDir).filter((name) => name.endsWith(DESCRIPTOR_SUFFIX)).sort()
  if (descriptors.length === 0) errors.push("no_runtime_pack_descriptors")

  for (const name of descriptors) {
    const descriptorPath = path.join(packsDir, name)
    const signaturePath = `${descriptorPath}.sig`
    const raw = readFileSync(descriptorPath)
    // The signer normalizes CRLF to LF before signing so a CRLF checkout does
    // not unsign the file; the pin is computed over the bytes as they sit.
    const normalized = Buffer.from(raw.toString("utf8").replace(/\r\n/gu, "\n"), "utf8")
    const sha256Raw = crypto.createHash("sha256").update(raw).digest("hex")
    const sha256Lf = crypto.createHash("sha256").update(normalized).digest("hex")

    const pinnedSha256 = pins.get(name) || null
    const requiresSidecarSignature = signatureFiles.has(`${name}.sig`) || pinnedSha256 === null
    const signaturePresent = existsSync(signaturePath)

    let signatureVerifies = null
    if (signaturePresent) {
      try {
        signatureVerifies = crypto.verify(
          null,
          normalized,
          publicKey,
          Buffer.from(readFileSync(signaturePath, "utf8").trim(), "base64"),
        )
      } catch {
        signatureVerifies = false
      }
    }

    const pinMatches = pinnedSha256 === null
      ? null
      : (sha256Raw === pinnedSha256 || sha256Lf === pinnedSha256)

    const regime = pinnedSha256 !== null ? "on-demand-source-pin" : "ed25519-sidecar"
    const entry = {
      descriptor: name,
      regime,
      sizeBytes: statSync(descriptorPath).size,
      sha256: sha256Raw,
      pinnedSha256,
      pinMatches,
      requiresSidecarSignature,
      signaturePresent,
      signatureVerifies,
      bound: false,
    }

    if (pinnedSha256 !== null && pinMatches !== true) {
      errors.push(`runtime_pack_descriptor_pin_mismatch:${name}`)
    }
    if (requiresSidecarSignature) {
      if (!signaturePresent) errors.push(`runtime_pack_signature_missing:${name}`)
      else if (signatureVerifies !== true) errors.push(`runtime_pack_signature_invalid:${name}`)
    }
    entry.bound = (pinnedSha256 !== null && pinMatches === true)
      || (signaturePresent && signatureVerifies === true)
    if (!entry.bound) errors.push(`runtime_pack_descriptor_unbound:${name}`)
    results.push(entry)
  }

  return {
    ok: errors.length === 0,
    schema: "codevalanche.desktop.runtime-pack-signature-audit@1",
    generatedAt: new Date().toISOString(),
    packsDir,
    publicKey: PUBLIC_KEY,
    errors,
    results,
  }
}

function runCli() {
  const receiptIndex = process.argv.indexOf("--receipt")
  const report = verifyCodevalancheRuntimePackSignatures()
  for (const entry of report.results) {
    console.log(
      `[pack-signatures] ${entry.descriptor} regime=${entry.regime}`
      + ` pin=${entry.pinMatches === null ? "n/a" : entry.pinMatches}`
      + ` sig=${entry.signaturePresent ? entry.signatureVerifies : "absent"}`
      + ` required=${entry.requiresSidecarSignature} bound=${entry.bound}`,
    )
  }
  if (receiptIndex >= 0 && process.argv[receiptIndex + 1]) {
    const receiptPath = path.resolve(process.argv[receiptIndex + 1])
    mkdirSync(path.dirname(receiptPath), { recursive: true })
    writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log(`[pack-signatures] receipt ${receiptPath}`)
  }
  if (!report.ok) {
    for (const error of report.errors) console.error(`[pack-signatures] ERROR ${error}`)
    process.exitCode = 1
  } else {
    console.log(`[pack-signatures] all ${report.results.length} descriptors are bound`)
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    runCli()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
