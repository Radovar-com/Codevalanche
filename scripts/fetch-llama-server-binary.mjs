#!/usr/bin/env node
// Pinned-provenance acquisition of the vendored llama-server distributions —
// llama.cpp b12977 Windows x64/Vulkan and b10453 macOS arm64/Metal.
//
// DESIGN DECISION (recorded in docs/decisions/2026-08-07-llama-server-vendoring.md):
// acquisition lives HERE, separate from scripts/prepare-codevalanche-engine-host-package.mjs,
// which owns the generic staging/verification machinery. Prepare composes the two:
// it calls `acquireCodevalancheLlamaServerVendorSource` for a hash-verified source
// directory and then stages it with its own atomic multi-file stager.
//
// The authority is the pinned hash set below, not any location:
//   - an existing local source directory is PREFERRED when every pinned file
//     re-hashes to its pin;
//   - an explicit local archive seam is preferred when supplied and verifies
//     exact size/hash before selective extraction;
//   - the pinned GitHub release URL is downloaded only when neither exists;
//   - ANY hash mismatch on an existing candidate REFUSES — a corrupted or
//     substituted local source is an error to surface, never a reason to
//     silently download something else.
//
// The Windows closure (23 files; 24 with b10660's LLVM OpenMP licence) was determined empirically
// on 2026-08-07 by running `llama-server.exe --version` and `--list-devices`
// from an isolated directory, and re-checked the same way for b12977 on
// 2026-12-06 (the same 24 names; no new import): removing mtmd.dll, llama-common.dll, or
// llama-server-impl.dll fails the Windows loader (STATUS_DLL_NOT_FOUND), so
// they are static imports; ggml-vulkan.dll, the ggml-cpu-* family, and
// libomp.dll (libomp140.x86_64.dll before b10660, whose LLVM OpenMP licence
// ships beside it) are dynamically probed backends (the whole point of the
// build); ggml-rpc.dll was proven optional and is deliberately NOT shipped —
// it is a remote-procedure backend Codevalanche never uses, and an unused network
// surface has no business in the packaged app. The licence text ships with the
// package because the release zip does not carry one.

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import process from "node:process"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  CODEVALANCHE_LLAMA_SERVER_DISTRIBUTIONS,
  codevalancheLlamaServerDistributionDescriptor,
} from "../tools/runtime-packs/codevalancheDesktopLlamaServerDistribution.ts"

/** Operator overrides. Explicitly pointed-at sources MUST verify or the run refuses. */
export const CODEVALANCHE_LLAMA_SERVER_VENDOR_DIR_ENV = "CODEVALANCHE_LLAMA_SERVER_VENDOR_DIR"
export const CODEVALANCHE_LLAMA_SERVER_VENDOR_ZIP_ENV = "CODEVALANCHE_LLAMA_SERVER_VENDOR_ZIP"
export const CODEVALANCHE_LLAMA_SERVER_VENDOR_ARCHIVE_ENV = "CODEVALANCHE_LLAMA_SERVER_VENDOR_ARCHIVE"

/**
 * The provenance pin. Zip identity from the measured record in
 * docs/LLAMA-SERVER-FIRST-REAL-RUN-20260807.md; per-file hashes computed from
 * the verified extraction of that zip on 2026-08-16. b10453 is the build that
 * passed the admitted qwen3.8 agentic drill. Windows moved to b10660 on
 * 2026-12-05 (bug 11: the first release with the qwen4exp architecture)
 * and to b12977 on 2026-12-06 (b10660 refuses the Qwen4 GGUFs with
 * `unknown pre-tokenizer type: 'qwen4'`; the qwen4 pre-tokenizer landed in
 * ggml-org/llama.cpp#33626, first released in b12969). Each time the zip and
 * per-file hashes were measured from the official release asset that day. Vulkan (not CUDA) remains the validated portable baseline.
 */
const WINDOWS_DISTRIBUTION = CODEVALANCHE_LLAMA_SERVER_DISTRIBUTIONS["win32-x64"]

/** Compatibility projection for callers that still name the historical zip fields. */
export const CODEVALANCHE_LLAMA_SERVER_VENDOR = Object.freeze({
  release: WINDOWS_DISTRIBUTION.upstream.tag,
  zipFile: WINDOWS_DISTRIBUTION.archive.file,
  zipSha256: WINDOWS_DISTRIBUTION.archive.sha256,
  url: WINDOWS_DISTRIBUTION.archive.url,
  exeFile: WINDOWS_DISTRIBUTION.package.entrypoint,
  sourceDirectoryName: "llama-b12977-vulkan",
  licenceSha256: WINDOWS_DISTRIBUTION.licence.sha256,
  files: Object.freeze(Object.fromEntries(
    WINDOWS_DISTRIBUTION.files.map((file) => [file.runtimeName, file.sha256]),
  )),
})

/**
 * llama.cpp's MIT licence, verbatim (github.com/ggml-org/llama.cpp LICENSE).
 * The release zip ships no licence file, so the text is captured here and
 * written into the staged package; `licenceSha256` above pins these exact
 * bytes so an accidental edit of this constant refuses instead of shipping.
 */
export const CODEVALANCHE_LLAMA_SERVER_LICENCE_TEXT = [
  "MIT License",
  "",
  "Copyright (c) 2023-2026 The ggml authors",
  "",
  "Permission is hereby granted, free of charge, to any person obtaining a copy",
  'of this software and associated documentation files (the "Software"), to deal',
  "in the Software without restriction, including without limitation the rights",
  "to use, copy, modify, merge, publish, distribute, sublicense, and/or sell",
  "copies of the Software, and to permit persons to whom the Software is",
  "furnished to do so, subject to the following conditions:",
  "",
  "The above copyright notice and this permission notice shall be included in all",
  "copies or substantial portions of the Software.",
  "",
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
  "IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,",
  "FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE",
  "AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER",
  "LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,",
  "OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE",
  "SOFTWARE.",
  "",
].join("\n")

function fail(code, detail) {
  throw new Error(`codevalanche-llama-server-vendor: ${code}${detail ? ` (${detail})` : ""}`)
}

/**
 * The archive tool to spawn. On Windows this is always the system bsdtar
 * (`%SystemRoot%\System32\tar.exe`), never whatever `tar` resolves to on PATH:
 * under Git Bash (or any PATH with Git's `usr\bin` ahead of System32) `tar` is GNU
 * tar, which reads an absolute `C:\...` archive path as a remote host ("Cannot
 * connect to C: resolve failed") and every archive acquisition fails closed with
 * `archive_list_failed`. Elsewhere `tar` from PATH is the platform archiver.
 */
export function resolveCodevalancheLlamaServerVendorArchiveTool(env = process.env, platform = process.platform) {
  if (platform !== "win32") return "tar"
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || env.systemroot || "C:\\Windows"
  return path.win32.join(systemRoot, "System32", "tar.exe")
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

/** Refuses when the embedded licence constant no longer hashes to its pin. */
export function assertCodevalancheLlamaServerLicenceTextIntact(descriptor = WINDOWS_DISTRIBUTION) {
  const actual = sha256(Buffer.from(CODEVALANCHE_LLAMA_SERVER_LICENCE_TEXT, "utf8"))
  if (actual !== descriptor.licence.sha256) fail("licence_text_hash_mismatch")
}

function safeBasename(value) {
  return typeof value === "string"
    && value.length > 0
    && value === path.posix.basename(value)
    && !value.includes("\\")
    && !value.includes(":")
    && value !== "."
    && value !== ".."
}

function validateDistributionDescriptor(descriptor) {
  if (!descriptor || typeof descriptor !== "object") fail("distribution_descriptor_invalid")
  if (descriptor.target !== `${descriptor.platform}-${descriptor.arch}`) fail("distribution_target_invalid")
  if (!safeBasename(descriptor.archive.file)) fail("archive_file_invalid")
  if (typeof descriptor.archive.url !== "string"
    || !descriptor.archive.url.includes(`/releases/download/${descriptor.upstream.tag}/`)
    || !descriptor.archive.url.endsWith(`/${descriptor.archive.file}`)) fail("archive_url_invalid")
  if (descriptor.archive.sizeBytes !== null
    && (!Number.isSafeInteger(descriptor.archive.sizeBytes) || descriptor.archive.sizeBytes <= 0)) {
    fail("archive_size_invalid")
  }
  if (!/^[0-9a-f]{64}$/u.test(descriptor.archive.sha256)) fail("archive_hash_invalid")
  if (descriptor.archive.root !== "" && !safeBasename(descriptor.archive.root)) fail("archive_root_invalid")
  if (!Array.isArray(descriptor.files) || descriptor.files.length === 0) fail("distribution_files_invalid")
  const names = new Set()
  for (const file of descriptor.files) {
    if (!safeBasename(file.runtimeName) || names.has(file.runtimeName)) fail("distribution_files_invalid")
    names.add(file.runtimeName)
    if (file.archiveMember !== undefined && !safeBasename(file.archiveMember)) fail("archive_member_invalid")
    if (file.archiveSymlinkTarget !== undefined && !safeBasename(file.archiveSymlinkTarget)) {
      fail("archive_symlink_target_invalid")
    }
    if (!Number.isSafeInteger(file.sizeBytes) || file.sizeBytes <= 0 || !/^[0-9a-f]{64}$/u.test(file.sha256)) {
      fail("distribution_files_invalid")
    }
  }
  if (!names.has(descriptor.package.entrypoint)) fail("distribution_entrypoint_invalid")
  if (!safeBasename(descriptor.package.licenceFile)) fail("distribution_licence_invalid")
  if (descriptor.licence.archiveMember !== null && !safeBasename(descriptor.licence.archiveMember)) {
    fail("distribution_licence_invalid")
  }
  return descriptor
}

function confinedRegularFile(sourceRoot, file) {
  const member = file.archiveMember ?? file.runtimeName
  const sourcePath = path.join(sourceRoot, member)
  if (!existsSync(sourcePath)) fail("source_file_missing", sourcePath)
  const sourceStat = lstatSync(sourcePath)
  let bytePath = sourcePath
  if (sourceStat.isSymbolicLink()) {
    if (!file.archiveSymlinkTarget) fail("source_symlink_unexpected", sourcePath)
    const target = readlinkSync(sourcePath)
    if (target !== file.archiveSymlinkTarget || !safeBasename(target)) {
      fail("archive_symlink_target_invalid", sourcePath)
    }
    bytePath = path.join(sourceRoot, target)
  } else if (!sourceStat.isFile()) {
    fail("source_file_not_regular", sourcePath)
  }
  const resolvedRoot = realpathSync(sourceRoot)
  const resolvedFile = realpathSync(bytePath)
  if (resolvedFile !== resolvedRoot && !resolvedFile.startsWith(`${resolvedRoot}${path.sep}`)) {
    fail("source_file_escape", sourcePath)
  }
  const resolvedStat = lstatSync(resolvedFile)
  if (!resolvedStat.isFile() || resolvedStat.isSymbolicLink()) fail("source_file_not_regular", sourcePath)
  if (resolvedStat.size !== file.sizeBytes) fail("source_file_size_mismatch", sourcePath)
  if (sha256(readFileSync(resolvedFile)) !== file.sha256) fail("source_file_hash_mismatch", sourcePath)
  return resolvedFile
}

/** Every descriptor-selected source file must re-hash to its literal pin. */
export function verifyCodevalancheLlamaServerVendorSourceDirectory(
  directory,
  descriptor = WINDOWS_DISTRIBUTION,
) {
  validateDistributionDescriptor(descriptor)
  const resolved = path.resolve(String(directory ?? ""))
  if (!existsSync(resolved) || !lstatSync(resolved).isDirectory()) {
    fail("source_directory_missing", resolved)
  }
  for (const file of descriptor.files) confinedRegularFile(resolved, file)
  return resolved
}

function vendorCacheRoot(repositoryRoot) {
  return path.join(repositoryRoot, ".creator", "vendor")
}

function materializedDirectory(repositoryRoot, descriptor) {
  return path.join(vendorCacheRoot(repositoryRoot), `${descriptor.target}-${descriptor.upstream.tag}-closure`)
}

function candidateSourceDirectories(repositoryRoot, descriptor) {
  const sourceDirectoryName = descriptor.target === "win32-x64"
    ? CODEVALANCHE_LLAMA_SERVER_VENDOR.sourceDirectoryName
    : descriptor.archive.root
  return [
    materializedDirectory(repositoryRoot, descriptor),
    // Workspace-sibling tools tree, worktree layout (<root>/Codevalanche/.worktrees/<name>).
    path.join(repositoryRoot, "..", "..", "..", "tools", sourceDirectoryName),
    // Workspace-sibling tools tree, main-checkout layout (<root>/Codevalanche).
    path.join(repositoryRoot, "..", "tools", sourceDirectoryName),
  ].map((candidate) => path.resolve(candidate))
}

function candidateArchivePaths(repositoryRoot, descriptor) {
  return [
    path.join(vendorCacheRoot(repositoryRoot), descriptor.archive.file),
    path.join(repositoryRoot, "..", "..", "..", "tools", descriptor.archive.file),
    path.join(repositoryRoot, "..", "tools", descriptor.archive.file),
  ].map((candidate) => path.resolve(candidate))
}

function verifyArchiveBytes(archivePath, descriptor) {
  if (!existsSync(archivePath)) fail("archive_missing", archivePath)
  const archiveStat = lstatSync(archivePath)
  if (!archiveStat.isFile() || archiveStat.isSymbolicLink()) fail("archive_not_regular", archivePath)
  if (descriptor.archive.sizeBytes !== null && archiveStat.size !== descriptor.archive.sizeBytes) {
    fail("archive_size_mismatch", archivePath)
  }
  const actual = sha256(readFileSync(archivePath))
  if (actual !== descriptor.archive.sha256) fail("archive_hash_mismatch", archivePath)
}

function archivePathFor(descriptor, member) {
  return descriptor.archive.root ? `${descriptor.archive.root}/${member}` : member
}

function listArchiveMembers(archivePath) {
  const listed = spawnSync(resolveCodevalancheLlamaServerVendorArchiveTool(), ["-tf", archivePath], { encoding: "utf8", windowsHide: true })
  if (listed.status !== 0) fail("archive_list_failed", archivePath)
  const members = String(listed.stdout ?? "").split(/\r?\n/u).filter(Boolean)
  const unique = new Set()
  for (const member of members) {
    const withoutSlash = member.endsWith("/") ? member.slice(0, -1) : member
    const segments = withoutSlash.split("/")
    if (member.startsWith("/") || member.includes("\\") || segments.some((part) => part === ".." || part === "")) {
      fail("archive_traversal", member)
    }
    if (unique.has(withoutSlash)) fail("archive_member_duplicate", withoutSlash)
    unique.add(withoutSlash)
  }
  return unique
}

function materializeVerifiedClosure(sourceRoot, repositoryRoot, descriptor) {
  const outputRoot = materializedDirectory(repositoryRoot, descriptor)
  if (path.resolve(sourceRoot) === path.resolve(outputRoot)) return verifyMaterializedClosure(outputRoot, descriptor)
  mkdirSync(path.dirname(outputRoot), { recursive: true })
  const temporaryRoot = `${outputRoot}.tmp-${process.pid}-${Date.now()}`
  rmSync(temporaryRoot, { recursive: true, force: true })
  mkdirSync(temporaryRoot)
  try {
    for (const file of descriptor.files) {
      copyFileSync(confinedRegularFile(sourceRoot, file), path.join(temporaryRoot, file.runtimeName))
    }
    if (descriptor.licence.archiveMember === null) {
      assertCodevalancheLlamaServerLicenceTextIntact(descriptor)
      writeFileSync(path.join(temporaryRoot, descriptor.package.licenceFile), CODEVALANCHE_LLAMA_SERVER_LICENCE_TEXT)
    } else {
      const licence = {
        runtimeName: descriptor.package.licenceFile,
        archiveMember: descriptor.licence.archiveMember,
        sizeBytes: descriptor.licence.sizeBytes,
        sha256: descriptor.licence.sha256,
      }
      copyFileSync(confinedRegularFile(sourceRoot, licence), path.join(temporaryRoot, descriptor.package.licenceFile))
    }
    verifyMaterializedClosure(temporaryRoot, descriptor)
    rmSync(outputRoot, { recursive: true, force: true })
    renameSync(temporaryRoot, outputRoot)
    return verifyMaterializedClosure(outputRoot, descriptor)
  } catch (error) {
    rmSync(temporaryRoot, { recursive: true, force: true })
    throw error
  }
}

function verifyMaterializedClosure(directory, descriptor) {
  const expected = [...descriptor.files.map((file) => file.runtimeName), descriptor.package.licenceFile].sort()
  if (JSON.stringify(readdirSync(directory).sort()) !== JSON.stringify(expected)) fail("source_contents_unexpected")
  for (const file of descriptor.files) {
    confinedRegularFile(directory, { ...file, archiveMember: file.runtimeName, archiveSymlinkTarget: undefined })
  }
  confinedRegularFile(directory, {
    runtimeName: descriptor.package.licenceFile,
    sizeBytes: descriptor.licence.sizeBytes,
    sha256: descriptor.licence.sha256,
  })
  return realpathSync(directory)
}

/** Extracts only the declared closure and dereferences only declared in-root symlinks. */
function extractVerifiedArchive(archivePath, repositoryRoot, descriptor) {
  const cacheRoot = vendorCacheRoot(repositoryRoot)
  mkdirSync(cacheRoot, { recursive: true })
  const extractRoot = mkdtempSync(path.join(cacheRoot, "llama-extract-"))
  try {
    const archiveMembers = listArchiveMembers(archivePath)
    const selected = new Set()
    for (const file of descriptor.files) {
      selected.add(archivePathFor(descriptor, file.archiveMember ?? file.runtimeName))
      if (file.archiveSymlinkTarget) selected.add(archivePathFor(descriptor, file.archiveSymlinkTarget))
    }
    if (descriptor.licence.archiveMember !== null) {
      selected.add(archivePathFor(descriptor, descriptor.licence.archiveMember))
    }
    for (const member of selected) {
      if (!archiveMembers.has(member)) fail("archive_member_missing", member)
    }
    const extracted = spawnSync(resolveCodevalancheLlamaServerVendorArchiveTool(), ["-xf", archivePath, "-C", extractRoot, ...selected], {
      encoding: "utf8",
      windowsHide: true,
    })
    if (extracted.status !== 0) fail("archive_extract_failed", archivePath)
    const payloadRoot = descriptor.archive.root ? path.join(extractRoot, descriptor.archive.root) : extractRoot
    verifyCodevalancheLlamaServerVendorSourceDirectory(payloadRoot, descriptor)
    return materializeVerifiedClosure(payloadRoot, repositoryRoot, descriptor)
  } finally {
    rmSync(extractRoot, { recursive: true, force: true })
  }
}

function downloadPinnedArchive(repositoryRoot, descriptor) {
  const cacheRoot = vendorCacheRoot(repositoryRoot)
  mkdirSync(cacheRoot, { recursive: true })
  const archivePath = path.join(cacheRoot, descriptor.archive.file)
  const temporaryArchivePath = `${archivePath}.download-${process.pid}-${Date.now()}`
  // curl.exe ships with Windows 10+; synchronous on purpose — the packaging
  // chain that calls this is synchronous end to end.
  const downloaded = spawnSync(
    "curl",
    ["-fsSL", "--max-time", "600", "-o", temporaryArchivePath, descriptor.archive.url],
    { encoding: "utf8", windowsHide: true },
  )
  if (downloaded.status !== 0 || !existsSync(temporaryArchivePath)) {
    rmSync(temporaryArchivePath, { force: true })
    fail("download_failed", descriptor.archive.url)
  }
  try {
    verifyArchiveBytes(temporaryArchivePath, descriptor)
  } catch (error) {
    rmSync(temporaryArchivePath, { force: true })
    throw error
  }
  renameSync(temporaryArchivePath, archivePath)
  return archivePath
}

/**
 * The one acquisition door. Returns `{ sourceDir, origin }` where `sourceDir`
 * holds every pinned file, freshly re-hashed against the pins, and `origin`
 * records which ladder rung supplied it (`local-dir` | `local-zip` | `download`).
 */
export function acquireCodevalancheLlamaServerVendorSource(input = {}) {
  const descriptor = validateDistributionDescriptor(
    input.descriptor
      ?? codevalancheLlamaServerDistributionDescriptor(input.platform ?? process.platform, input.arch ?? process.arch),
  )
  if (descriptor.licence.archiveMember === null) assertCodevalancheLlamaServerLicenceTextIntact(descriptor)
  const repositoryRoot = path.resolve(String(input.repositoryRoot ?? ""))
  if (!path.isAbsolute(repositoryRoot) || !existsSync(repositoryRoot)) {
    fail("repository_root_invalid", repositoryRoot)
  }
  const env = input.env ?? process.env

  const explicitDirectory = String(env[CODEVALANCHE_LLAMA_SERVER_VENDOR_DIR_ENV] ?? "").trim()
  if (explicitDirectory.length > 0) {
    return {
      sourceDir: materializeVerifiedClosure(
        verifyCodevalancheLlamaServerVendorSourceDirectory(explicitDirectory, descriptor),
        repositoryRoot,
        descriptor,
      ),
      origin: "local-dir",
      descriptor,
    }
  }
  const explicitArchive = String(
    env[CODEVALANCHE_LLAMA_SERVER_VENDOR_ARCHIVE_ENV]
      ?? env[CODEVALANCHE_LLAMA_SERVER_VENDOR_ZIP_ENV]
      ?? "",
  ).trim()
  if (explicitArchive.length > 0) {
    const archivePath = path.resolve(explicitArchive)
    verifyArchiveBytes(archivePath, descriptor)
    return {
      sourceDir: extractVerifiedArchive(archivePath, repositoryRoot, descriptor),
      origin: "local-archive",
      descriptor,
    }
  }
  for (const candidate of candidateSourceDirectories(repositoryRoot, descriptor)) {
    if (!existsSync(candidate)) continue
    return {
      sourceDir: materializeVerifiedClosure(
        verifyCodevalancheLlamaServerVendorSourceDirectory(candidate, descriptor),
        repositoryRoot,
        descriptor,
      ),
      origin: "local-dir",
      descriptor,
    }
  }
  for (const candidate of candidateArchivePaths(repositoryRoot, descriptor)) {
    if (!existsSync(candidate)) continue
    verifyArchiveBytes(candidate, descriptor)
    return {
      sourceDir: extractVerifiedArchive(candidate, repositoryRoot, descriptor),
      origin: "local-archive",
      descriptor,
    }
  }

  const downloadedArchive = downloadPinnedArchive(repositoryRoot, descriptor)
  return {
    sourceDir: extractVerifiedArchive(downloadedArchive, repositoryRoot, descriptor),
    origin: "download",
    descriptor,
  }
}

function runCli() {
  if (process.argv.slice(2).length > 0) fail("argument_invalid")
  runCodevalancheLlamaServerVendorAcquisitionCli()
}

export function runCodevalancheLlamaServerVendorAcquisitionCli(input = {}) {
  const env = input.env ?? process.env
  if (input.repositoryRoot !== undefined
    && (typeof input.repositoryRoot !== "string" || !path.isAbsolute(input.repositoryRoot))) {
    fail("repository_root_invalid", String(input.repositoryRoot))
  }
  const repositoryRoot = input.repositoryRoot ?? fileURLToPath(new URL("..", import.meta.url))
  const acquired = acquireCodevalancheLlamaServerVendorSource({
    repositoryRoot,
    env,
    ...(input.descriptor ? { descriptor: input.descriptor } : {}),
  })
  const receipt = codevalancheLlamaServerVendorAcquisitionReceipt(acquired)
  const write = input.write ?? ((text) => process.stdout.write(text))
  write(`${JSON.stringify(receipt)}\n`)
  return receipt
}

/**
 * Receipt v2 makes its two counts explicit. `vendorPayloadFileCount` excludes
 * the licence; `packageFileCount` is the eventual exact package closure after
 * the descriptor-selected licence is added.
 */
export function codevalancheLlamaServerVendorAcquisitionReceipt(acquired) {
  if (!acquired || typeof acquired !== "object") fail("acquisition_receipt_input_invalid")
  const descriptor = validateDistributionDescriptor(acquired.descriptor)
  if (typeof acquired.origin !== "string" || acquired.origin.length === 0
    || typeof acquired.sourceDir !== "string" || acquired.sourceDir.length === 0) {
    fail("acquisition_receipt_input_invalid")
  }
  return Object.freeze({
    schema: "codevalanche.llama-server.vendor-acquisition@2",
    status: "ADMIT",
    target: descriptor.target,
    origin: acquired.origin,
    sourceDir: acquired.sourceDir,
    vendorPayloadFileCount: descriptor.files.length,
    packageFileCount: new Set([
      ...descriptor.files.map((file) => file.runtimeName),
      descriptor.package.licenceFile,
    ]).size,
  })
}

const isMain = typeof process.argv[1] === "string"
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  try {
    runCli()
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "codevalanche-llama-server-vendor: failure"}\n`)
    process.exitCode = 1
  }
}
