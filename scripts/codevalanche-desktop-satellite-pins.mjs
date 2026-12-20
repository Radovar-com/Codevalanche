// CV-016 / CV-019 (security audit, 17 Oct 2026): the SHA-256 of the two
// packaged satellites the shell runs with authority over updates is compiled
// INTO the shell (desktop/src-tauri/build.rs ->
// src/commands/authorities/pinned_satellites.rs). A hash that only lived in the
// manifest beside the satellite was co-writable with it.
//
// This module re-hashes each STAGED executable (never trusting the manifest's
// own claim) and returns the env the Tauri build hands to cargo. A satellite the
// payload ships must be staged and must match its manifest, or the build stops:
// a shell that ships a satellite it cannot name refuses to run it.

import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

const SHA256 = /^[0-9a-f]{64}$/u
// Cargo's executable suffix: the staged satellites are named by the host that
// built them (the Linux package ships the bare names).
const EXE = process.platform === "win32" ? ".exe" : ""

export const CODEVALANCHE_DESKTOP_SATELLITE_PINS = Object.freeze([
  Object.freeze({
    env: "CODEVALANCHE_PINNED_UPDATER_VERIFIER_SHA256",
    packageDirectory: "updater-verification-package",
    manifestFile: "creator-updater-verification-package.json",
    nameKey: "exeFile",
    expectedName: `codevalanche-updater-verification${EXE}`,
    hashKey: "exeSha256",
  }),
  Object.freeze({
    env: "CODEVALANCHE_PINNED_CLI_UPDATE_HOST_SHA256",
    packageDirectory: "cli-update-package",
    manifestFile: "cli-update-manifest.json",
    nameKey: "binary",
    expectedName: `codevalanche-cli-update-host${EXE}`,
    hashKey: "sha256",
  }),
])

/** The payload resource key a staged `.creator/<directory>/` ships under. */
export function satelliteResourceKey(packageDirectory) {
  return `../../.creator/${packageDirectory}/`
}

function fail(code, detail) {
  throw new Error(`[satellite-pins] ${code}: ${detail}`)
}

/**
 * @param {string} repoRoot
 * @param {{ shipped: (packageDirectory: string) => boolean }} options
 *   `shipped` says whether the payload carries that package; only a shipped
 *   satellite is required (a shell-only payload carries none).
 * @returns {Record<string, string>} env names -> lowercase SHA-256
 */
export function resolveCodevalancheDesktopSatellitePins(repoRoot, { shipped }) {
  const env = {}
  for (const pin of CODEVALANCHE_DESKTOP_SATELLITE_PINS) {
    if (!shipped(pin.packageDirectory)) continue
    const directory = path.join(repoRoot, ".creator", pin.packageDirectory)
    const manifestPath = path.join(directory, pin.manifestFile)
    if (!existsSync(manifestPath)) fail("satellite_manifest_missing", manifestPath)
    let manifest
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    } catch {
      fail("satellite_manifest_invalid", manifestPath)
    }
    if (manifest?.[pin.nameKey] !== pin.expectedName) {
      fail("satellite_name_unexpected", `${manifestPath} ${pin.nameKey}=${JSON.stringify(manifest?.[pin.nameKey])}`)
    }
    const claimed = manifest[pin.hashKey]
    if (typeof claimed !== "string" || !SHA256.test(claimed)) fail("satellite_manifest_hash_invalid", manifestPath)
    const exePath = path.join(directory, pin.expectedName)
    if (!existsSync(exePath)) fail("satellite_executable_missing", exePath)
    const actual = createHash("sha256").update(readFileSync(exePath)).digest("hex")
    if (actual !== claimed) fail("satellite_hash_mismatch", `${exePath} is ${actual}, manifest says ${claimed}`)
    env[pin.env] = actual
  }
  return env
}
