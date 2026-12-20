import { createHash } from "node:crypto"
import { lstatSync, readFileSync, readdirSync } from "node:fs"
import path from "node:path"

import type { CodevalancheLlamaServerDistributionDescriptor } from "./codevalancheDesktopLlamaServerDistribution.ts"
import { isRecord } from "../isRecord.ts"

const SHA256 = /^[0-9a-f]{64}$/u
const GIT_SHA = /^[0-9a-f]{40}$/u
const MANIFEST_KEYS = [
  "accelerators", "arch", "builtAt", "exeFile", "exeSha256", "files", "gitSha",
  "licence", "platform", "schema", "source", "target",
]
const SOURCE_KEYS = [
  "archiveFile", "archiveSha256", "archiveSizeBytes", "commit", "origin", "repository", "tag", "url",
]
const FILE_KEYS = ["sha256", "sizeBytes"]
const LICENCE_KEYS = ["file", "name", "sha256", "sizeBytes"]

type VerifiedCodevalancheLlamaServerPackage = {
  readonly schema: string
  readonly gitSha: string
  readonly target: string
  readonly platform: string
  readonly arch: string
  readonly exeFile: string
  readonly exeSha256: string
  readonly fileCount: number
  readonly files: Readonly<Record<string, { readonly sizeBytes: number; readonly sha256: string }>>
  readonly manifestSha256: string
}

export type CodevalancheLlamaServerPackageVerdict =
  | { readonly ok: true; readonly verified: VerifiedCodevalancheLlamaServerPackage }
  | { readonly ok: false; readonly reason: string }

export class CodevalancheLlamaServerPackageVerificationError extends Error {
  readonly code = "codevalanche_llama_server_package_invalid"
  readonly reason: string

  constructor(reason: string) {
    super(`codevalanche-llama-server-package: ${reason}`)
    this.reason = reason
  }
}

function refuse(reason: string): never {
  throw new CodevalancheLlamaServerPackageVerificationError(reason)
}

function hasExactKeys(value: unknown, expected: readonly string[]): value is Record<string, unknown> {
  return isRecord(value)
    && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expected].sort())
}

function canonicalBytes(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value)}\n`, "utf8")
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function regularFile(filePath: string, name: string): string {
  let info
  try {
    info = lstatSync(filePath)
  } catch {
    refuse(`file_missing:${name}`)
  }
  if (!info.isFile() || info.isSymbolicLink()) refuse(`file_not_regular:${name}`)
  return filePath
}

function expectedFiles(distribution: CodevalancheLlamaServerDistributionDescriptor) {
  const files: Record<string, { sizeBytes: number; sha256: string }> = {}
  for (const file of distribution.files) {
    files[file.runtimeName] = { sizeBytes: file.sizeBytes, sha256: file.sha256 }
  }
  files[distribution.package.licenceFile] = {
    sizeBytes: distribution.licence.sizeBytes,
    sha256: distribution.licence.sha256,
  }
  return files
}

export function assertCodevalancheLlamaServerPackage(input: {
  readonly packageRoot: string
  readonly distribution: CodevalancheLlamaServerDistributionDescriptor
}): VerifiedCodevalancheLlamaServerPackage {
  const { distribution } = input
  const packageRoot = path.resolve(input.packageRoot)
  let rootInfo
  try {
    rootInfo = lstatSync(packageRoot)
  } catch {
    refuse("package_missing")
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) refuse("package_not_regular_directory")
  const manifestPath = regularFile(
    path.join(packageRoot, distribution.package.manifestFile),
    distribution.package.manifestFile,
  )
  const bytes = readFileSync(manifestPath)
  if (bytes.byteLength === 0 || bytes.byteLength > 64 * 1024) refuse("manifest_size_invalid")
  let manifest: unknown
  try {
    manifest = JSON.parse(bytes.toString("utf8"))
  } catch {
    refuse("manifest_json_invalid")
  }
  if (!bytes.equals(canonicalBytes(manifest))) refuse("manifest_not_canonical")
  if (!hasExactKeys(manifest, MANIFEST_KEYS)) refuse("manifest_keys_invalid")
  if (manifest.schema !== distribution.package.schema) refuse("manifest_schema_mismatch")
  if (typeof manifest.gitSha !== "string" || !GIT_SHA.test(manifest.gitSha)) refuse("manifest_git_sha_invalid")
  if (typeof manifest.builtAt !== "string" || Number.isNaN(Date.parse(manifest.builtAt))) {
    refuse("manifest_built_at_invalid")
  }
  if (manifest.target !== distribution.target) refuse("manifest_target_mismatch")
  if (manifest.platform !== distribution.platform) refuse("manifest_platform_mismatch")
  if (manifest.arch !== distribution.arch) refuse("manifest_arch_mismatch")
  if (JSON.stringify(manifest.accelerators) !== JSON.stringify(distribution.accelerators)) {
    refuse("manifest_accelerators_mismatch")
  }
  if (manifest.exeFile !== distribution.package.entrypoint) refuse("manifest_exe_file_mismatch")
  if (!hasExactKeys(manifest.source, SOURCE_KEYS)) refuse("manifest_source_invalid")
  const expectedSource: Record<string, unknown> = {
    repository: distribution.upstream.repository,
    tag: distribution.upstream.tag,
    commit: distribution.upstream.commit,
    url: distribution.archive.url,
    archiveFile: distribution.archive.file,
    archiveSizeBytes: distribution.archive.sizeBytes,
    archiveSha256: distribution.archive.sha256,
  }
  for (const [key, expected] of Object.entries(expectedSource)) {
    if (manifest.source[key] !== expected) refuse("manifest_source_mismatch")
  }
  if (typeof manifest.source.origin !== "string" || manifest.source.origin.length === 0) {
    refuse("manifest_source_invalid")
  }
  const expectedLicence = {
    name: distribution.licence.name,
    file: distribution.package.licenceFile,
    sizeBytes: distribution.licence.sizeBytes,
    sha256: distribution.licence.sha256,
  }
  if (!hasExactKeys(manifest.licence, LICENCE_KEYS)
    || JSON.stringify(manifest.licence) !== JSON.stringify(expectedLicence)) {
    refuse("manifest_licence_mismatch")
  }
  if (!isRecord(manifest.files)) refuse("manifest_files_invalid")
  const expected = expectedFiles(distribution)
  if (JSON.stringify(Object.keys(manifest.files).sort()) !== JSON.stringify(Object.keys(expected).sort())) {
    refuse("manifest_files_mismatch")
  }
  for (const [name, pinned] of Object.entries(expected)) {
    const recorded = manifest.files[name]
    if (!hasExactKeys(recorded, FILE_KEYS)
      || recorded.sizeBytes !== pinned.sizeBytes
      || recorded.sha256 !== pinned.sha256
      || typeof recorded.sha256 !== "string"
      || !SHA256.test(recorded.sha256)) refuse(`manifest_file_mismatch:${name}`)
  }
  const entrypoint = expected[distribution.package.entrypoint]
  if (!entrypoint || manifest.exeSha256 !== entrypoint.sha256) refuse("manifest_exe_entry_mismatch")
  const expectedEntries = [...Object.keys(expected), distribution.package.manifestFile].sort()
  if (JSON.stringify(readdirSync(packageRoot).sort()) !== JSON.stringify(expectedEntries)) {
    refuse("package_contents_unexpected")
  }
  for (const [name, pinned] of Object.entries(expected)) {
    const filePath = regularFile(path.join(packageRoot, name), name)
    const info = lstatSync(filePath)
    if (info.size !== pinned.sizeBytes) refuse(`file_size_mismatch:${name}`)
    if (sha256(readFileSync(filePath)) !== pinned.sha256) refuse(`file_hash_mismatch:${name}`)
  }
  return Object.freeze({
    schema: manifest.schema as string,
    gitSha: manifest.gitSha,
    target: manifest.target as string,
    platform: manifest.platform as string,
    arch: manifest.arch as string,
    exeFile: manifest.exeFile as string,
    exeSha256: manifest.exeSha256 as string,
    fileCount: Object.keys(expected).length,
    files: Object.freeze({ ...manifest.files }) as VerifiedCodevalancheLlamaServerPackage["files"],
    manifestSha256: sha256(bytes),
  })
}

export function verifyCodevalancheLlamaServerPackage(input: {
  readonly packageRoot: string
  readonly distribution: CodevalancheLlamaServerDistributionDescriptor
}): CodevalancheLlamaServerPackageVerdict {
  try {
    return { ok: true, verified: assertCodevalancheLlamaServerPackage(input) }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof CodevalancheLlamaServerPackageVerificationError
        ? error.reason
        : `package_verification_failed:${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
