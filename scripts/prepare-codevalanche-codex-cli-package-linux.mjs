#!/usr/bin/env node
// Stages the Codex CLI for the Linux x86_64 package, the Linux counterpart of
// scripts/prepare-codevalanche-codex-cli-package.mjs.
//
// WHERE THE TRUST COMES FROM. The Windows payload is pinned by a committed
// runtime-pack descriptor that names every file's SHA-256. No Linux descriptor
// exists yet, because the Linux bytes were never on a machine that could
// produce one. The chain here is therefore:
//
//   package-lock.json  ->  sha512 integrity of codex-0.179.0-linux-x64.tgz
//   npm ci             ->  refuses a tarball that does not match it
//   this script        ->  binds the installed package to that exact lock entry
//                          (name, version, os, cpu, resolved, integrity), refuses
//                          links, hashes every staged file and writes them into
//                          the package manifest
//   the Linux build    ->  compiles the staged entrypoint's SHA-256 into the shell
//                          (CODEVALANCHE_LINUX_CODEX_SHA256), the pin
//                          codevalanche-engine-control's windows_packs exposes as
//                          CODEX_SHA256 on Linux
//
// so the shell runs exactly the Codex the lockfile names, and a shell built
// without the pin refuses the bundled Codex (empty pin, nothing matches).
//
// It reuses the Windows preparer's hashing, inventory and snapshot helpers; only
// the platform identity and the required closure differ.

import { readFileSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  CODEVALANCHE_CODEX_CLI_MANIFEST_FILE,
  inventoryCodexPayload,
  snapshotCodevalancheCodexPayloadTree,
} from "./prepare-codevalanche-codex-cli-package.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))

export const CODEVALANCHE_CODEX_CLI_LINUX = Object.freeze({
  packageName: "@openai/codex",
  version: "0.179.0",
  platformAlias: "@openai/codex-linux-x64",
  platformVersion: "0.179.0-linux-x64",
  platformResolved: "https://registry.npmjs.org/@openai/codex/-/codex-0.179.0-linux-x64.tgz",
  os: "linux",
  cpu: "x64",
  // The npm launcher (node_modules/@openai/codex/bin/codex.js) maps linux x64 here.
  targetTriple: "x86_64-unknown-linux-musl",
  entrypoint: "bin/codex",
})

// The real codex-0.179.0-linux-x64.tgz (its file list read on 23 Dec 2026,
// the 0.156.1 one on the Ubuntu 24.04 build host) ships bin/codex, codex-path/rg (ripgrep, which the shell puts on
// Codex's PATH: codevalanche-ai-connections accounts/environment.rs) and
// codex-resources/bwrap (the bubblewrap Codex sandboxes commands with on Linux).
// A payload without any of them stops the build.
export const CODEVALANCHE_CODEX_CLI_LINUX_REQUIRED_FILES = Object.freeze(["bin/codex", "codex-path/rg", "codex-resources/bwrap"])

function fail(message) {
  throw new Error(`[codex-cli-package-linux] ${message}`)
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return fail(`unreadable: ${file}`)
  }
}

/**
 * Binds node_modules/@openai/codex-linux-x64 to the package-lock entry. Pure
 * over its inputs so a test can feed it fixtures.
 */
export function readLinuxCodexContract({ sourceRepoRoot = repoRoot, nodeModulesRoot } = {}) {
  const contract = CODEVALANCHE_CODEX_CLI_LINUX
  const modules = path.resolve(nodeModulesRoot || path.join(sourceRepoRoot, "node_modules"))
  const declared = readJson(path.join(sourceRepoRoot, "package.json"))
  const pinned = declared.dependencies?.[contract.packageName] ?? declared.devDependencies?.[contract.packageName]
  if (pinned !== contract.version) fail(`${contract.packageName} must be pinned exactly to ${contract.version}, found ${JSON.stringify(pinned)}`)
  const lock = readJson(path.join(sourceRepoRoot, "package-lock.json"))
  const entry = lock.packages?.[`node_modules/${contract.platformAlias}`]
  const expectedAlias = `npm:${contract.packageName}@${contract.platformVersion}`
  if (lock.packages?.[`node_modules/${contract.packageName}`]?.optionalDependencies?.[contract.platformAlias] !== expectedAlias) {
    fail("the lockfile does not bind the Linux platform package as the exact optional dependency")
  }
  if (!entry
      || entry.name !== contract.packageName
      || entry.version !== contract.platformVersion
      || entry.resolved !== contract.platformResolved
      || typeof entry.integrity !== "string" || !entry.integrity.startsWith("sha512-")
      || JSON.stringify(entry.os) !== JSON.stringify([contract.os])
      || JSON.stringify(entry.cpu) !== JSON.stringify([contract.cpu])) {
    fail("the lockfile entry for the Linux platform package is not the expected one")
  }
  const platformRoot = path.join(modules, ...contract.platformAlias.split("/"))
  const installed = readJson(path.join(platformRoot, "package.json"))
  if (installed.name !== contract.packageName
      || installed.version !== contract.platformVersion
      || JSON.stringify(installed.os) !== JSON.stringify([contract.os])
      || JSON.stringify(installed.cpu) !== JSON.stringify([contract.cpu])) {
    fail("the installed Linux platform package does not match the lockfile (run npm ci on the Linux build host)")
  }
  if (realpathSync(platformRoot) !== path.resolve(platformRoot)) fail("the Linux platform package path is linked")
  return { ...contract, integrity: entry.integrity, vendorRoot: path.join(platformRoot, "vendor", contract.targetTriple) }
}

export function prepareCodevalancheCodexCliLinuxPackage(input = {}) {
  if (process.platform !== "linux" || process.arch !== "x64") fail("linux_x64_host_required")
  const outputRoot = path.resolve(input.outputRoot || path.join(repoRoot, ".creator", "codex-cli-package"))
  const contract = readLinuxCodexContract(input)
  const sourceFiles = inventoryCodexPayload(contract.vendorRoot)
  assertLinuxCodexClosure(sourceFiles)
  snapshotCodevalancheCodexPayloadTree(contract.vendorRoot, outputRoot)
  const files = inventoryCodexPayload(outputRoot)
  if (JSON.stringify(files) !== JSON.stringify(sourceFiles)) fail("staged inventory differs from the verified package source")
  const entrypointSha256 = files.find((entry) => entry.file === contract.entrypoint).sha256
  const totalBytes = files.reduce((sum, entry) => sum + entry.sizeBytes, 0)
  writeFileSync(path.join(outputRoot, CODEVALANCHE_CODEX_CLI_MANIFEST_FILE), `${JSON.stringify({
    format: "codevalanche-codex-cli-package/v2",
    engine: "OpenAI Codex CLI",
    engineVersion: contract.version,
    packageName: contract.packageName,
    platformPackage: contract.platformAlias,
    platformPackageName: contract.packageName,
    platformPackageVersion: contract.platformVersion,
    platformResolved: contract.platformResolved,
    platformIntegrity: contract.integrity,
    descriptorFile: null,
    descriptorSha256: null,
    targetTriple: contract.targetTriple,
    entrypoint: contract.entrypoint,
    entrypointSha256,
    requiredFiles: [...CODEVALANCHE_CODEX_CLI_LINUX_REQUIRED_FILES],
    fileCount: files.length,
    totalBytes,
    files,
    stagedAt: new Date().toISOString(),
  }, null, 2)}\n`)
  return { outputRoot, entrypointSha256, fileCount: files.length, totalBytes, version: contract.version }
}

/** Re-checks a staged (or installed) Linux Codex tree against its own manifest. */
export function verifyCodevalancheCodexCliLinuxPackage(packageRoot) {
  const manifest = readJson(path.join(packageRoot, CODEVALANCHE_CODEX_CLI_MANIFEST_FILE))
  const files = inventoryCodexPayload(packageRoot)
  if (manifest.platformPackage !== CODEVALANCHE_CODEX_CLI_LINUX.platformAlias) fail("manifest is not the Linux Codex package")
  if (JSON.stringify(files) !== JSON.stringify(manifest.files)) fail(`installed tree differs from its manifest: ${packageRoot}`)
  assertLinuxCodexClosure(files)
  return { entrypointSha256: manifest.entrypointSha256, fileCount: files.length, engineVersion: manifest.engineVersion }
}

export function assertLinuxCodexClosure(files) {
  const present = new Set(files.map((entry) => entry.file))
  const missing = CODEVALANCHE_CODEX_CLI_LINUX_REQUIRED_FILES.filter((file) => !present.has(file))
  if (missing.length > 0) fail(`payload is incomplete; missing: ${missing.join(", ")}`)
  const empty = files.filter((entry) => entry.sizeBytes === 0).map((entry) => entry.file)
  if (empty.length > 0) fail(`payload contains empty files: ${empty.join(", ")}`)
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const staged = prepareCodevalancheCodexCliLinuxPackage()
  console.log(`[codex-cli-package-linux] staged Codex ${staged.version} (${staged.fileCount} files, ${(staged.totalBytes / 1048576).toFixed(1)} MiB) -> ${staged.outputRoot} entrypointSha256=${staged.entrypointSha256}`)
}
