// Stages the vendored Codex CLI into the Windows bundle payload.
//
// WHY THIS EXISTS (owner decision, 2026-08-30)
// -------------------------------------------
// Codex used to reach an installed app ONLY as an on-demand runtime pack: a
// 150 MB npm tarball described by
// `desktop/runtime-packs/codex-cli-0.179.0-win32-x64.codevalanche-runtime-pack.json`
// and activated through `lib/ai/runtimePackActivation.ts`. Two facts made that
// a dead end in the shipped product, both measured against the running
// 0.2.0-dev build:
//
//   1. NOTHING EVER INSTALLED IT. `POST /api/codevalanche-desktop/runtime-packs`
//      is the only door, and no renderer calls it — grep the tree. So no
//      installation ever grew an `active-codex-cli-win32-x64.json` pointer.
//   2. Everything downstream therefore failed QUIETLY. The runtime inventory
//      reported `codex: missing`, `resolveCodevalancheDesktopHarnessExecutability`
//      turned that into `codex -> absent`, and the model picker — which drops
//      any option whose harness cannot run — silently removed every `openai:*`
//      and `codex:*` model. The user saw a picker with no GPT models in it and
//      an OpenAI card that still said "Connected". The Codex rate-limit probe
//      spawns the same binary, so the weekly usage bar also froze on whatever
//      it last read (25 hours stale at the time of the report).
//
// The owner chose to ship the binary rather than add a download button, so this
// puts it in the installer. The bytes are the ones npm already resolved for the
// pinned `@openai/codex@0.179.0` dependency — the SAME build the runtime pack
// describes, taken from the lockfile-pinned platform package rather than
// downloaded again at build time.
//
// SIZE IS THE TRADE, AND IT IS DELIBERATE. The vendor tree is ~399 MB unpacked
// (codex.exe alone is 298 MB). The receipt this writes records the staged byte
// count so the artifact verifier and the build receipt can state the cost
// instead of discovering it.

import { findCodevalancheVcRedistFolders } from "./prepare-codevalanche-vc-runtime-package.mjs"
import { classifyWindowsBinary, windowsTarget } from "./codevalanche-desktop-windows-target.mjs"
import {
  closeSync,
  constants,
  cpSync,
  copyFileSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { getEnvironment } from "../lib/config/environment.ts"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))

const CODEX_PACKAGE_NAME = "@openai/codex"
const CODEX_PACKAGE_VERSION = "0.179.0"
/** The platform package npm installs for the pinned `@openai/codex`. */
const { arch, platform, triple: CODEX_TARGET_TRIPLE } = windowsTarget()
const CODEX_PLATFORM_PACKAGE = `@openai/codex-${platform}`
const CODEX_PLATFORM_PACKAGE_NAME = "@openai/codex"
const CODEX_PLATFORM_VERSION = `${CODEX_PACKAGE_VERSION}-${platform}`
const CODEX_PLATFORM_RESOLVED = `https://registry.npmjs.org/@openai/codex/-/codex-${CODEX_PLATFORM_VERSION}.tgz`
const CODEX_PLATFORM_INTEGRITY = arch === "arm64"
  ? "sha512-qD1noukqopmXQG7PXztLkEGFQGVZGck+AsR5wOgyzHL3nmSHzTkD58IEh1eFwHCOuj4fYcTdLDno6lqc1d51hQ=="
  : "sha512-+5PWoSzczP4pq5IiBTSSyQme0kbpYBRYqKbpZ8lxkH3InEa93WlHhYEAJ/yWem1zE2/YboHeF4hgoSC8Aj+mdg=="
const CODEX_DESCRIPTOR_FILE = `codex-cli-${CODEX_PLATFORM_VERSION}.codevalanche-runtime-pack.json`
const CODEX_DESCRIPTOR_SHA256 = arch === "arm64"
  ? "8537fe9825a2075e7d9cfc5e78e64cb6c2358d4031af3cfcc7df0f1aab8e7928"
  : "778342f72ee6ca2cd8dbddc80d3a44875ee7a84fcf75f424cd868bc1c0480d36"
export const CODEVALANCHE_CODEX_CLI_HASH_CHUNK_BYTES = 1024 * 1024
/** Relative to the staged root — the one file the resolver runs. */
export const CODEVALANCHE_CODEX_CLI_ENTRYPOINT = "bin/codex.exe"
export const CODEVALANCHE_CODEX_CLI_MANIFEST_FILE = "codevalanche-codex-cli-package.json"

/**
 * The closure Codex needs to RUN, not merely to exist.
 *
 * `codex.exe` alone is not a working Codex: it shells out to its command runner
 * and its sandbox setup, and its search path expects the vendored ripgrep. A
 * payload missing any of these installs cleanly, resolves an executable, passes
 * a "the binary is there" check, and then fails at the first turn — which is
 * the failure mode this whole change exists to end. Naming them here makes a
 * truncated or partially-copied payload a BUILD failure instead of a runtime
 * one, and the artifact verifier re-checks the same list against what actually
 * shipped.
 */
export const CODEVALANCHE_CODEX_CLI_REQUIRED_FILES = Object.freeze([
  "bin/codex.exe",
  "bin/codex-code-mode-host.exe",
  "codex-package.json",
  "codex-path/rg.exe",
  "codex-resources/codex-command-runner.exe",
  "codex-resources/codex-windows-sandbox-setup.exe",
])

export function readPinnedCodexPackageContract(input = {}) {
  const sourceRepoRoot = path.resolve(input.repoRoot || repoRoot)
  const nodeModulesRoot = path.resolve(input.nodeModulesRoot || path.join(sourceRepoRoot, "node_modules"))
  const declared = readJson(path.join(sourceRepoRoot, "package.json"), "package.json is unreadable")
  const lock = readJson(path.join(sourceRepoRoot, "package-lock.json"), "package-lock.json is unreadable")
  const pinned = declared.dependencies?.[CODEX_PACKAGE_NAME] ?? declared.devDependencies?.[CODEX_PACKAGE_NAME]
  if (pinned !== CODEX_PACKAGE_VERSION) {
    throw new Error(
      `[codex-cli-package] ${CODEX_PACKAGE_NAME} must be pinned exactly to ${CODEX_PACKAGE_VERSION}, found "${String(pinned)}"`,
    )
  }

  const packageRoot = path.join(nodeModulesRoot, "@openai", "codex")
  // Cross builds cannot mutate the host npm tree. The extracted npm package
  // is subject to the same lock, descriptor, link and full-file hash checks.
  const extracted = arch === "arm64" && getEnvironment().CODEVALANCHE_CODEX_ARM64_ROOT
  const platformRoot = extracted ? path.resolve(extracted) : path.join(nodeModulesRoot, CODEX_PLATFORM_PACKAGE)
  assertDirectoryChainWithoutLinks(nodeModulesRoot, packageRoot)
  assertDirectoryChainWithoutLinks(extracted ? platformRoot : nodeModulesRoot, platformRoot)
  const packageManifestPath = path.join(packageRoot, "package.json")
  const platformManifestPath = path.join(platformRoot, "package.json")
  assertTrustedRegularFile(packageManifestPath)
  assertTrustedRegularFile(platformManifestPath)
  const packageManifest = readJson(packageManifestPath, "installed package manifest is unreadable")
  const platformManifest = readJson(platformManifestPath, "installed platform manifest is unreadable")
  const expectedAlias = `npm:${CODEX_PACKAGE_NAME}@${CODEX_PLATFORM_VERSION}`
  if (packageManifest.name !== CODEX_PACKAGE_NAME
      || packageManifest.version !== CODEX_PACKAGE_VERSION
      || packageManifest.optionalDependencies?.[CODEX_PLATFORM_PACKAGE] !== expectedAlias) {
    throw new Error("[codex-cli-package] root package identity does not match the exact declared optional dependency")
  }
  if (platformManifest.name !== CODEX_PLATFORM_PACKAGE_NAME
      || platformManifest.version !== CODEX_PLATFORM_VERSION
      || JSON.stringify(platformManifest.os) !== JSON.stringify(["win32"])
      || JSON.stringify(platformManifest.cpu) !== JSON.stringify([arch])) {
    throw new Error(`[codex-cli-package] platform package identity does not match ${CODEX_PACKAGE_NAME} ${CODEX_PLATFORM_VERSION}`)
  }

  const rootLock = lock.packages?.["node_modules/@openai/codex"]
  const platformLock = lock.packages?.[`node_modules/${CODEX_PLATFORM_PACKAGE}`]
  if (!rootLock || rootLock.version !== CODEX_PACKAGE_VERSION
      || rootLock.optionalDependencies?.[CODEX_PLATFORM_PACKAGE] !== expectedAlias) {
    throw new Error("[codex-cli-package] root lock identity does not bind the exact optional platform package")
  }
  if (!platformLock
      || platformLock.name !== CODEX_PLATFORM_PACKAGE_NAME
      || platformLock.version !== CODEX_PLATFORM_VERSION
      || platformLock.resolved !== CODEX_PLATFORM_RESOLVED
      || platformLock.integrity !== CODEX_PLATFORM_INTEGRITY
      || platformLock.optional !== true
      || JSON.stringify(platformLock.os) !== JSON.stringify(["win32"])
      || JSON.stringify(platformLock.cpu) !== JSON.stringify([arch])) {
    throw new Error("[codex-cli-package] platform lock identity does not bind the exact Windows artifact")
  }

  const descriptorPath = path.join(sourceRepoRoot, "desktop", "runtime-packs", CODEX_DESCRIPTOR_FILE)
  let descriptorText
  let descriptor
  try {
    descriptorText = readFileSync(descriptorPath, "utf8")
    const normalized = descriptorText.replace(/\r\n/gu, "\n")
    if (createHash("sha256").update(normalized).digest("hex") !== CODEX_DESCRIPTOR_SHA256) {
      throw new Error("hash")
    }
    descriptor = JSON.parse(descriptorText)
  } catch {
    throw new Error("[codex-cli-package] pinned runtime descriptor identity is invalid")
  }
  if (descriptor.packId !== `codex-cli-${platform}`
      || descriptor.engineVersion !== CODEX_PACKAGE_VERSION
      || descriptor.entrypoint !== CODEVALANCHE_CODEX_CLI_ENTRYPOINT
      || !Array.isArray(descriptor.payload)) {
    throw new Error("[codex-cli-package] pinned runtime descriptor contract is invalid")
  }
  const expectedFiles = normalizeInventory(descriptor.payload)

  const vendorRoot = path.join(platformRoot, "vendor", CODEX_TARGET_TRIPLE)
  assertDirectoryChainWithoutLinks(platformRoot, vendorRoot)
  return Object.freeze({
    packageName: CODEX_PACKAGE_NAME,
    version: CODEX_PACKAGE_VERSION,
    platformAlias: CODEX_PLATFORM_PACKAGE,
    platformPackageName: CODEX_PLATFORM_PACKAGE_NAME,
    platformVersion: CODEX_PLATFORM_VERSION,
    platformOs: Object.freeze(["win32"]),
    platformCpu: Object.freeze([arch]),
    platformResolved: CODEX_PLATFORM_RESOLVED,
    platformIntegrity: CODEX_PLATFORM_INTEGRITY,
    descriptorFile: CODEX_DESCRIPTOR_FILE,
    descriptorSha256: CODEX_DESCRIPTOR_SHA256,
    expectedFiles: Object.freeze(expectedFiles.map((entry) => Object.freeze(entry))),
    targetTriple: CODEX_TARGET_TRIPLE,
    vendorRoot,
  })
}

/**
 * Every file in the staged tree with its size AND its SHA-256.
 *
 * HASHING THE WHOLE CLOSURE, NOT JUST THE ENTRYPOINT. Recording a size for a
 * helper binary proves it is the right LENGTH, which is not an integrity claim
 * at all: the sandbox-setup and command-runner executables are spawned by
 * `codex.exe` with the same privileges the app runs at, so they need the same
 * evidence the entrypoint gets. The cost is one streaming pass over ~399 MB,
 * which is a fraction of the copy that precedes it.
 */
export function inventoryCodexPayload(root) {
  const resolvedRoot = path.resolve(root)
  assertDirectoryChainWithoutLinks(resolvedRoot, resolvedRoot)
  const files = []
  const walk = (directory, prefix) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(directory, entry.name)
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      const metadata = lstatSync(absolute)
      if (entry.isSymbolicLink() || metadata.isSymbolicLink()) {
        throw new Error(`[codex-cli-package] symlink or reparse point in payload: ${relative}`)
      }
      if (metadata.isDirectory()) {
        assertDirectoryChainWithoutLinks(resolvedRoot, absolute)
        walk(absolute, relative)
        continue
      }
      if (!metadata.isFile()) throw new Error(`[codex-cli-package] non-regular payload entry: ${relative}`)
      if (metadata.nlink > 1) throw new Error(`[codex-cli-package] hardlink in payload: ${relative}`)
      if (relative === CODEVALANCHE_CODEX_CLI_MANIFEST_FILE) continue
      files.push({
        file: relative,
        sizeBytes: metadata.size,
        sha256: hashCodexPayloadFile(absolute),
      })
    }
  }
  walk(resolvedRoot, "")
  return files
}

export function hashCodexPayloadFile(filePath, input = {}) {
  const readSyncImpl = input.readSyncImpl ?? readSync
  const handle = openSync(filePath, "r")
  try {
    const before = fstatSync(handle, { bigint: true })
    if (!before.isFile()) throw new Error("[codex-cli-package] payload member is not a regular file")
    if (before.nlink > 1n) throw new Error("[codex-cli-package] hardlink in payload")
    const hash = createHash("sha256")
    const buffer = Buffer.allocUnsafe(CODEVALANCHE_CODEX_CLI_HASH_CHUNK_BYTES)
    let position = 0
    while (position < Number(before.size)) {
      const requested = Math.min(buffer.length, Number(before.size) - position)
      const bytesRead = readSyncImpl(handle, buffer, 0, requested, position)
      if (bytesRead <= 0) throw new Error("[codex-cli-package] unexpected EOF while hashing payload")
      hash.update(buffer.subarray(0, bytesRead))
      position += bytesRead
    }
    const after = fstatSync(handle, { bigint: true })
    if (before.dev !== after.dev || before.ino !== after.ino || before.nlink !== after.nlink
        || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("[codex-cli-package] payload identity changed while hashing")
    }
    return hash.digest("hex")
  } finally {
    closeSync(handle)
  }
}

export function assertCodexPayloadMatchesPinnedInventory(actual, expected) {
  const normalizedActual = normalizeInventory(actual)
  const normalizedExpected = normalizeInventory(expected)
  if (JSON.stringify(normalizedActual) !== JSON.stringify(normalizedExpected)) {
    throw new Error("[codex-cli-package] payload does not match the pinned descriptor inventory")
  }
}

/** Throws unless every file the runtime needs is present in `files`. */
export function assertCodexPayloadClosure(files, label = "codex-cli-package") {
  const present = new Set(files.map((entry) => entry.file))
  const missing = CODEVALANCHE_CODEX_CLI_REQUIRED_FILES.filter((required) => !present.has(required))
  if (missing.length > 0) {
    throw new Error(`[${label}] payload is incomplete; missing: ${missing.join(", ")}`)
  }
  const empty = files.filter((entry) => entry.sizeBytes === 0).map((entry) => entry.file)
  if (empty.length > 0) {
    throw new Error(`[${label}] payload contains empty files: ${empty.join(", ")}`)
  }
}

export function prepareCodevalancheCodexCliPackage(input = {}) {
  const outputRoot = path.resolve(
    input.outputRoot || path.join(repoRoot, ".creator", "codex-cli-package"),
  )
  const contract = readPinnedCodexPackageContract(input)
  const vendorRoot = contract.vendorRoot
  assertCodexOutputDoesNotOverlapSource(vendorRoot, outputRoot)
  const sourceFiles = inventoryCodexPayload(vendorRoot)
  assertCodexPayloadClosure(sourceFiles)
  assertCodexPayloadMatchesPinnedInventory(sourceFiles, contract.expectedFiles)

  snapshotCodevalancheCodexPayloadTree(vendorRoot, outputRoot)

  const entrypoint = path.join(outputRoot, ...CODEVALANCHE_CODEX_CLI_ENTRYPOINT.split("/"))
  const files = inventoryCodexPayload(outputRoot)
  assertCodexPayloadClosure(files)
  if (JSON.stringify(files) !== JSON.stringify(sourceFiles)) {
    throw new Error("[codex-cli-package] staged inventory differs from the verified package source")
  }
  // The ARM64 npm build of rg.exe imports VCRUNTIME140.dll. Preserve the
  // upstream inventory check above and bind the local redist in the final
  // package receipt, alongside the exact vendor bytes.
  const requiredFiles = [...CODEVALANCHE_CODEX_CLI_REQUIRED_FILES]
  if (arch === "arm64") {
    const file = "codex-path/vcruntime140.dll"
    const [crt] = findCodevalancheVcRedistFolders(getEnvironment(), arch) ?? []
    if (!crt) throw new Error("[codex-cli-package] missing ARM64 Visual C++ runtime")
    const source = path.join(crt, "vcruntime140.dll")
    const destination = path.join(outputRoot, file)
    const bytes = readFileSync(source)
    classifyWindowsBinary(file, bytes, arch)
    copyFileSync(source, destination, constants.COPYFILE_EXCL)
    const sha256 = hashCodexPayloadFile(destination)
    if (sha256 !== createHash("sha256").update(bytes).digest("hex")) {
      throw new Error("[codex-cli-package] Visual C++ runtime copy changed")
    }
    files.push({ file, sizeBytes: bytes.length, sha256 })
    requiredFiles.push(file)
  }
  const totalBytes = files.reduce((sum, entry) => sum + entry.sizeBytes, 0)
  const entrypointSha256 = files.find((entry) => entry.file === CODEVALANCHE_CODEX_CLI_ENTRYPOINT).sha256

  writeFileSync(
    path.join(outputRoot, CODEVALANCHE_CODEX_CLI_MANIFEST_FILE),
    `${JSON.stringify({
      format: "codevalanche-codex-cli-package/v2",
      engine: "OpenAI Codex CLI",
      engineVersion: contract.version,
      packageName: contract.packageName,
      platformPackage: contract.platformAlias,
      platformPackageName: contract.platformPackageName,
      platformPackageVersion: contract.platformVersion,
      platformResolved: contract.platformResolved,
      platformIntegrity: contract.platformIntegrity,
      descriptorFile: contract.descriptorFile,
      descriptorSha256: contract.descriptorSha256,
      targetTriple: CODEX_TARGET_TRIPLE,
      entrypoint: CODEVALANCHE_CODEX_CLI_ENTRYPOINT,
      entrypointSha256,
      requiredFiles,
      fileCount: files.length,
      totalBytes,
      // Every shipped byte, hashed. `scripts/verify-codevalanche-desktop-codex-cli-payload.mjs`
      // re-derives this from the INSTALLED tree, so a payload that was
      // truncated by the bundler or edited after staging fails the build.
      files,
      stagedAt: new Date().toISOString(),
    }, null, 2)}\n`,
  )

  return { outputRoot, entrypoint, entrypointSha256, version: contract.version, fileCount: files.length, totalBytes }
}

export function snapshotCodevalancheCodexPayloadTree(vendorRoot, outputRoot) {
  assertCodexOutputDoesNotOverlapSource(vendorRoot, outputRoot)
  rmSync(outputRoot, { recursive: true, force: true })
  mkdirSync(path.dirname(outputRoot), { recursive: true })
  // Codex's strict inventory rejects hardlinks. A filesystem clone retains
  // separate file identities and falls back to an ordinary copy if unsupported.
  cpSync(vendorRoot, outputRoot, {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  })
}

function assertCodexOutputDoesNotOverlapSource(vendorRoot, outputRoot) {
  if (path.resolve(outputRoot) === path.parse(path.resolve(outputRoot)).root
      || isPathWithin(vendorRoot, outputRoot)
      || isPathWithin(outputRoot, vendorRoot)) {
    throw new Error("[codex-cli-package] output path overlaps the package source")
  }
}

function assertDirectoryChainWithoutLinks(root, candidate) {
  const resolvedRoot = path.resolve(root)
  const resolvedCandidate = path.resolve(candidate)
  if (!isPathWithin(resolvedRoot, resolvedCandidate)) {
    throw new Error(`[codex-cli-package] linked package path escapes its root: ${resolvedCandidate}`)
  }
  const relative = path.relative(resolvedRoot, resolvedCandidate)
  let current = resolvedRoot
  for (const segment of ["", ...relative.split(path.sep).filter(Boolean)]) {
    if (segment) current = path.join(current, segment)
    let metadata
    let canonical
    try {
      metadata = lstatSync(current)
      canonical = realpathSync.native(current)
    } catch {
      throw new Error(`[codex-cli-package] package path is unavailable: ${current}`)
    }
    if (!metadata.isDirectory() || metadata.isSymbolicLink()
        || normalizePath(canonical) !== normalizePath(current)) {
      throw new Error(`[codex-cli-package] linked package path is forbidden: ${current}`)
    }
  }
}

function assertTrustedRegularFile(filePath) {
  let metadata
  try {
    metadata = lstatSync(filePath)
  } catch {
    throw new Error(`[codex-cli-package] package metadata is unavailable: ${filePath}`)
  }
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink > 1) {
    throw new Error(`[codex-cli-package] package metadata is linked or non-regular: ${filePath}`)
  }
}

function readJson(filePath, label) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"))
  } catch {
    throw new Error(`[codex-cli-package] ${label}: ${filePath}`)
  }
}

function normalizeInventory(files) {
  return files.map((entry) => ({
    file: String(entry.file).replaceAll("\\", "/"),
    sizeBytes: Number(entry.sizeBytes),
    sha256: String(entry.sha256).toLowerCase(),
  })).sort((left, right) => left.file.localeCompare(right.file))
}

function isPathWithin(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

function normalizePath(value) {
  const resolved = path.resolve(value)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

const isMain = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const staged = prepareCodevalancheCodexCliPackage({ nodeModulesRoot: realpathSync.native(path.join(repoRoot, "node_modules")) })
  console.log(
    `[codex-cli-package] staged Codex ${staged.version} `
    + `(${staged.fileCount} files, ${(staged.totalBytes / 1024 / 1024).toFixed(1)} MiB) `
    + `-> ${staged.outputRoot} entrypointSha256=${staged.entrypointSha256}`,
  )
}
