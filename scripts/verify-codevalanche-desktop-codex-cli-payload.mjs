// Proves the shipped Codex CLI is the one the build staged — against the
// UNPACKED ARTIFACT, not against the staging directory.
//
// WHY A SEPARATE VERIFIER. `prepare-codevalanche-codex-cli-package.mjs` asserts
// the closure it just wrote, which only proves the copy out of `node_modules`
// was complete. Everything that can still go wrong happens AFTER it: the Tauri
// bundler resolves the resource map, NSIS compresses and writes the payload,
// and Windows' path limits apply to the installed tree. A 408 MB payload is
// exactly the size at which a silent truncation is plausible, and a truncated
// Codex installs cleanly, resolves an executable and fails at the first turn.
//
// WHAT "TAMPERED" MEANS HERE. The manifest carries a SHA-256 for every file, so
// this recomputes them. It is an integrity check against accident and against
// post-build edits — it is NOT a signature, and this file does not pretend
// otherwise: the manifest travels with the payload, so anyone who can rewrite
// one can rewrite the other. The authenticity claim for these bytes is the npm
// lockfile pin plus the release's own signing, which is deferred by owner
// decision and reported as deferred.
//
// Usage:
//   node scripts/verify-codevalanche-desktop-codex-cli-payload.mjs --root <resources dir>

import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

import {
  CODEVALANCHE_CODEX_CLI_ENTRYPOINT,
  CODEVALANCHE_CODEX_CLI_MANIFEST_FILE,
  CODEVALANCHE_CODEX_CLI_REQUIRED_FILES,
  assertCodexPayloadClosure,
  inventoryCodexPayload,
} from "./prepare-codevalanche-codex-cli-package.mjs"

/** Where the payload map puts the package inside a packaged install. */
export const CODEVALANCHE_CODEX_CLI_RESOURCE_SUBPATH = path.join("runtime", "codex-cli")

export function verifyCodevalancheDesktopCodexCliPayload(input) {
  const packageRoot = path.resolve(input.packageRoot)
  const failures = []
  const fail = (reason) => {
    failures.push(reason)
    return { ok: false, packageRoot, failures }
  }

  if (!existsSync(packageRoot) || !statSync(packageRoot).isDirectory()) {
    return fail(`the bundled Codex package is absent: ${packageRoot}`)
  }
  const manifestPath = path.join(packageRoot, CODEVALANCHE_CODEX_CLI_MANIFEST_FILE)
  if (!existsSync(manifestPath)) {
    return fail(`the bundled Codex package has no ${CODEVALANCHE_CODEX_CLI_MANIFEST_FILE}`)
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  } catch {
    return fail(`${CODEVALANCHE_CODEX_CLI_MANIFEST_FILE} is not readable JSON`)
  }
  if (manifest.format !== "codevalanche-codex-cli-package/v2") {
    return fail(`unexpected manifest format: ${String(manifest.format)}`)
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    return fail("the manifest carries no file inventory to verify against")
  }

  // The closure the RUNTIME needs, checked against the manifest's own claim and
  // against the tree, so neither one can drop a required file on its own.
  const declaredRequired = Array.isArray(manifest.requiredFiles) ? manifest.requiredFiles : []
  for (const required of CODEVALANCHE_CODEX_CLI_REQUIRED_FILES) {
    if (!declaredRequired.includes(required)) {
      failures.push(`the manifest does not require ${required}`)
    }
  }

  const observed = inventoryCodexPayload(packageRoot)
  try {
    assertCodexPayloadClosure(observed, "codex-cli-payload")
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error))
  }

  const observedByFile = new Map(observed.map((entry) => [entry.file, entry]))
  for (const declared of manifest.files) {
    const actual = observedByFile.get(declared.file)
    if (!actual) {
      failures.push(`missing from the shipped payload: ${declared.file}`)
      continue
    }
    observedByFile.delete(declared.file)
    if (actual.sizeBytes !== declared.sizeBytes) {
      failures.push(
        `${declared.file} is ${actual.sizeBytes} bytes, the manifest declares ${declared.sizeBytes}`,
      )
      continue
    }
    if (actual.sha256 !== declared.sha256) {
      failures.push(`${declared.file} does not hash to its declared sha256`)
    }
  }
  // A file the manifest never mentioned is as much a payload defect as a
  // missing one: something wrote into the shipped tree after staging.
  for (const unexpected of observedByFile.keys()) {
    failures.push(`unexpected file in the shipped payload: ${unexpected}`)
  }

  const entrypoint = path.join(packageRoot, ...CODEVALANCHE_CODEX_CLI_ENTRYPOINT.split("/"))
  if (!existsSync(entrypoint)) {
    failures.push(`the resolver's entrypoint is absent: ${CODEVALANCHE_CODEX_CLI_ENTRYPOINT}`)
  } else {
    const actual = observed.find((entry) => entry.file === CODEVALANCHE_CODEX_CLI_ENTRYPOINT)
    if (!actual || actual.sha256 !== manifest.entrypointSha256) {
      failures.push("the entrypoint does not hash to the manifest's entrypointSha256")
    }
  }

  const totalBytes = observed.reduce((sum, entry) => sum + entry.sizeBytes, 0)
  return {
    ok: failures.length === 0,
    packageRoot,
    failures,
    engineVersion: manifest.engineVersion ?? null,
    entrypointSha256: manifest.entrypointSha256 ?? null,
    fileCount: observed.length,
    totalBytes,
  }
}

const isMain = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const argv = process.argv.slice(2)
  const rootIndex = argv.indexOf("--root")
  const resourcesRoot = rootIndex >= 0 ? argv[rootIndex + 1] : null
  if (!resourcesRoot) {
    throw new Error("[codex-cli-payload] --root <resources dir> is required")
  }
  const result = verifyCodevalancheDesktopCodexCliPayload({
    packageRoot: path.join(
      path.resolve(resourcesRoot),
      CODEVALANCHE_CODEX_CLI_RESOURCE_SUBPATH,
    ),
  })
  if (!result.ok) {
    console.error(`[codex-cli-payload] REFUSED (${result.failures.length} finding(s)):`)
    for (const failure of result.failures) console.error(`  - ${failure}`)
    process.exit(1)
  }
  console.log(
    `[codex-cli-payload] verified Codex ${result.engineVersion}: `
    + `${result.fileCount} files, ${(result.totalBytes / 1024 / 1024).toFixed(1)} MiB, `
    + `entrypoint sha256=${result.entrypointSha256}`,
  )
}
