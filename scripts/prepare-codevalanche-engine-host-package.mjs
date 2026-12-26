#!/usr/bin/env node
// Build and stage the Rust engine-host, downloader, and target-selected
// llama.cpp distribution for desktop packaging.
//   - scripts/build-codevalanche-process-supervisor-rust.mjs (cargo build with a
//     receipt whose hashes come from bytes on disk, never self-attested), and
//   - scripts/prepare-codevalanche-process-supervisor-package.mjs (atomic tmp+rename
//     staging with a canonical JSON manifest, re-hashed after every copy).
//
// Shipped payloads are staged one directory per native authority:
//   .creator/engine-host-package/          -> resources/runtime/engine-host/
//   .creator/rust-downloader-package/      -> resources/native/
//   .creator/pty-host-package/             -> resources/native/
//   .creator/updater-verification-package/ -> resources/native/
//   .creator/llama-server-package/         -> resources/runtime/llama-server/
// The downloader and pty-host destinations are NOT new
// conventions: the packaged client resolvers
// (lib/desktop/codevalancheDesktopRustDownloaderClient.ts,
// lib/desktop/codevalancheDesktopRustPtyClient.ts,
// lib/desktop/codevalancheDesktopRustHardwareClient.ts) already search
// <resourcesPath>/native/<exe>; this script finally puts real bytes there. The
// engine-host destination is the runtime/engine-host contract agreed with the
// launcher lane, and runtime/llama-server is the contract
// lib/desktop/codevalancheDesktopLlamaServerBinaryResolution.ts resolves.
//
// The Rust executables are built HERE, in-run, so the staged bytes are
// reproducible from the checked-out sources rather than whatever stale binary
// a developer last left in target/release. llama-server is NOT built here: it
// is vendored with pinned provenance (scripts/fetch-llama-server-binary.mjs)
// and staged as a multi-file package whose manifest hashes every shipped file.

import { windowsTarget } from "./codevalanche-desktop-windows-target.mjs"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import process from "node:process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolveCodevalancheCargoOutputDirectory } from "./codevalanche-desktop-cargo-target.mjs"

import {
  CODEVALANCHE_LLAMA_SERVER_LICENCE_TEXT,
  acquireCodevalancheLlamaServerVendorSource,
} from "./fetch-llama-server-binary.mjs"
import {
  CodevalancheLlamaServerPackageVerificationError,
  assertCodevalancheLlamaServerPackage,
} from "../lib/desktop/codevalancheDesktopLlamaServerPackageVerification.ts"
import { codevalancheLlamaServerDistributionDescriptor } from "../lib/desktop/codevalancheDesktopLlamaServerDistribution.ts"

// Cargo names a binary bare everywhere except Windows. This suffix applies to
// FIRST-PARTY crates only -- the ones this repository compiles. A vendored
// third-party payload keeps the name upstream actually shipped: the llama.cpp
// and whisper.cpp packages below are Windows release binaries literally called
// `*.exe`, and renaming them per host platform would claim a macOS build that
// was never downloaded.
const EXE = process.platform === "win32" ? ".exe" : ""

const SHA256 = /^[0-9a-f]{64}$/u
const GIT_SHA = /^[0-9a-f]{40}$/u
const MANIFEST_KEYS = ["builtAt", "exeFile", "exeSha256", "gitSha", "licence", "schema", "source"]
const SOURCE_KEYS = ["command", "crate", "rustcVersion", "workspace"]
// The multi-file (vendored) family: the same canonical-manifest discipline as
// the single-exe family above, plus a `files` map hashing EVERY shipped file
// and a provenance `source` naming the pinned upstream release instead of a
// cargo invocation.
const FILES_MANIFEST_KEYS = ["builtAt", "exeFile", "exeSha256", "files", "gitSha", "licence", "schema", "source"]
const VENDOR_SOURCE_KEYS = ["origin", "release", "url", "zipFile", "zipSha256"]

export const CODEVALANCHE_ENGINE_HOST_PACKAGE = Object.freeze({
  schema: "codevalanche.engine-host.package@1",
  exeFile: `codevalanche-engine-host${EXE}`,
  manifestFile: "codevalanche-engine-host-package.json",
  outputDirectoryName: "engine-host-package",
  workspace: ["desktop", "native", "rust"],
  crate: "codevalanche-engine-host",
  licence: "First-party Codevalanche Rust source; statically linked third-party crates"
    + " (serde_json, tiny_http, ureq) are MIT OR Apache-2.0.",
})

export const CODEVALANCHE_RUST_DOWNLOADER_PACKAGE = Object.freeze({
  schema: "codevalanche.rust-downloader.package@1",
  exeFile: `codevalanche-downloader${EXE}`,
  manifestFile: "codevalanche-rust-downloader-package.json",
  outputDirectoryName: "rust-downloader-package",
  workspace: ["desktop", "native", "rust"],
  crate: "codevalanche-downloader",
  licence: "First-party Codevalanche Rust source; statically linked third-party crates"
    + " (serde, serde_json) are MIT OR Apache-2.0.",
})

export const CODEVALANCHE_AUTOMATION_DELIVERY_PACKAGE = Object.freeze({
  schema: "codevalanche.automation-delivery.package@1",
  exeFile: `codevalanche-automation-delivery-host${EXE}`,
  manifestFile: "codevalanche-automation-delivery-package.json",
  outputDirectoryName: "automation-delivery-package",
  workspace: ["desktop", "native", "rust"],
  crate: "codevalanche-automation-delivery",
  cargoArguments: Object.freeze(["--offline"]),
  licence: "First-party Codevalanche Rust source; statically linked third-party crates"
    + " (serde, serde_json, chrono, chrono-tz, fs2) are MIT OR Apache-2.0.",
})

// The Rust terminal host (ConPTY; a POSIX pty on Linux). Ships to resources/native/codevalanche-pty-host.exe — the
// packaged path lib/desktop/codevalancheDesktopRustPtyClient.ts already resolves.
export const CODEVALANCHE_PTY_HOST_PACKAGE = Object.freeze({
  schema: "codevalanche.pty-host.package@1",
  exeFile: `codevalanche-pty-host${EXE}`,
  manifestFile: "codevalanche-pty-host-package.json",
  outputDirectoryName: "pty-host-package",
  workspace: ["desktop", "native", "rust"],
  crate: "codevalanche-pty-host",
  licence: "First-party Codevalanche Rust source; statically linked third-party crates"
    + " (serde, serde_json) are MIT OR Apache-2.0.",
})

// The Rust updater-verification host ships to
// resources/native/codevalanche-updater-verification.exe.
export const CODEVALANCHE_UPDATER_VERIFICATION_PACKAGE = Object.freeze({
  schema: "codevalanche.updater-verification.package@1",
  exeFile: `codevalanche-updater-verification${EXE}`,
  manifestFile: "creator-updater-verification-package.json",
  outputDirectoryName: "updater-verification-package",
  workspace: ["desktop", "native", "rust"],
  crate: "codevalanche-updater-verification",
  licence: "First-party Codevalanche Rust source; statically linked third-party crates"
    + " (serde, serde_json, windows-sys) are MIT OR Apache-2.0.",
})

// The Rust terminal launcher (FN-7): the `codevalanche` console command the
// Settings terminal-command switch installs into the profile. It replaces the
// `node codevalanche.mjs` launcher. Ships to resources/native/; the shell
// projects it as CODEVALANCHE_DESKTOP_TERMINAL_LAUNCHER_EXE.
export const CODEVALANCHE_TERMINAL_LAUNCHER_PACKAGE = Object.freeze({
  schema: "codevalanche.terminal-launcher.package@1",
  exeFile: `codevalanche-terminal${EXE}`,
  manifestFile: "codevalanche-terminal-launcher-package.json",
  outputDirectoryName: "terminal-launcher-package",
  workspace: ["desktop", "native", "rust"],
  crate: "codevalanche-desktop-host-domain",
  cargoArguments: Object.freeze(["--locked", "--bin", "codevalanche-terminal"]),
  licence: "First-party Codevalanche Rust source; statically linked third-party crates"
    + " (serde, serde_json, sha2, url, chrono, icu_collator) are MIT OR Apache-2.0 or Unicode-3.0.",
})

// The agent process helper (FN-3/FN-8): every native agent run launches its
// CLI through it, and the shell resolves it BESIDE its own executable
// (desktop/src-tauri/src/native_composition/agents_owners_plans.rs
// `helper_path`). Staged here; the resource map ships the executable to the
// install root (scripts/codevalanche-desktop-agent-process-host.mjs).
export const CODEVALANCHE_AGENT_PROCESS_HOST_PACKAGE = Object.freeze({
  schema: "codevalanche.agent-process-host.package@1",
  exeFile: `codevalanche-agent-process-host${EXE}`,
  manifestFile: "codevalanche-agent-process-host-package.json",
  outputDirectoryName: "agent-process-host-package",
  workspace: ["desktop", "native", "rust"],
  crate: "codevalanche-agent-process",
  cargoArguments: Object.freeze(["--locked", "--bin", "codevalanche-agent-process-host"]),
  licence: "First-party Codevalanche Rust source; statically linked third-party crates"
    + " (serde, serde_json, sha2, rand, regex, fancy-regex, windows-sys) are MIT OR Apache-2.0.",
})

// The Claude permission bridge (FN-3): the MCP server a native Claude run is
// given for the app's browser/preview tools and permission prompts. The shell
// resolves it BESIDE its own executable
// (desktop/src-tauri/src/native_composition/agents_tools.rs `bridge_path`).
// Staged here; the resource map ships the executable to the install root
// (scripts/codevalanche-desktop-claude-permission-bridge.mjs).
export const CODEVALANCHE_CLAUDE_PERMISSION_BRIDGE_PACKAGE = Object.freeze({
  schema: "codevalanche.claude-permission-bridge.package@1",
  exeFile: `codevalanche-claude-permission-bridge${EXE}`,
  manifestFile: "codevalanche-claude-permission-bridge-package.json",
  outputDirectoryName: "claude-permission-bridge-package",
  workspace: ["desktop", "native", "rust"],
  crate: "codevalanche-claude-permission-bridge",
  cargoArguments: Object.freeze(["--locked", "--bin", "codevalanche-claude-permission-bridge"]),
  licence: "First-party Codevalanche Rust source; statically linked third-party crates"
    + " (serde_json, rand, tempfile, windows-sys) are MIT OR Apache-2.0.",
})

// The vendored llama-server (llama.cpp b12977, Windows x64 Vulkan). Not built
// here — acquired with pinned provenance by scripts/fetch-llama-server-binary.mjs
// and staged as a multi-file package (exe + every required DLL + the MIT
// licence text). Ships to resources/runtime/llama-server/, the packaged path
// lib/desktop/codevalancheDesktopLlamaServerBinaryResolution.ts resolves.
export const CODEVALANCHE_LLAMA_SERVER_PACKAGE = Object.freeze({
  schema: "codevalanche.llama-server.package@2",
  exeFile: "llama-server.exe",
  manifestFile: "codevalanche-llama-server-package.json",
  outputDirectoryName: "llama-server-package",
  licenceFile: "LICENSE-llama.cpp.txt",
  licence: "MIT (llama.cpp release b12977, Windows x64 Vulkan release binaries;"
    + " github.com/ggml-org/llama.cpp).",
})

function fail(code) {
  throw new Error(`codevalanche-engine-host-package: ${code}`)
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

function canonicalBytes(value) {
  return Buffer.from(`${JSON.stringify(value)}\n`, "utf8")
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function hasExactKeys(value, expected) {
  return isRecord(value)
    && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expected].sort())
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0
}

function canonicalFile(filePath, code) {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) fail(`${code}_path_invalid`)
  let canonical
  try {
    canonical = realpathSync(filePath)
  } catch {
    fail(`${code}_missing`)
  }
  if (!statSync(canonical).isFile()) fail(`${code}_not_file`)
  return canonical
}

function regularFile(filePath, code) {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) fail(`${code}_path_invalid`)
  let info
  try {
    info = lstatSync(filePath)
  } catch {
    fail(`${code}_missing`)
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    const separator = code.indexOf(":")
    fail(separator < 0 ? `${code}_not_regular` : `${code.slice(0, separator)}_not_regular:${code.slice(separator + 1)}`)
  }
  return filePath
}

function verifyCodevalancheDesktopTargetedNativeFilesPackage(input) {
  if (input.schema !== input.distribution.package.schema) fail("manifest_schema_mismatch")
  try {
    return assertCodevalancheLlamaServerPackage({
      packageRoot: path.resolve(String(input.packageRoot ?? "")),
      distribution: input.distribution,
    })
  } catch (error) {
    if (error instanceof CodevalancheLlamaServerPackageVerificationError) fail(error.reason)
    throw error
  }
}

// Structural + byte-hash verification of a staged (or shipped) package
// directory. The packaged smoke runs this SAME function against the unpacked
// resources tree, so a byte flipped anywhere between staging and packaging is
// refused by the identical code path the staging gate used.
export function verifyCodevalancheDesktopStagedNativeExePackage(input) {
  if (!isRecord(input)) fail("verify_input_invalid")
  const packageRoot = path.resolve(String(input.packageRoot ?? ""))
  if (!isNonEmptyString(input.manifestFile) || !isNonEmptyString(input.schema)) {
    fail("verify_input_invalid")
  }
  const manifestPath = canonicalFile(path.join(packageRoot, input.manifestFile), "manifest")
  const bytes = readFileSync(manifestPath)
  if (bytes.byteLength === 0 || bytes.byteLength > 64 * 1024) fail("manifest_size_invalid")
  let manifest
  try {
    manifest = JSON.parse(bytes.toString("utf8"))
  } catch {
    fail("manifest_json_invalid")
  }
  if (!bytes.equals(canonicalBytes(manifest))) fail("manifest_not_canonical")
  if (!hasExactKeys(manifest, MANIFEST_KEYS)) fail("manifest_keys_invalid")
  if (manifest.schema !== input.schema) fail("manifest_schema_mismatch")
  if (!GIT_SHA.test(manifest.gitSha)) fail("manifest_git_sha_invalid")
  if (
    !isNonEmptyString(manifest.exeFile)
    || manifest.exeFile !== path.basename(manifest.exeFile)
  ) fail("manifest_exe_file_invalid")
  if (!SHA256.test(manifest.exeSha256)) fail("manifest_exe_sha256_invalid")
  if (!isNonEmptyString(manifest.builtAt) || Number.isNaN(Date.parse(manifest.builtAt))) {
    fail("manifest_built_at_invalid")
  }
  if (!hasExactKeys(manifest.source, SOURCE_KEYS)) fail("manifest_source_invalid")
  for (const key of SOURCE_KEYS) {
    if (!isNonEmptyString(manifest.source[key])) fail("manifest_source_invalid")
  }
  if (!isNonEmptyString(manifest.licence)) fail("manifest_licence_invalid")
  const exePath = canonicalFile(path.join(packageRoot, manifest.exeFile), "exe")
  if (sha256(readFileSync(exePath)) !== manifest.exeSha256) fail("exe_hash_mismatch")
  return Object.freeze({
    schema: manifest.schema,
    gitSha: manifest.gitSha,
    exeFile: manifest.exeFile,
    exeSha256: manifest.exeSha256,
    manifestSha256: sha256(bytes),
  })
}

// Stage one executable + canonical manifest into outputRoot, atomically:
// everything is written into a tmp sibling, re-hashed and fully re-verified
// there, and only then renamed into place. Any mismatch refuses and removes
// both the tmp directory and any previous package at outputRoot.
export function stageCodevalancheDesktopNativeExePackage(input) {
  if (!isRecord(input)) fail("stage_input_invalid")
  const outputRoot = path.resolve(String(input.outputRoot ?? ""))
  if (!path.isAbsolute(outputRoot)) fail("output_root_invalid")
  if (
    !isNonEmptyString(input.schema)
    || !isNonEmptyString(input.exeFile)
    || !isNonEmptyString(input.manifestFile)
    || !isNonEmptyString(input.licence)
  ) fail("stage_input_invalid")
  if (!GIT_SHA.test(input.gitSha)) fail("git_sha_invalid")
  if (!hasExactKeys(input.source, SOURCE_KEYS)) fail("stage_source_invalid")
  const exePath = canonicalFile(input.exePath, "exe")
  const exeSha256 = sha256(readFileSync(exePath))
  const manifest = {
    schema: input.schema,
    gitSha: input.gitSha,
    exeFile: input.exeFile,
    exeSha256,
    builtAt: isNonEmptyString(input.builtAt) ? input.builtAt : new Date().toISOString(),
    source: {
      command: input.source.command,
      crate: input.source.crate,
      rustcVersion: input.source.rustcVersion,
      workspace: input.source.workspace,
    },
    licence: input.licence,
  }
  mkdirSync(path.dirname(outputRoot), { recursive: true })
  rmSync(outputRoot, { recursive: true, force: true })
  const temporaryRoot = `${outputRoot}.tmp-${process.pid}-${Date.now()}`
  try {
    mkdirSync(temporaryRoot, { recursive: false })
    const stagedExePath = path.join(temporaryRoot, input.exeFile)
    copyFileSync(exePath, stagedExePath)
    if (sha256(readFileSync(stagedExePath)) !== exeSha256) fail("exe_changed_during_staging")
    writeFileSync(path.join(temporaryRoot, input.manifestFile), canonicalBytes(manifest), { flag: "wx" })
    // Full structural + hash verification BEFORE publication: the rename only
    // happens for a package the shipped-side verifier already accepts.
    verifyCodevalancheDesktopStagedNativeExePackage({
      packageRoot: temporaryRoot,
      manifestFile: input.manifestFile,
      schema: input.schema,
    })
    renameSync(temporaryRoot, outputRoot)
  } catch (error) {
    rmSync(temporaryRoot, { recursive: true, force: true })
    rmSync(outputRoot, { recursive: true, force: true })
    throw error
  }
  try {
    const verified = verifyCodevalancheDesktopStagedNativeExePackage({
      packageRoot: outputRoot,
      manifestFile: input.manifestFile,
      schema: input.schema,
    })
    if (verified.exeSha256 !== exeSha256) fail("staged_exe_hash_mismatch")
    return verified
  } catch (error) {
    rmSync(outputRoot, { recursive: true, force: true })
    throw error
  }
}

// Structural + byte-hash verification of a staged (or shipped) MULTI-FILE
// package directory — the vendored-payload sibling of
// `verifyCodevalancheDesktopStagedNativeExePackage`. Every file named by the
// manifest is re-hashed from disk, and the directory must contain EXACTLY the
// manifest plus its hashed files: a byte flipped in any DLL, a dropped file,
// or a smuggled extra file all refuse. The packaged smoke runs this SAME
// function against the shipped resources tree.
export function verifyCodevalancheDesktopStagedNativeFilesPackage(input) {
  if (!isRecord(input)) fail("verify_input_invalid")
  if (isRecord(input.distribution)) return verifyCodevalancheDesktopTargetedNativeFilesPackage(input)
  const packageRoot = path.resolve(String(input.packageRoot ?? ""))
  if (!isNonEmptyString(input.manifestFile) || !isNonEmptyString(input.schema)) {
    fail("verify_input_invalid")
  }
  const manifestPath = canonicalFile(path.join(packageRoot, input.manifestFile), "manifest")
  const bytes = readFileSync(manifestPath)
  if (bytes.byteLength === 0 || bytes.byteLength > 64 * 1024) fail("manifest_size_invalid")
  let manifest
  try {
    manifest = JSON.parse(bytes.toString("utf8"))
  } catch {
    fail("manifest_json_invalid")
  }
  if (!bytes.equals(canonicalBytes(manifest))) fail("manifest_not_canonical")
  if (!hasExactKeys(manifest, FILES_MANIFEST_KEYS)) fail("manifest_keys_invalid")
  if (manifest.schema !== input.schema) fail("manifest_schema_mismatch")
  if (!GIT_SHA.test(manifest.gitSha)) fail("manifest_git_sha_invalid")
  if (
    !isNonEmptyString(manifest.exeFile)
    || manifest.exeFile !== path.basename(manifest.exeFile)
  ) fail("manifest_exe_file_invalid")
  if (!SHA256.test(manifest.exeSha256)) fail("manifest_exe_sha256_invalid")
  if (!isNonEmptyString(manifest.builtAt) || Number.isNaN(Date.parse(manifest.builtAt))) {
    fail("manifest_built_at_invalid")
  }
  if (!hasExactKeys(manifest.source, VENDOR_SOURCE_KEYS)) fail("manifest_source_invalid")
  for (const key of VENDOR_SOURCE_KEYS) {
    if (!isNonEmptyString(manifest.source[key])) fail("manifest_source_invalid")
  }
  if (!SHA256.test(manifest.source.zipSha256)) fail("manifest_source_invalid")
  if (!isNonEmptyString(manifest.licence)) fail("manifest_licence_invalid")
  if (!isRecord(manifest.files)) fail("manifest_files_invalid")
  const fileNames = Object.keys(manifest.files)
  if (fileNames.length === 0) fail("manifest_files_invalid")
  for (const name of fileNames) {
    if (name !== path.basename(name)) fail("manifest_files_invalid")
    if (!SHA256.test(manifest.files[name])) fail("manifest_files_invalid")
  }
  if (manifest.files[manifest.exeFile] !== manifest.exeSha256) fail("manifest_exe_entry_mismatch")
  const expectedEntries = JSON.stringify([...fileNames, input.manifestFile].sort())
  const actualEntries = JSON.stringify(readdirSync(packageRoot).sort())
  if (expectedEntries !== actualEntries) fail("package_contents_unexpected")
  for (const name of fileNames) {
    const filePath = canonicalFile(path.join(packageRoot, name), "file")
    if (sha256(readFileSync(filePath)) !== manifest.files[name]) fail(`file_hash_mismatch:${name}`)
  }
  return Object.freeze({
    schema: manifest.schema,
    gitSha: manifest.gitSha,
    exeFile: manifest.exeFile,
    exeSha256: manifest.exeSha256,
    fileCount: fileNames.length,
    files: Object.freeze({ ...manifest.files }),
    manifestSha256: sha256(bytes),
  })
}

function stageCodevalancheDesktopTargetedNativeFilesPackage(input) {
  const distribution = input.distribution
  const outputRoot = path.resolve(String(input.outputRoot ?? ""))
  if (!GIT_SHA.test(input.gitSha)) fail("git_sha_invalid")
  if (input.schema !== distribution.package.schema
    || input.manifestFile !== distribution.package.manifestFile
    || input.exeFile !== distribution.package.entrypoint
    || input.licenceFile !== distribution.package.licenceFile) fail("stage_distribution_mismatch")
  if (!isRecord(input.source) || !isNonEmptyString(input.source.origin)) fail("stage_source_invalid")
  const sourceDir = path.resolve(String(input.sourceDir ?? ""))
  if (!existsSync(sourceDir) || !lstatSync(sourceDir).isDirectory()) fail("source_dir_missing")
  for (const file of distribution.files) {
    const sourcePath = regularFile(path.join(sourceDir, file.runtimeName), `source_file:${file.runtimeName}`)
    const info = lstatSync(sourcePath)
    if (info.size !== file.sizeBytes) fail(`source_file_size_mismatch:${file.runtimeName}`)
    if (sha256(readFileSync(sourcePath)) !== file.sha256) fail(`source_file_hash_mismatch:${file.runtimeName}`)
  }
  const licenceSourcePath = regularFile(
    path.join(sourceDir, distribution.package.licenceFile),
    `source_file:${distribution.package.licenceFile}`,
  )
  const licenceInfo = lstatSync(licenceSourcePath)
  if (licenceInfo.size !== distribution.licence.sizeBytes
    || sha256(readFileSync(licenceSourcePath)) !== distribution.licence.sha256) {
    fail("licence_source_hash_mismatch")
  }

  mkdirSync(path.dirname(outputRoot), { recursive: true })
  rmSync(outputRoot, { recursive: true, force: true })
  const temporaryRoot = `${outputRoot}.tmp-${process.pid}-${Date.now()}`
  try {
    mkdirSync(temporaryRoot, { recursive: false })
    const files = {}
    for (const file of distribution.files) {
      const stagedPath = path.join(temporaryRoot, file.runtimeName)
      copyFileSync(path.join(sourceDir, file.runtimeName), stagedPath)
      files[file.runtimeName] = { sizeBytes: file.sizeBytes, sha256: file.sha256 }
    }
    copyFileSync(licenceSourcePath, path.join(temporaryRoot, distribution.package.licenceFile))
    files[distribution.package.licenceFile] = {
      sizeBytes: distribution.licence.sizeBytes,
      sha256: distribution.licence.sha256,
    }
    const sortedFiles = {}
    for (const name of Object.keys(files).sort()) sortedFiles[name] = files[name]
    const manifest = {
      schema: distribution.package.schema,
      gitSha: input.gitSha,
      target: distribution.target,
      platform: distribution.platform,
      arch: distribution.arch,
      accelerators: [...distribution.accelerators],
      exeFile: distribution.package.entrypoint,
      exeSha256: sortedFiles[distribution.package.entrypoint].sha256,
      files: sortedFiles,
      builtAt: isNonEmptyString(input.builtAt) ? input.builtAt : new Date().toISOString(),
      source: {
        origin: input.source.origin,
        repository: distribution.upstream.repository,
        tag: distribution.upstream.tag,
        commit: distribution.upstream.commit,
        url: distribution.archive.url,
        archiveFile: distribution.archive.file,
        archiveSizeBytes: distribution.archive.sizeBytes,
        archiveSha256: distribution.archive.sha256,
      },
      licence: {
        name: distribution.licence.name,
        file: distribution.package.licenceFile,
        sizeBytes: distribution.licence.sizeBytes,
        sha256: distribution.licence.sha256,
      },
    }
    writeFileSync(path.join(temporaryRoot, distribution.package.manifestFile), canonicalBytes(manifest), { flag: "wx" })
    verifyCodevalancheDesktopTargetedNativeFilesPackage({
      packageRoot: temporaryRoot,
      manifestFile: distribution.package.manifestFile,
      schema: distribution.package.schema,
      distribution,
    })
    renameSync(temporaryRoot, outputRoot)
  } catch (error) {
    rmSync(temporaryRoot, { recursive: true, force: true })
    rmSync(outputRoot, { recursive: true, force: true })
    throw error
  }
  try {
    return verifyCodevalancheDesktopTargetedNativeFilesPackage({
      packageRoot: outputRoot,
      manifestFile: distribution.package.manifestFile,
      schema: distribution.package.schema,
      distribution,
    })
  } catch (error) {
    rmSync(outputRoot, { recursive: true, force: true })
    throw error
  }
}

// Stage a multi-file vendored payload (executable + support files + captured
// licence text) with a canonical manifest hashing every shipped file — the
// same atomic tmp+rename discipline as the single-exe stager: everything is
// re-hashed in the tmp sibling and fully re-verified by the shipped-side
// verifier BEFORE the rename publishes it.
export function stageCodevalancheDesktopNativeFilesPackage(input) {
  if (!isRecord(input)) fail("stage_input_invalid")
  if (isRecord(input.distribution)) return stageCodevalancheDesktopTargetedNativeFilesPackage(input)
  const outputRoot = path.resolve(String(input.outputRoot ?? ""))
  if (!path.isAbsolute(outputRoot)) fail("output_root_invalid")
  if (
    !isNonEmptyString(input.schema)
    || !isNonEmptyString(input.exeFile)
    || !isNonEmptyString(input.manifestFile)
    || !isNonEmptyString(input.licence)
    || !isNonEmptyString(input.licenceFile)
    || !isNonEmptyString(input.licenceText)
  ) fail("stage_input_invalid")
  if (!GIT_SHA.test(input.gitSha)) fail("git_sha_invalid")
  if (!hasExactKeys(input.source, VENDOR_SOURCE_KEYS)) fail("stage_source_invalid")
  for (const key of VENDOR_SOURCE_KEYS) {
    if (!isNonEmptyString(input.source[key])) fail("stage_source_invalid")
  }
  if (!Array.isArray(input.files) || input.files.length === 0) fail("stage_files_invalid")
  const names = [...input.files].sort()
  if (new Set(names).size !== names.length) fail("stage_files_invalid")
  for (const name of names) {
    if (!isNonEmptyString(name) || name !== path.basename(name)) fail("stage_files_invalid")
  }
  if (!names.includes(input.exeFile)) fail("stage_files_invalid")
  if (
    names.includes(input.manifestFile)
    || names.includes(input.licenceFile)
    || input.licenceFile === input.manifestFile
  ) fail("stage_files_invalid")
  const sourceDir = path.resolve(String(input.sourceDir ?? ""))
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) fail("source_dir_missing")

  const sourceHashes = {}
  for (const name of names) {
    const sourcePath = canonicalFile(path.join(sourceDir, name), "file")
    sourceHashes[name] = sha256(readFileSync(sourcePath))
  }
  const licenceBytes = Buffer.from(input.licenceText, "utf8")

  mkdirSync(path.dirname(outputRoot), { recursive: true })
  rmSync(outputRoot, { recursive: true, force: true })
  const temporaryRoot = `${outputRoot}.tmp-${process.pid}-${Date.now()}`
  try {
    mkdirSync(temporaryRoot, { recursive: false })
    const filesMap = {}
    for (const name of names) {
      const stagedPath = path.join(temporaryRoot, name)
      copyFileSync(path.join(sourceDir, name), stagedPath)
      const stagedSha256 = sha256(readFileSync(stagedPath))
      if (stagedSha256 !== sourceHashes[name]) fail("file_changed_during_staging")
      filesMap[name] = stagedSha256
    }
    const stagedLicencePath = path.join(temporaryRoot, input.licenceFile)
    writeFileSync(stagedLicencePath, licenceBytes, { flag: "wx" })
    filesMap[input.licenceFile] = sha256(readFileSync(stagedLicencePath))
    const sortedFiles = {}
    for (const name of Object.keys(filesMap).sort()) sortedFiles[name] = filesMap[name]
    const manifest = {
      schema: input.schema,
      gitSha: input.gitSha,
      exeFile: input.exeFile,
      exeSha256: sortedFiles[input.exeFile],
      files: sortedFiles,
      builtAt: isNonEmptyString(input.builtAt) ? input.builtAt : new Date().toISOString(),
      source: {
        origin: input.source.origin,
        release: input.source.release,
        url: input.source.url,
        zipFile: input.source.zipFile,
        zipSha256: input.source.zipSha256,
      },
      licence: input.licence,
    }
    writeFileSync(path.join(temporaryRoot, input.manifestFile), canonicalBytes(manifest), { flag: "wx" })
    verifyCodevalancheDesktopStagedNativeFilesPackage({
      packageRoot: temporaryRoot,
      manifestFile: input.manifestFile,
      schema: input.schema,
    })
    renameSync(temporaryRoot, outputRoot)
  } catch (error) {
    rmSync(temporaryRoot, { recursive: true, force: true })
    rmSync(outputRoot, { recursive: true, force: true })
    throw error
  }
  try {
    return verifyCodevalancheDesktopStagedNativeFilesPackage({
      packageRoot: outputRoot,
      manifestFile: input.manifestFile,
      schema: input.schema,
    })
  } catch (error) {
    rmSync(outputRoot, { recursive: true, force: true })
    throw error
  }
}

/**
 * The cargo this build ran, resolved the same way scripts/rust-fleet-gate.mjs
 * already resolves it -- one order, not two.
 *
 * `%USERPROFILE%\.cargo\bin\cargo.exe` was the only candidate, which is not
 * merely Windows-shaped: it is not even where every Windows install puts it,
 * and on this repository's macOS host rustup lives under Homebrew, so
 * ~/.cargo/bin does not exist at all. Each candidate is PROBED by running
 * `--version` rather than tested with existsSync, because a path that exists
 * and cannot execute is not a toolchain.
 */
function resolveCargo(explicitCargo) {
  const candidates = [
    explicitCargo,
    process.env.CODEVALANCHE_RUST_CARGO,
    path.join(os.homedir(), ".cargo", "bin", `cargo${EXE}`),
    "cargo",
  ].filter(isNonEmptyString)
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8", windowsHide: true })
    if (probe.status === 0) return candidate
  }
  fail("cargo_missing")
}

// rustc identity of record. Resolved through the sysroot, not the `~/.cargo/bin`
// shim: the shim is a rustup hardlink, so its banner would name the multiplexer
// instead of the compiler that ran (same reasoning as the supervisor receipt).
function readRustcVersion(cargo) {
  // When cargo resolved to a bare name off PATH, its dirname is "." and there is
  // no sibling to join to -- ask PATH for the shim too. Either way the banner
  // still comes from the SYSROOT compiler below, never from the shim.
  const cargoDir = path.dirname(cargo)
  const shim = cargoDir === "." ? `rustc${EXE}` : path.join(cargoDir, `rustc${EXE}`)
  const sysroot = spawnSync(shim, ["--print", "sysroot"], { encoding: "utf8", windowsHide: true })
  if (sysroot.error || sysroot.status !== 0) fail("rustc_sysroot_failed")
  const rustc = path.join(String(sysroot.stdout ?? "").trim(), "bin", `rustc${EXE}`)
  if (!existsSync(rustc)) fail("rustc_missing")
  const version = spawnSync(rustc, ["--version"], { encoding: "utf8", windowsHide: true })
  if (version.status !== 0) fail("rustc_version_failed")
  const banner = String(version.stdout ?? "").trim()
  if (banner.length === 0) fail("rustc_version_failed")
  return banner
}

function buildWorkspaceExecutable(input) {
  const workspaceRoot = path.join(input.repositoryRoot, ...input.definition.workspace)
  if (!existsSync(path.join(workspaceRoot, "Cargo.toml"))) fail("workspace_missing")
  // Payload-specific cargo arguments (the contained-fs probe is feature-gated:
  // its Cargo default ships no executable, so the prepare step opts in
  // explicitly). Recorded verbatim in the manifest's source.command.
  const extraCargoArguments = Array.isArray(input.definition.cargoArguments)
    ? [...input.definition.cargoArguments]
    : []
  const cargoArgs = ["build", "--release", ...extraCargoArguments, "-p", input.definition.crate]
  const built = spawnSync(input.cargo, cargoArgs, {
    cwd: workspaceRoot,
    encoding: "utf8",
    windowsHide: true,
  })
  if (built.status !== 0) {
    process.stderr.write(`${built.stdout ?? ""}\n${built.stderr ?? ""}\n`)
    fail("cargo_build_failed")
  }
  return {
    executablePath: canonicalFile(
      path.join(resolveCodevalancheCargoOutputDirectory({ workspaceRoot }), input.definition.exeFile),
      "built_exe",
    ),
    command: `cargo ${cargoArgs.join(" ")}`,
  }
}

function buildAndStagePackage(input) {
  const built = buildWorkspaceExecutable(input)
  return stageCodevalancheDesktopNativeExePackage({
    outputRoot: input.outputRoot,
    exePath: built.executablePath,
    exeFile: input.definition.exeFile,
    manifestFile: input.definition.manifestFile,
    schema: input.definition.schema,
    gitSha: input.gitSha,
    licence: input.definition.licence,
    source: {
      command: built.command,
      crate: input.definition.crate,
      rustcVersion: input.rustcVersion,
      workspace: input.definition.workspace.join("/"),
    },
  })
}

/**
 * Targets this stager can produce a native payload set for.
 *
 * An allow-list, not a relaxed check: an unlisted target still refuses, because
 * staging a payload set for a platform nobody built or ran is how an installer
 * ships bytes that cannot work. Adding a target here means its fleet compiles
 * AND its binaries were run.
 */
export const CODEVALANCHE_NATIVE_PACKAGE_TARGETS = Object.freeze(["win32-x64", "win32-arm64", "darwin-arm64", "linux-x64"])

export function prepareCodevalancheDesktopEngineHostPackage(input = {}) {
  const arch = process.platform === "win32" ? windowsTarget().arch : process.arch
  const target = `${process.platform}-${arch}`
  if (!CODEVALANCHE_NATIVE_PACKAGE_TARGETS.includes(target)) fail("unsupported_platform")
  const includeLlamaServer = input.includeLlamaServer !== false
  const llamaDistribution = includeLlamaServer
    ? codevalancheLlamaServerDistributionDescriptor(process.platform, arch)
    : null
  if (includeLlamaServer && !llamaDistribution) fail("llama_server_distribution_missing")
  // codevalanche-pty-host ships on Windows and Linux. llama-server is selected
  // independently from the immutable win32-x64 or darwin-arm64 descriptor.
  const shipsPtyHost = process.platform === "win32" || process.platform === "linux"
  const repositoryRoot = realpathSync(input.repositoryRoot)
  if (!GIT_SHA.test(input.gitSha)) fail("git_sha_invalid")
  const engineHostOutputRoot = path.resolve(input.engineHostOutputRoot)
  const downloaderOutputRoot = path.resolve(input.downloaderOutputRoot)
  const expectedEngineHostRoot = path.join(
    repositoryRoot, ".creator", CODEVALANCHE_ENGINE_HOST_PACKAGE.outputDirectoryName,
  )
  const expectedDownloaderRoot = path.join(
    repositoryRoot, ".creator", CODEVALANCHE_RUST_DOWNLOADER_PACKAGE.outputDirectoryName,
  )
  const expectedAutomationDeliveryRoot = path.join(
    repositoryRoot, ".creator", CODEVALANCHE_AUTOMATION_DELIVERY_PACKAGE.outputDirectoryName,
  )
  if (engineHostOutputRoot !== expectedEngineHostRoot) fail("engine_host_output_root_invalid")
  if (downloaderOutputRoot !== expectedDownloaderRoot) fail("downloader_output_root_invalid")
  // The two payloads added 2026-08-07 default to their canonical roots so the
  // existing build-script call site keeps working unchanged; an explicit
  // override must still name the canonical root exactly.
  const expectedPtyHostRoot = path.join(
    repositoryRoot, ".creator", CODEVALANCHE_PTY_HOST_PACKAGE.outputDirectoryName,
  )
  const expectedUpdaterVerificationRoot = path.join(
    repositoryRoot, ".creator", CODEVALANCHE_UPDATER_VERIFICATION_PACKAGE.outputDirectoryName,
  )
  const expectedLlamaServerRoot = llamaDistribution
    ? path.join(repositoryRoot, ".creator", llamaDistribution.package.outputDirectoryName)
    : null
  const ptyHostOutputRoot = path.resolve(input.ptyHostOutputRoot ?? expectedPtyHostRoot)
  const automationDeliveryOutputRoot = path.resolve(
    input.automationDeliveryOutputRoot ?? expectedAutomationDeliveryRoot,
  )
  const updaterVerificationOutputRoot = path.resolve(
    input.updaterVerificationOutputRoot ?? expectedUpdaterVerificationRoot,
  )
  const expectedTerminalLauncherRoot = path.join(
    repositoryRoot, ".creator", CODEVALANCHE_TERMINAL_LAUNCHER_PACKAGE.outputDirectoryName,
  )
  const terminalLauncherOutputRoot = path.resolve(
    input.terminalLauncherOutputRoot ?? expectedTerminalLauncherRoot,
  )
  const expectedAgentProcessHostRoot = path.join(
    repositoryRoot, ".creator", CODEVALANCHE_AGENT_PROCESS_HOST_PACKAGE.outputDirectoryName,
  )
  const agentProcessHostOutputRoot = path.resolve(
    input.agentProcessHostOutputRoot ?? expectedAgentProcessHostRoot,
  )
  const expectedClaudePermissionBridgeRoot = path.join(
    repositoryRoot, ".creator", CODEVALANCHE_CLAUDE_PERMISSION_BRIDGE_PACKAGE.outputDirectoryName,
  )
  const claudePermissionBridgeOutputRoot = path.resolve(
    input.claudePermissionBridgeOutputRoot ?? expectedClaudePermissionBridgeRoot,
  )
  const llamaServerOutputRoot = expectedLlamaServerRoot
    ? path.resolve(input.llamaServerOutputRoot ?? expectedLlamaServerRoot)
    : null
  if (ptyHostOutputRoot !== expectedPtyHostRoot) fail("pty_host_output_root_invalid")
  if (automationDeliveryOutputRoot !== expectedAutomationDeliveryRoot) {
    fail("automation_delivery_output_root_invalid")
  }
  if (updaterVerificationOutputRoot !== expectedUpdaterVerificationRoot) {
    fail("updater_verification_output_root_invalid")
  }
  if (terminalLauncherOutputRoot !== expectedTerminalLauncherRoot) {
    fail("terminal_launcher_output_root_invalid")
  }
  if (agentProcessHostOutputRoot !== expectedAgentProcessHostRoot) {
    fail("agent_process_host_output_root_invalid")
  }
  if (claudePermissionBridgeOutputRoot !== expectedClaudePermissionBridgeRoot) {
    fail("claude_permission_bridge_output_root_invalid")
  }
  if (expectedLlamaServerRoot && llamaServerOutputRoot !== expectedLlamaServerRoot) {
    fail("llama_server_output_root_invalid")
  }
  const cargo = resolveCargo(input.cargo ?? null)
  const rustcVersion = readRustcVersion(cargo)
  const engineHost = buildAndStagePackage({
    repositoryRoot,
    cargo,
    rustcVersion,
    gitSha: input.gitSha,
    definition: CODEVALANCHE_ENGINE_HOST_PACKAGE,
    outputRoot: engineHostOutputRoot,
  })
  const rustDownloader = buildAndStagePackage({
    repositoryRoot,
    cargo,
    rustcVersion,
    gitSha: input.gitSha,
    definition: CODEVALANCHE_RUST_DOWNLOADER_PACKAGE,
    outputRoot: downloaderOutputRoot,
  })
  const automationDelivery = buildAndStagePackage({
    repositoryRoot,
    cargo,
    rustcVersion,
    gitSha: input.gitSha,
    definition: CODEVALANCHE_AUTOMATION_DELIVERY_PACKAGE,
    outputRoot: automationDeliveryOutputRoot,
  })
  const ptyHost = shipsPtyHost
    ? buildAndStagePackage({
      repositoryRoot,
      cargo,
      rustcVersion,
      gitSha: input.gitSha,
      definition: CODEVALANCHE_PTY_HOST_PACKAGE,
      outputRoot: ptyHostOutputRoot,
    })
    : null
  const updaterVerification = buildAndStagePackage({
    repositoryRoot,
    cargo,
    rustcVersion,
    gitSha: input.gitSha,
    definition: CODEVALANCHE_UPDATER_VERIFICATION_PACKAGE,
    outputRoot: updaterVerificationOutputRoot,
  })
  const terminalLauncher = buildAndStagePackage({
    repositoryRoot,
    cargo,
    rustcVersion,
    gitSha: input.gitSha,
    definition: CODEVALANCHE_TERMINAL_LAUNCHER_PACKAGE,
    outputRoot: terminalLauncherOutputRoot,
  })
  const agentProcessHost = buildAndStagePackage({
    repositoryRoot,
    cargo,
    rustcVersion,
    gitSha: input.gitSha,
    definition: CODEVALANCHE_AGENT_PROCESS_HOST_PACKAGE,
    outputRoot: agentProcessHostOutputRoot,
  })
  const claudePermissionBridge = buildAndStagePackage({
    repositoryRoot,
    cargo,
    rustcVersion,
    gitSha: input.gitSha,
    definition: CODEVALANCHE_CLAUDE_PERMISSION_BRIDGE_PACKAGE,
    outputRoot: claudePermissionBridgeOutputRoot,
  })
  // llama-server is vendored, not built: acquisition verifies every file
  // against the pinned hash set (refusing on any mismatch), staging re-hashes
  // the copies, and the cross-check below binds the staged manifest back to
  // the pins so a race between acquisition and staging cannot ship drift.
  const llamaServer = llamaDistribution && llamaServerOutputRoot
    ? (() => {
        const llamaSource = acquireCodevalancheLlamaServerVendorSource({
          repositoryRoot,
          descriptor: llamaDistribution,
          env: input.env ?? process.env,
        })
        const staged = stageCodevalancheDesktopNativeFilesPackage({
          outputRoot: llamaServerOutputRoot,
          sourceDir: llamaSource.sourceDir,
          files: llamaDistribution.files.map((file) => file.runtimeName),
          exeFile: llamaDistribution.package.entrypoint,
          manifestFile: llamaDistribution.package.manifestFile,
          schema: llamaDistribution.package.schema,
          gitSha: input.gitSha,
          licence: llamaDistribution.licence.name,
          licenceFile: llamaDistribution.package.licenceFile,
          licenceText: CODEVALANCHE_LLAMA_SERVER_LICENCE_TEXT,
          distribution: llamaDistribution,
          source: {
            origin: llamaSource.origin,
            release: llamaDistribution.upstream.tag,
            url: llamaDistribution.archive.url,
            zipFile: llamaDistribution.archive.file,
            zipSha256: llamaDistribution.archive.sha256,
          },
        })
        for (const file of llamaDistribution.files) {
          if (staged.files[file.runtimeName]?.sha256 !== file.sha256) fail("staged_llama_file_hash_drift")
        }
        return staged
      })()
    : null
  return Object.freeze({
    status: "ADMIT",
    target,
    engineHost,
    rustDownloader,
    automationDelivery,
    ptyHost,
    updaterVerification,
    terminalLauncher,
    agentProcessHost,
    claudePermissionBridge,
    llamaServer,
  })
}

function resolveCliGitSha(repositoryRoot) {
  const fromEnv = String(process.env.CODEVALANCHE_DESKTOP_COMMIT ?? "").trim()
  if (fromEnv.length > 0) return fromEnv
  const head = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repositoryRoot,
    encoding: "utf8",
    windowsHide: true,
  })
  if (head.status !== 0) fail("git_sha_unavailable")
  return String(head.stdout ?? "").trim()
}

function runCli() {
  const allowed = new Set(["--without-llama-server"])
  if (process.argv.slice(2).some((entry) => !allowed.has(entry))) fail("argument_invalid")
  const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
  const result = prepareCodevalancheDesktopEngineHostPackage({
    repositoryRoot,
    engineHostOutputRoot: path.join(
      repositoryRoot, ".creator", CODEVALANCHE_ENGINE_HOST_PACKAGE.outputDirectoryName,
    ),
    downloaderOutputRoot: path.join(
      repositoryRoot, ".creator", CODEVALANCHE_RUST_DOWNLOADER_PACKAGE.outputDirectoryName,
    ),
    gitSha: resolveCliGitSha(repositoryRoot),
    includeLlamaServer: !process.argv.includes("--without-llama-server"),
  })
  process.stdout.write(canonicalBytes({
    schema: "codevalanche.engine-host.package-preparation@1",
    status: result.status,
    target: result.target,
    engineHost: {
      exeSha256: result.engineHost.exeSha256,
      manifestSha256: result.engineHost.manifestSha256,
    },
    rustDownloader: {
      exeSha256: result.rustDownloader.exeSha256,
      manifestSha256: result.rustDownloader.manifestSha256,
    },
    ptyHost: result.ptyHost === null ? null : {
      exeSha256: result.ptyHost.exeSha256,
      manifestSha256: result.ptyHost.manifestSha256,
    },
    updaterVerification: {
      exeSha256: result.updaterVerification.exeSha256,
      manifestSha256: result.updaterVerification.manifestSha256,
    },
    terminalLauncher: {
      exeSha256: result.terminalLauncher.exeSha256,
      manifestSha256: result.terminalLauncher.manifestSha256,
    },
    agentProcessHost: {
      exeSha256: result.agentProcessHost.exeSha256,
      manifestSha256: result.agentProcessHost.manifestSha256,
    },
    claudePermissionBridge: {
      exeSha256: result.claudePermissionBridge.exeSha256,
      manifestSha256: result.claudePermissionBridge.manifestSha256,
    },
    llamaServer: result.llamaServer === null ? null : {
      exeSha256: result.llamaServer.exeSha256,
      fileCount: result.llamaServer.fileCount,
      manifestSha256: result.llamaServer.manifestSha256,
    },
  }))
}

const isMain = typeof process.argv[1] === "string"
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  try {
    runCli()
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "codevalanche-engine-host-package: failure"}\n`)
    process.exitCode = 1
  }
}
