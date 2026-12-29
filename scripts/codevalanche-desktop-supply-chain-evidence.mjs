import { constants as fsConstants } from "node:fs"
import { spawnSync } from "node:child_process"
import { lstat, open, readdir, realpath } from "node:fs/promises"
import { createHash } from "node:crypto"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { fileURLToPath } from "node:url"
import { openCodevalancheDesktopNsisPayloadExtraction } from "./codevalanche-desktop-nsis-payload-extraction.mjs"
import { measureCodevalancheTauriCliIdentity } from "./codevalanche-desktop-build-tool-identity.mjs"
import { assertCodevalancheDesktopSourceIdentity } from "./codevalanche-desktop-source-identity.mjs"
import { rustEnvironment } from "./rust-toolchain.mjs"

const EVIDENCE_FILES = Object.freeze({
  inventory: "codevalanche-desktop-package-inventory.json",
  licenses: "codevalanche-desktop-license-manifest.json",
  sbom: "codevalanche-desktop-sbom.cdx.json",
  provenance: "codevalanche-desktop-provenance.intoto.json",
})

const TAURI_BUILD_RECEIPT = "codevalanche-desktop-tauri-build-receipt.json"
const TAURI_BUILD_RECEIPT_SCHEMA = "codevalanche.desktop.tauri-build-receipt@1"
const NATIVE_MAIN_EXECUTABLE = "Codevalanche.exe"
const PRE_BUNDLE_BYTE_CLASS = "pre_bundle"
const POST_BUNDLE_BYTE_CLASS = "post_bundle"
const TAURI_BUNDLE_TRANSITION_REASON = "tauri_bundle_type_patch"
const TAURI_BUNDLE_TRANSITION_TOOL = "@tauri-apps/cli"
const TAURI_BUNDLE_TRANSITION_OPERATION = "bundle --bundles nsis"

const compareOrdinal = (left, right) => left < right ? -1 : left > right ? 1 : 0
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const fail = (message) => { throw new Error(message) }

function requireRecord(value, label) {
  if (!isRecord(value)) fail(`${label} must be an object`)
  return value
}

function requireArray(value, label) {
  if (!Array.isArray(value)) fail(`${label} must be an array`)
  return value
}

function requireString(value, label, { nullable = false } = {}) {
  if (nullable && value === null) return null
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    fail(`${label} must be a non-empty string`)
  }
  return value
}

function requireBoolean(value, label) {
  if (typeof value !== "boolean") fail(`${label} must be a boolean`)
  return value
}

function requireInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) fail(`${label} must be a non-negative safe integer`)
  return value
}

function requireDigest(value, algorithm, label) {
  const lengths = { sha256: 64, sha512: 128 }
  const length = lengths[algorithm]
  if (typeof value !== "string" || !new RegExp(`^[0-9a-f]{${length}}$`, "u").test(value)) {
    fail(`${label} must be a lowercase ${algorithm} digest`)
  }
  return value
}

function normalizeInputDigest(value, algorithm, label) {
  const lengths = { sha256: 64, sha512: 128 }
  const length = lengths[algorithm]
  if (typeof value !== "string" || !new RegExp(`^[0-9a-f]{${length}}$`, "iu").test(value)) {
    fail(`${label} must be a ${algorithm} digest`)
  }
  return value.toLowerCase()
}

function normalizeCommit(value, label = "git commit") {
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/iu.test(value)) fail(`${label} must be a 40-hex commit`)
  return value.toLowerCase()
}

function assertExactKeys(value, expected, label) {
  requireRecord(value, label)
  const actual = Object.keys(value).sort(compareOrdinal)
  const wanted = [...expected].sort(compareOrdinal)
  if (!isDeepStrictEqual(actual, wanted)) fail(`${label} has malformed schema keys`)
}

function safeRelativeSlashPath(value, label) {
  requireString(value, label)
  const hasAsciiControl = [...value].some((character) => {
    const codePoint = character.codePointAt(0)
    return codePoint <= 0x1f || codePoint === 0x7f
  })
  if (hasAsciiControl || value.includes("\\") || value.startsWith("/") || /^[a-z]:/iu.test(value)) {
    fail(`${label} must be a safe relative slash path`)
  }
  const parts = value.split("/")
  if (parts.some((part) => part === "" || part === "." || part === "..")) fail(`${label} contains an unsafe path segment`)
  if (parts.some((part) => /[<>:"|?*]/u.test(part)
    || /[. ]$/u.test(part)
    || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu.test(part))) {
    fail(`${label} contains a non-portable or aliased path segment`)
  }
  return value
}

function safeFileName(value, label) {
  safeRelativeSlashPath(value, label)
  if (value.includes("/")) fail(`${label} must be a file name, not a path`)
  return value
}

function assertNoCaseCollisions(values, label) {
  const seen = new Set()
  for (const value of values) {
    const folded = value.toLowerCase()
    if (seen.has(folded)) fail(`${label} has a case-insensitive path collision: ${value}`)
    seen.add(folded)
  }
}

function containsLocalPathReference(value) {
  if (path.isAbsolute(value) || /^[a-z]:[\\/]/iu.test(value) || /^[\\/]{2}/u.test(value)) return true
  return value.split("+").some((part) => /^file:/iu.test(part)
    || /^[a-z]:[\\/]/iu.test(part)
    || /^[\\/]{2}/u.test(part))
}

function parseNpmPackagePath(value, label) {
  safeRelativeSlashPath(value, label)
  const parts = value.split("/")
  let index = 0
  let name = null
  while (index < parts.length) {
    if (parts[index] !== "node_modules") fail(`${label} is not a node_modules package path`)
    index += 1
    if (index >= parts.length) fail(`${label} is missing a package name`)
    if (parts[index].startsWith("@")) {
      if (parts[index].length < 2 || index + 1 >= parts.length || parts[index + 1] === "node_modules") {
        fail(`${label} has a malformed scoped package path`)
      }
      name = `${parts[index]}/${parts[index + 1]}`
      index += 2
    } else {
      if (parts[index] === "node_modules") fail(`${label} has a malformed package path`)
      name = parts[index]
      index += 1
    }
  }
  return name
}

function nullableStringField(value, key, label) {
  if (!own(value, key) || value[key] === null) return null
  return requireString(value[key], `${label}.${key}`)
}

function booleanField(value, key, label) {
  if (!own(value, key)) return false
  return requireBoolean(value[key], `${label}.${key}`)
}

function normalizeNpmPackage(value, label, { exact = false } = {}) {
  if (exact) assertExactKeys(value, ["ecosystem", "name", "version", "path", "integrity", "resolved", "license", "dev", "optional", "peer"], label)
  else requireRecord(value, label)
  const packagePath = safeRelativeSlashPath(value.path, `${label}.path`)
  const pathName = parseNpmPackagePath(packagePath, `${label}.path`)
  const name = requireString(value.name, `${label}.name`)
  if (pathName !== name) fail(`${label}.name does not match its package path`)
  if (value.ecosystem !== "npm") fail(`${label}.ecosystem must be npm`)
  const resolved = nullableStringField(value, "resolved", label)
  if (resolved !== null && containsLocalPathReference(resolved)) {
    fail(`${label}.resolved must not contain an absolute local path`)
  }
  return {
    ecosystem: "npm",
    name,
    version: requireString(value.version, `${label}.version`),
    path: packagePath,
    integrity: nullableStringField(value, "integrity", label),
    resolved,
    license: requireString(value.license, `${label}.license`),
    dev: booleanField(value, "dev", label),
    optional: booleanField(value, "optional", label),
    peer: booleanField(value, "peer", label),
  }
}

function sortNpmPackages(packages) {
  return [...packages].sort((left, right) => compareOrdinal(left.path, right.path))
}

function validateNpmPackages(values, label, { exact = false } = {}) {
  const packages = requireArray(values, label).map((value, index) => normalizeNpmPackage(value, `${label}[${index}]`, { exact }))
  assertNoCaseCollisions(packages.map((entry) => entry.path), label)
  return sortNpmPackages(packages)
}

export function createNpmPackageInventory(lockfile, lockfileName = "package-lock.json") {
  safeRelativeSlashPath(lockfileName, "lockfile path")
  requireRecord(lockfile, `${lockfileName} lockfile`)
  if (lockfile.lockfileVersion !== 3) fail(`${lockfileName} lockfileVersion must be 3`)
  const packages = requireRecord(lockfile.packages, `${lockfileName}.packages`)
  const result = []
  for (const packagePath of Object.keys(packages).sort(compareOrdinal)) {
    if (packagePath === "") continue
    const entry = requireRecord(packages[packagePath], `${lockfileName}:${packagePath}`)
    const name = parseNpmPackagePath(packagePath, `${lockfileName} package path`)
    result.push(normalizeNpmPackage({
      ecosystem: "npm",
      name,
      version: entry.version,
      path: packagePath,
      integrity: own(entry, "integrity") ? entry.integrity : null,
      resolved: own(entry, "resolved") ? entry.resolved : null,
      license: entry.license,
      dev: own(entry, "dev") ? entry.dev : false,
      optional: own(entry, "optional") ? entry.optional : false,
      peer: own(entry, "peer") ? entry.peer : false,
    }, `${lockfileName}:${packagePath}`))
  }
  assertNoCaseCollisions(result.map((entry) => entry.path), `${lockfileName} packages`)
  return sortNpmPackages(result)
}

function stripTomlComment(line) {
  let quoted = false
  let escaped = false
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]
    if (escaped) escaped = false
    else if (quoted && character === "\\") escaped = true
    else if (character === "\"") quoted = !quoted
    else if (!quoted && character === "#") return line.slice(0, index)
  }
  return line
}

function parseTomlString(value, label) {
  if (!/^"(?:[^"\\]|\\.)*"$/u.test(value)) fail(`${label} must be a TOML basic string`)
  try {
    const parsed = JSON.parse(value)
    return requireString(parsed, label)
  } catch {
    fail(`${label} contains an invalid string escape`)
  }
}

function parseTomlStringArray(value, label) {
  const text = value.trim()
  if (!text.startsWith("[") || !text.endsWith("]")) fail(`${label} must be an array`)
  const results = []
  let index = 1
  while (index < text.length - 1) {
    while (/\s/u.test(text[index] ?? "")) index += 1
    if (index >= text.length - 1) break
    if (text[index] !== "\"") fail(`${label} entries must be strings`)
    const start = index
    index += 1
    let escaped = false
    while (index < text.length) {
      const character = text[index]
      if (escaped) escaped = false
      else if (character === "\\") escaped = true
      else if (character === "\"") break
      index += 1
    }
    if (index >= text.length) fail(`${label} has an unterminated string`)
    results.push(parseTomlString(text.slice(start, index + 1), `${label} entry`))
    index += 1
    while (/\s/u.test(text[index] ?? "")) index += 1
    if (index < text.length - 1) {
      if (text[index] !== ",") fail(`${label} entries must be comma-separated`)
      index += 1
      let next = index
      while (/\s/u.test(text[next] ?? "")) next += 1
      if (text[next] === ",") fail(`${label} contains an empty array entry`)
    }
  }
  return results
}

function assignmentLines(block, label) {
  const lines = block.split(/\r?\n/u)
  const assignments = new Map()
  for (let index = 0; index < lines.length; index += 1) {
    const line = stripTomlComment(lines[index]).trim()
    if (line === "") continue
    const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(.*)$/u.exec(line)
    if (!match) fail(`${label} contains malformed TOML`)
    const [, key] = match
    let rawValue = match[2].trim()
    if (rawValue.startsWith("[") && !rawValue.endsWith("]")) {
      while (++index < lines.length) {
        const continuation = stripTomlComment(lines[index]).trim()
        rawValue += `\n${continuation}`
        if (continuation.endsWith("]")) break
      }
      if (!rawValue.trim().endsWith("]")) fail(`${label}.${key} has an unterminated array`)
    }
    if (assignments.has(key)) fail(`${label}.${key} is duplicated`)
    assignments.set(key, rawValue)
  }
  return assignments
}

function normalizeCargoPackage(value, label, { exact = false, licenses = false } = {}) {
  if (exact) assertExactKeys(value, ["name", "version", "source", "checksum", "dependencies", ...(licenses ? ["license"] : [])], label)
  else requireRecord(value, label)
  const source = value.source === null ? null : requireString(value.source, `${label}.source`)
  if (source !== null && containsLocalPathReference(source)) {
    fail(`${label}.source must not contain an absolute local path`)
  }
  const checksum = value.checksum === null ? null : normalizeInputDigest(value.checksum, "sha256", `${label}.checksum`)
  if (source?.startsWith("registry+") && checksum === null) fail(`${label} registry package requires a checksum`)
  const dependencies = requireArray(value.dependencies, `${label}.dependencies`).map((entry, index) => requireString(entry, `${label}.dependencies[${index}]`))
  if (new Set(dependencies).size !== dependencies.length) fail(`${label}.dependencies contains duplicates`)
  const normalized = {
    name: requireString(value.name, `${label}.name`),
    version: requireString(value.version, `${label}.version`),
    source,
    checksum,
    dependencies: [...dependencies].sort(compareOrdinal),
  }
  if (licenses) {
    normalized.license = own(value, "license")
      ? requireString(value.license, `${label} Cargo license`)
      : source === null
        ? "LicenseRef-Codevalanche-Proprietary"
        : fail(`${label} external Cargo package requires license metadata`)
  }
  return normalized
}

function sortCargoPackages(packages) {
  return [...packages].sort((left, right) => compareOrdinal(`${left.name}\0${left.version}\0${left.source ?? ""}`, `${right.name}\0${right.version}\0${right.source ?? ""}`))
}

function validateCargoPackages(values, label, { exact = false, licenses = false } = {}) {
  const packages = requireArray(values, label).map((value, index) => normalizeCargoPackage(value, `${label}[${index}]`, { exact, licenses }))
  const identities = packages.map((entry) => `${entry.name}\0${entry.version}\0${entry.source ?? ""}`)
  if (new Set(identities).size !== identities.length) fail(`${label} contains duplicate package identities`)
  return sortCargoPackages(packages)
}

export function parseCargoLockPackages(lockText, lockfileName = "Cargo.lock") {
  safeRelativeSlashPath(lockfileName, "Cargo lockfile path")
  if (typeof lockText !== "string") fail(`${lockfileName} must be text`)
  const text = lockText.replace(/^\uFEFF/u, "")
  const firstPackage = text.search(/^\s*\[\[package\]\]\s*$/mu)
  const header = firstPackage < 0 ? text : text.slice(0, firstPackage)
  const versionMatches = [...header.matchAll(/^\s*version\s*=\s*(\d+)\s*(?:#.*)?$/gmu)]
  if (versionMatches.length !== 1 || versionMatches[0][1] !== "4") fail(`${lockfileName} version must be 4`)
  const headerRemainder = header.replace(/^\s*version\s*=\s*\d+\s*(?:#.*)?$/mu, "")
    .split(/\r?\n/u).map(stripTomlComment).join("\n").trim()
  if (headerRemainder !== "") fail(`${lockfileName} contains unsupported top-level data`)
  const blocks = text.split(/^\s*\[\[package\]\]\s*$/gmu).slice(1)
  const packages = blocks.map((block, index) => {
    const fields = assignmentLines(block, `${lockfileName} package ${index + 1}`)
    for (const key of fields.keys()) {
      if (!["name", "version", "source", "checksum", "dependencies"].includes(key)) fail(`${lockfileName} package has unsupported field ${key}`)
    }
    if (!fields.has("name")) fail(`${lockfileName} package is missing name`)
    if (!fields.has("version")) fail(`${lockfileName} package is missing version`)
    return normalizeCargoPackage({
      name: parseTomlString(fields.get("name"), `${lockfileName} package name`),
      version: parseTomlString(fields.get("version"), `${lockfileName} package version`),
      source: fields.has("source") ? parseTomlString(fields.get("source"), `${lockfileName} package source`) : null,
      checksum: fields.has("checksum") ? parseTomlString(fields.get("checksum"), `${lockfileName} package checksum`) : null,
      dependencies: fields.has("dependencies") ? parseTomlStringArray(fields.get("dependencies"), `${lockfileName} package dependencies`) : [],
    }, `${lockfileName} package ${index + 1}`)
  })
  return validateCargoPackages(packages, `${lockfileName} packages`)
}

async function readRegularFile(filePath, label, expectedInfo = null) {
  let fileInfo
  try {
    fileInfo = await lstat(filePath, { bigint: true })
  } catch (error) {
    if (error?.code === "ENOENT") fail(`missing ${label}`)
    throw error
  }
  if (fileInfo.isSymbolicLink()) fail(`${label} must not be a symlink`)
  if (!fileInfo.isFile()) fail(`${label} must be a regular file`)
  if (expectedInfo !== null && !sameFileIdentity(expectedInfo, fileInfo)) fail(`${label} changed before it could be read safely`)
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
  const handle = await open(filePath, flags)
  try {
    const openedInfo = await handle.stat({ bigint: true })
    if (!openedInfo.isFile()) fail(`${label} must be a regular file`)
    if (!sameFileIdentity(fileInfo, openedInfo)) fail(`${label} changed before it could be opened safely`)
    const bytes = await handle.readFile()
    if (BigInt(bytes.length) !== openedInfo.size) fail(`${label} changed while it was being read`)
    let finalInfo
    try {
      finalInfo = await lstat(filePath, { bigint: true })
    } catch (error) {
      if (error?.code === "ENOENT") fail(`${label} changed while it was being read`)
      throw error
    }
    if (finalInfo.isSymbolicLink() || !finalInfo.isFile() || !sameFileIdentity(openedInfo, finalInfo) || finalInfo.size !== BigInt(bytes.length)) {
      fail(`${label} changed while it was being read`)
    }
    return bytes
  } finally {
    await handle.close()
  }
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino
}

function assertContainedRealPath(canonicalRoot, candidate, label) {
  const relative = path.relative(canonicalRoot, candidate)
  if (relative === "") return
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    fail(`${label} resolves outside its allowed root`)
  }
}

async function requireRealDirectory(directoryPath, label) {
  let info
  try {
    info = await lstat(directoryPath)
  } catch (error) {
    if (error?.code === "ENOENT") fail(`missing ${label}`)
    throw error
  }
  if (info.isSymbolicLink()) fail(`${label} must not be a symlink`)
  if (!info.isDirectory()) fail(`${label} must be a directory`)
}

function digestBytes(bytes, algorithm) {
  return createHash(algorithm).update(bytes).digest("hex")
}

export async function createNativePayloadInventory(root) {
  requireString(root, "native payload root")
  let rootInfo
  try {
    rootInfo = await lstat(root, { bigint: true })
  } catch (error) {
    if (error?.code === "ENOENT") fail("missing native payload root")
    throw error
  }
  if (rootInfo.isSymbolicLink()) fail("native payload root must not be a symlink")
  if (!rootInfo.isDirectory()) fail("native payload root must be a directory")
  const canonicalRoot = await realpath(root)
  const inventory = []
  const foldedPaths = new Set()
  async function visit(directory, relativeDirectory, expectedInfo, expectedCanonicalPath) {
    const beforeInfo = await lstat(directory, { bigint: true })
    if (beforeInfo.isSymbolicLink()) fail(`native payload directory must not be a symlink: ${relativeDirectory || "."}`)
    if (!beforeInfo.isDirectory()) fail(`native payload path is not a directory: ${relativeDirectory || "."}`)
    if (!sameFileIdentity(expectedInfo, beforeInfo)) fail(`native payload directory changed before traversal: ${relativeDirectory || "."}`)
    const canonicalDirectory = await realpath(directory)
    if (canonicalDirectory !== expectedCanonicalPath) fail(`native payload directory changed before traversal: ${relativeDirectory || "."}`)
    assertContainedRealPath(canonicalRoot, canonicalDirectory, `native payload directory ${relativeDirectory || "."}`)
    const entries = await readdir(directory)
    entries.sort(compareOrdinal)
    for (const name of entries) {
      const relativePath = relativeDirectory === "" ? name : `${relativeDirectory}/${name}`
      safeRelativeSlashPath(relativePath, "native payload path")
      const folded = relativePath.toLowerCase()
      if (foldedPaths.has(folded)) fail(`native payload has a case-insensitive path collision: ${relativePath}`)
      foldedPaths.add(folded)
      const absolutePath = path.join(directory, name)
      const info = await lstat(absolutePath, { bigint: true })
      if (info.isSymbolicLink()) fail(`native payload symlink is forbidden: ${relativePath}`)
      const canonicalEntry = await realpath(absolutePath)
      assertContainedRealPath(canonicalRoot, canonicalEntry, `native payload path ${relativePath}`)
      if (info.isDirectory()) await visit(absolutePath, relativePath, info, canonicalEntry)
      else if (info.isFile()) {
        const bytes = await readRegularFile(absolutePath, `native payload file ${relativePath}`, info)
        const finalCanonicalEntry = await realpath(absolutePath)
        if (finalCanonicalEntry !== canonicalEntry) fail(`native payload file changed during traversal: ${relativePath}`)
        assertContainedRealPath(canonicalRoot, finalCanonicalEntry, `native payload file ${relativePath}`)
        inventory.push({ path: relativePath, size: bytes.length, sha256: digestBytes(bytes, "sha256") })
      } else fail(`native payload contains a non-regular file: ${relativePath}`)
    }
    const afterInfo = await lstat(directory, { bigint: true })
    const finalCanonicalDirectory = await realpath(directory)
    if (afterInfo.isSymbolicLink() || !afterInfo.isDirectory()
      || !sameFileIdentity(beforeInfo, afterInfo) || finalCanonicalDirectory !== canonicalDirectory) {
      fail(`native payload directory changed during traversal: ${relativeDirectory || "."}`)
    }
    assertContainedRealPath(canonicalRoot, finalCanonicalDirectory, `native payload directory ${relativeDirectory || "."}`)
  }
  await visit(root, "", rootInfo, canonicalRoot)
  return inventory.sort((left, right) => compareOrdinal(left.path, right.path))
}

function normalizeNativePayload(values, label, { exact = false } = {}) {
  const inventory = requireArray(values, label).map((value, index) => {
    const entryLabel = `${label}[${index}]`
    if (exact) assertExactKeys(value, ["path", "size", "sha256"], entryLabel)
    else requireRecord(value, entryLabel)
    return {
      path: safeRelativeSlashPath(value.path, `${entryLabel}.path`),
      size: requireInteger(value.size, `${entryLabel}.size`),
      sha256: exact ? requireDigest(value.sha256, "sha256", `${entryLabel}.sha256`) : normalizeInputDigest(value.sha256, "sha256", `${entryLabel}.sha256`),
    }
  })
  assertNoCaseCollisions(inventory.map((entry) => entry.path), label)
  return inventory.sort((left, right) => compareOrdinal(left.path, right.path))
}

function normalizeLockfileEntries(values, label, { exact = false } = {}) {
  const entries = requireArray(values, label).map((value, index) => {
    const entryLabel = `${label}[${index}]`
    if (exact) assertExactKeys(value, ["path", "sha256"], entryLabel)
    else requireRecord(value, entryLabel)
    return {
      path: safeRelativeSlashPath(value.path, `${entryLabel}.path`),
      sha256: exact ? requireDigest(value.sha256, "sha256", `${entryLabel}.sha256`) : normalizeInputDigest(value.sha256, "sha256", `${entryLabel}.sha256`),
    }
  })
  assertNoCaseCollisions(entries.map((entry) => entry.path), label)
  return entries.sort((left, right) => compareOrdinal(left.path, right.path))
}

function normalizeInstaller(value, label, { exact = false } = {}) {
  if (exact) assertExactKeys(value, ["fileName", "size", "sha256", "sha512"], label)
  else requireRecord(value, label)
  return {
    fileName: safeFileName(value.fileName, `${label}.fileName`),
    size: requireInteger(value.size, `${label}.size`),
    sha256: exact ? requireDigest(value.sha256, "sha256", `${label}.sha256`) : normalizeInputDigest(value.sha256, "sha256", `${label}.sha256`),
    sha512: exact ? requireDigest(value.sha512, "sha512", `${label}.sha512`) : normalizeInputDigest(value.sha512, "sha512", `${label}.sha512`),
  }
}

function requireSha512Base64(value, label) {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]{86}==$/u.test(value)) {
    fail(`${label} must be a base64 SHA-512 digest`)
  }
  return value
}

function normalizePackageTreeIdentity(value, label) {
  assertExactKeys(value, ["fileCount", "totalBytes", "sha256"], label)
  return {
    fileCount: requireInteger(value.fileCount, `${label}.fileCount`),
    totalBytes: requireInteger(value.totalBytes, `${label}.totalBytes`),
    sha256: requireDigest(value.sha256, "sha256", `${label}.sha256`),
  }
}

function normalizeLockToolIdentity(value, label) {
  assertExactKeys(value, ["version", "resolved", "integrity"], label)
  return {
    version: requireString(value.version, `${label}.version`),
    resolved: requireString(value.resolved, `${label}.resolved`),
    integrity: requireString(value.integrity, `${label}.integrity`),
  }
}

function normalizeTauriCliIdentity(value, label) {
  assertExactKeys(value, [
    "schema",
    "name",
    "version",
    "entry",
    "entrySha256",
    "packageJsonSha256",
    "packageTree",
    "platformPackage",
    "lock",
  ], label)
  if (value.schema !== "codevalanche.desktop.tauri-cli-identity@1"
    || value.name !== "@tauri-apps/cli"
    || value.entry !== "tauri.js") {
    fail(`${label} has an unsupported Tauri CLI identity`)
  }
  const version = requireString(value.version, `${label}.version`)
  assertExactKeys(value.platformPackage, ["name", "version", "packageJsonSha256", "packageTree"], `${label}.platformPackage`)
  const platformName = requireString(value.platformPackage.name, `${label}.platformPackage.name`)
  if (!/^@tauri-apps\/cli-[a-z0-9-]+$/u.test(platformName)
    || value.platformPackage.version !== version) {
    fail(`${label} platform package identity does not match the wrapper version`)
  }
  assertExactKeys(value.lock, ["wrapper", "platform"], `${label}.lock`)
  const wrapperLock = normalizeLockToolIdentity(value.lock.wrapper, `${label}.lock.wrapper`)
  const platformLock = normalizeLockToolIdentity(value.lock.platform, `${label}.lock.platform`)
  if (wrapperLock.version !== version || platformLock.version !== version) {
    fail(`${label} lock identity does not match the wrapper version`)
  }
  return {
    schema: "codevalanche.desktop.tauri-cli-identity@1",
    name: "@tauri-apps/cli",
    version,
    entry: "tauri.js",
    entrySha256: requireDigest(value.entrySha256, "sha256", `${label}.entrySha256`),
    packageJsonSha256: requireDigest(value.packageJsonSha256, "sha256", `${label}.packageJsonSha256`),
    packageTree: normalizePackageTreeIdentity(value.packageTree, `${label}.packageTree`),
    platformPackage: {
      name: platformName,
      version,
      packageJsonSha256: requireDigest(value.platformPackage.packageJsonSha256, "sha256", `${label}.platformPackage.packageJsonSha256`),
      packageTree: normalizePackageTreeIdentity(value.platformPackage.packageTree, `${label}.platformPackage.packageTree`),
    },
    lock: { wrapper: wrapperLock, platform: platformLock },
  }
}

function normalizeSevenZipIdentity(value, label) {
  assertExactKeys(value, [
    "schema",
    "fileName",
    "size",
    "sha256",
    "version",
    "architecture",
    "versionOutputSha256",
    "canonicalPathSha256",
  ], label)
  if (value.schema !== "codevalanche.desktop.seven-zip-identity@1") {
    fail(`${label} has an unsupported 7-Zip identity`)
  }
  return {
    schema: "codevalanche.desktop.seven-zip-identity@1",
    fileName: safeFileName(value.fileName, `${label}.fileName`),
    size: requireInteger(value.size, `${label}.size`),
    sha256: requireDigest(value.sha256, "sha256", `${label}.sha256`),
    version: requireString(value.version, `${label}.version`),
    architecture: requireString(value.architecture, `${label}.architecture`),
    versionOutputSha256: requireDigest(value.versionOutputSha256, "sha256", `${label}.versionOutputSha256`),
    canonicalPathSha256: requireDigest(value.canonicalPathSha256, "sha256", `${label}.canonicalPathSha256`),
  }
}

function normalizeBuildToolIdentities(value, label) {
  assertExactKeys(value, ["tauriCli", "sevenZip"], label)
  return {
    tauriCli: normalizeTauriCliIdentity(value.tauriCli, `${label}.tauriCli`),
    sevenZip: normalizeSevenZipIdentity(value.sevenZip, `${label}.sevenZip`),
  }
}

function normalizeNsisExtractionDescriptor(value, label, tools) {
  assertExactKeys(value, ["schema", "tool", "limits", "archive"], label)
  if (value.schema !== "codevalanche.desktop.nsis-payload-extraction@1") {
    fail(`${label} has an unsupported schema`)
  }
  const tool = normalizeSevenZipIdentity(value.tool, `${label}.tool`)
  if (!isDeepStrictEqual(tool, tools.sevenZip)) fail(`${label} tool does not match build tool identities`)
  assertExactKeys(value.limits, ["maxEntries", "maxTotalBytes", "maxEntryBytes", "maxDepth", "maxPathLength", "maxUnsizedEntries"], `${label}.limits`)
  const limits = {
    maxEntries: requireInteger(value.limits.maxEntries, `${label}.limits.maxEntries`),
    maxTotalBytes: requireInteger(value.limits.maxTotalBytes, `${label}.limits.maxTotalBytes`),
    maxEntryBytes: requireInteger(value.limits.maxEntryBytes, `${label}.limits.maxEntryBytes`),
    maxDepth: requireInteger(value.limits.maxDepth, `${label}.limits.maxDepth`),
    maxPathLength: requireInteger(value.limits.maxPathLength, `${label}.limits.maxPathLength`),
    maxUnsizedEntries: requireInteger(value.limits.maxUnsizedEntries, `${label}.limits.maxUnsizedEntries`),
  }
  if (Object.values(limits).some((limit) => limit <= 0)) fail(`${label}.limits must be positive`)
  assertExactKeys(value.archive, ["entryCount", "totalUncompressedBytes", "unsizedEntryCount", "largestEntryBytes", "deepestPath", "longestPath", "payloadRoot"], `${label}.archive`)
  const payloadRoot = requireString(value.archive.payloadRoot, `${label}.archive.payloadRoot`)
  if (!/^\$R\d+$/u.test(payloadRoot)) fail(`${label}.archive.payloadRoot is invalid`)
  const archive = {
    entryCount: requireInteger(value.archive.entryCount, `${label}.archive.entryCount`),
    totalUncompressedBytes: requireInteger(value.archive.totalUncompressedBytes, `${label}.archive.totalUncompressedBytes`),
    unsizedEntryCount: requireInteger(value.archive.unsizedEntryCount, `${label}.archive.unsizedEntryCount`),
    largestEntryBytes: requireInteger(value.archive.largestEntryBytes, `${label}.archive.largestEntryBytes`),
    deepestPath: requireInteger(value.archive.deepestPath, `${label}.archive.deepestPath`),
    longestPath: requireInteger(value.archive.longestPath, `${label}.archive.longestPath`),
    payloadRoot,
  }
  if (archive.entryCount <= 0
    || archive.entryCount > limits.maxEntries
    || archive.unsizedEntryCount < 0
    || archive.unsizedEntryCount > limits.maxUnsizedEntries
    || archive.totalUncompressedBytes > limits.maxTotalBytes
    || archive.largestEntryBytes > limits.maxEntryBytes
    || archive.deepestPath > limits.maxDepth
    || archive.longestPath > limits.maxPathLength) {
    fail(`${label}.archive exceeds its recorded extraction limits`)
  }
  return {
    schema: "codevalanche.desktop.nsis-payload-extraction@1",
    tool,
    limits,
    archive,
  }
}

// The NSIS sources the installer was compiled from (update rollback phase 2):
// the template, the hooks and every .nsh they include, hashed by the build
// (scripts/codevalanche-desktop-nsis-installer-sources.mjs). Bound into the
// receipt identity when the receipt carries them; receipts older than the
// field verify exactly as before.
function normalizeInstallerSources(value, label) {
  const entries = requireArray(value, label)
  if (entries.length === 0) fail(`${label} must name at least the installer hooks`)
  const normalized = entries.map((entry, index) => {
    const entryLabel = `${label}[${index}]`
    assertExactKeys(entry, ["path", "sha256", "sizeBytes"], entryLabel)
    return {
      path: safeRelativeSlashPath(entry.path, `${entryLabel}.path`),
      sha256: requireDigest(entry.sha256, "sha256", `${entryLabel}.sha256`),
      sizeBytes: requireInteger(entry.sizeBytes, `${entryLabel}.sizeBytes`),
    }
  })
  const paths = normalized.map((entry) => entry.path)
  if (!isDeepStrictEqual(paths, [...new Set(paths)].sort(compareOrdinal))) fail(`${label} must be sorted with one entry per file`)
  assertNoCaseCollisions(paths, label)
  if (!paths.includes("desktop/src-tauri/installer-hooks.nsh")) fail(`${label} does not hash the installer hooks`)
  return normalized
}

function normalizeBuildReceiptIdentity(receipt, {
  expectedCommit,
  installer,
  postBundleFiles,
  expectedTools,
  expectedNsisExtraction,
  label = "Tauri build receipt",
}) {
  requireRecord(receipt, label)
  if (receipt.schema !== TAURI_BUILD_RECEIPT_SCHEMA) fail(`${label} has an unsupported schema`)
  if (receipt.shell !== "tauri") fail(`${label} shell must be tauri`)
  if (receipt.rehearsal !== false) fail(`${label} must not describe a rehearsal build`)
  if (receipt.releaseBindable !== true) fail(`${label} is not release-bindable`)
  if (receipt.installIdentity !== "production") fail(`${label} must carry the production install identity`)
  if (receipt.productionIdentityInRehearsal !== false) fail(`${label} has an inconsistent rehearsal identity`)
  const commit = normalizeCommit(receipt.commit, `${label} commit`)
  if (commit !== expectedCommit) fail(`${label} commit does not match the source commit`)
  const receiptInstaller = requireRecord(receipt.installer, `${label} installer`)
  const receiptInstallerFileName = safeFileName(receiptInstaller.fileName, `${label} installer fileName`)
  const receiptInstallerSize = requireInteger(receiptInstaller.sizeBytes, `${label} installer sizeBytes`)
  const receiptInstallerSha512 = requireSha512Base64(receiptInstaller.sha512, `${label} installer sha512`)
  if (receiptInstallerFileName !== installer.fileName
    || receiptInstallerSize !== installer.size
    || receiptInstallerSha512 !== Buffer.from(installer.sha512, "hex").toString("base64")) {
    fail(`${label} installer identity does not match the measured installer`)
  }
  const unpackedBytes = requireInteger(receipt.unpackedBytes, `${label} unpackedBytes`)
  const unpackedFileCount = requireInteger(receipt.unpackedFileCount, `${label} unpackedFileCount`)
  const measuredUnpackedBytes = postBundleFiles.reduce((total, entry) => total + entry.size, 0)
  if (!Number.isSafeInteger(measuredUnpackedBytes)) fail("post_bundle byte total exceeds the safe integer range")
  if (unpackedBytes !== measuredUnpackedBytes || unpackedFileCount !== postBundleFiles.length) {
    fail(`${label} native payload totals do not match post_bundle`)
  }
  const omittedPayload = requireArray(receipt.omittedPayload, `${label} omittedPayload`)
    .map((entry, index) => requireString(entry, `${label} omittedPayload[${index}]`))
  if (new Set(omittedPayload).size !== omittedPayload.length) fail(`${label} omittedPayload contains duplicates`)
  omittedPayload.sort(compareOrdinal)
  const tools = normalizeBuildToolIdentities(receipt.tools, `${label} tools`)
  if (expectedTools !== undefined && !isDeepStrictEqual(tools, expectedTools)) {
    fail(`${label} tool identities do not match the measured build tools`)
  }
  if (receipt.tauriCli !== tools.tauriCli.version) {
    fail(`${label} tauriCli does not match its measured tool identity`)
  }
  const nsisExtraction = normalizeNsisExtractionDescriptor(receipt.nsisExtraction, `${label} nsisExtraction`, tools)
  if (expectedNsisExtraction !== undefined && !isDeepStrictEqual(nsisExtraction, expectedNsisExtraction)) {
    fail(`${label} NSIS extraction descriptor does not match the measured archive`)
  }
  const largestPostBundleFile = postBundleFiles.reduce((largest, entry) => Math.max(largest, entry.size), 0)
  if (nsisExtraction.archive.entryCount < postBundleFiles.length
    || nsisExtraction.archive.totalUncompressedBytes < measuredUnpackedBytes
    || nsisExtraction.archive.largestEntryBytes < largestPostBundleFile) {
    fail(`${label} NSIS archive summary cannot contain the measured post_bundle`)
  }
  const identity = {
    schema: TAURI_BUILD_RECEIPT_SCHEMA,
    shell: "tauri",
    tauriCli: tools.tauriCli.version,
    tools,
    nsisExtraction,
    payloadProfile: requireString(receipt.payloadProfile, `${label} payloadProfile`),
    omittedPayload,
    installIdentity: "production",
    productionIdentityInRehearsal: false,
    rehearsal: false,
    releaseBindable: true,
    commit,
    ...(receipt.sourceIdentity === undefined ? {} : { sourceIdentity: assertCodevalancheDesktopSourceIdentity(receipt.sourceIdentity, { expectedCommit: commit, requireRelease: receipt.payloadProfile === "full" }) }),
    version: requireString(receipt.version, `${label} version`),
    buildLabel: requireString(receipt.buildLabel, `${label} buildLabel`),
    channel: requireString(receipt.channel, `${label} channel`),
    installer: {
      fileName: receiptInstallerFileName,
      sizeBytes: receiptInstallerSize,
      sha512: receiptInstallerSha512,
    },
    unpackedBytes,
    unpackedFileCount,
    ...(receipt.installerSources === undefined
      ? {}
      : { installerSources: normalizeInstallerSources(receipt.installerSources, `${label} installerSources`) }),
  }
  return {
    binding: {
      fileName: TAURI_BUILD_RECEIPT,
      schema: TAURI_BUILD_RECEIPT_SCHEMA,
      identitySha256: digestBytes(canonicalBytes(identity), "sha256"),
    },
    identity,
    tools,
    nsisExtraction,
  }
}

function normalizeBuildReceiptBinding(value, label, { exact = false } = {}) {
  if (exact) assertExactKeys(value, ["fileName", "schema", "identitySha256"], label)
  else requireRecord(value, label)
  const fileName = safeFileName(value.fileName, `${label}.fileName`)
  if (fileName !== TAURI_BUILD_RECEIPT) fail(`${label}.fileName must be ${TAURI_BUILD_RECEIPT}`)
  if (value.schema !== TAURI_BUILD_RECEIPT_SCHEMA) fail(`${label}.schema is unsupported`)
  return {
    fileName,
    schema: TAURI_BUILD_RECEIPT_SCHEMA,
    identitySha256: exact
      ? requireDigest(value.identitySha256, "sha256", `${label}.identitySha256`)
      : normalizeInputDigest(value.identitySha256, "sha256", `${label}.identitySha256`),
  }
}

function nativeEntryByPath(files, filePath, label) {
  const matches = files.filter((entry) => entry.path === filePath)
  if (matches.length !== 1) fail(`${label} must contain exactly one ${filePath}`)
  return matches[0]
}

function makeNativePayloadByteClasses({ preBundleFiles, postBundleFiles, sourceCommit, buildReceipt, tools }) {
  const prePaths = preBundleFiles.map((entry) => entry.path)
  const postPaths = postBundleFiles.map((entry) => entry.path)
  if (!isDeepStrictEqual(prePaths, postPaths)) {
    // Name the differing paths: a bare "do not match" cost a full rebuild to diagnose.
    const postSet = new Set(postPaths)
    const preSet = new Set(prePaths)
    const onlyPre = prePaths.filter((entry) => !postSet.has(entry)).slice(0, 10)
    const onlyPost = postPaths.filter((entry) => !preSet.has(entry)).slice(0, 10)
    fail(
      "pre_bundle and post_bundle native payload path sets do not match"
      + ` (pre=${prePaths.length} post=${postPaths.length}`
      + ` only_pre=${JSON.stringify(onlyPre)} only_post=${JSON.stringify(onlyPost)})`,
    )
  }
  const preExecutable = nativeEntryByPath(preBundleFiles, NATIVE_MAIN_EXECUTABLE, PRE_BUNDLE_BYTE_CLASS)
  const postExecutable = nativeEntryByPath(postBundleFiles, NATIVE_MAIN_EXECUTABLE, POST_BUNDLE_BYTE_CLASS)
  // Tauri's authorized bundle-type patch rewrites the PE resource table. A
  // product/executable rename can legitimately change that table's size; the
  // transition below binds both exact sizes and hashes, while every other
  // native payload file must remain byte-identical.
  if (preExecutable.sha256 === postExecutable.sha256) fail("authorized main executable transition did not change bytes")
  const unchanged = []
  for (let index = 0; index < preBundleFiles.length; index += 1) {
    const before = preBundleFiles[index]
    const after = postBundleFiles[index]
    if (before.path === NATIVE_MAIN_EXECUTABLE) continue
    if (!isDeepStrictEqual(before, after)) {
      fail(`unexplained native payload mutation outside ${NATIVE_MAIN_EXECUTABLE}: ${before.path}`)
    }
    unchanged.push(before)
  }
  const classBinding = {
    sourceCommit,
    buildReceiptIdentity: buildReceipt.identitySha256,
  }
  return {
    byteClasses: {
      [PRE_BUNDLE_BYTE_CLASS]: { ...classBinding, files: preBundleFiles },
      [POST_BUNDLE_BYTE_CLASS]: { ...classBinding, files: postBundleFiles },
    },
    transitions: [{
      path: NATIVE_MAIN_EXECUTABLE,
      before: { byteClass: PRE_BUNDLE_BYTE_CLASS, size: preExecutable.size, sha256: preExecutable.sha256 },
      after: { byteClass: POST_BUNDLE_BYTE_CLASS, size: postExecutable.size, sha256: postExecutable.sha256 },
      sourceCommit,
      buildReceiptIdentity: buildReceipt.identitySha256,
      reason: TAURI_BUNDLE_TRANSITION_REASON,
      tool: {
        name: TAURI_BUNDLE_TRANSITION_TOOL,
        version: tools.tauriCli.version,
        operation: TAURI_BUNDLE_TRANSITION_OPERATION,
        identitySha256: digestBytes(canonicalBytes(tools.tauriCli), "sha256"),
      },
    }],
    unchanged,
  }
}

function normalizeByteClass(value, label, expectedCommit, expectedReceiptIdentity) {
  assertExactKeys(value, ["sourceCommit", "buildReceiptIdentity", "files"], label)
  const sourceCommit = normalizeCommit(value.sourceCommit, `${label}.sourceCommit`)
  if (sourceCommit !== expectedCommit) fail(`${label} source commit does not match inventory sourceCommit`)
  const buildReceiptIdentity = requireDigest(value.buildReceiptIdentity, "sha256", `${label}.buildReceiptIdentity`)
  if (buildReceiptIdentity !== expectedReceiptIdentity) fail(`${label} build receipt identity does not match inventory buildReceipt`)
  return {
    sourceCommit,
    buildReceiptIdentity,
    files: normalizeNativePayload(value.files, `${label}.files`, { exact: true }),
  }
}

function validateNativePayloadByteClasses(value, sourceCommit, buildReceipt, tools) {
  assertExactKeys(value, ["byteClasses", "transitions", "unchanged"], "package inventory native payload")
  assertExactKeys(value.byteClasses, [PRE_BUNDLE_BYTE_CLASS, POST_BUNDLE_BYTE_CLASS], "package inventory native payload byteClasses")
  const preBundle = normalizeByteClass(
    value.byteClasses[PRE_BUNDLE_BYTE_CLASS],
    `package inventory native payload byteClasses.${PRE_BUNDLE_BYTE_CLASS}`,
    sourceCommit,
    buildReceipt.identitySha256,
  )
  const postBundle = normalizeByteClass(
    value.byteClasses[POST_BUNDLE_BYTE_CLASS],
    `package inventory native payload byteClasses.${POST_BUNDLE_BYTE_CLASS}`,
    sourceCommit,
    buildReceipt.identitySha256,
  )
  const transitions = requireArray(value.transitions, "package inventory native payload transitions")
  if (transitions.length !== 1) fail("package inventory native payload must contain exactly one transition")
  const transition = transitions[0]
  assertExactKeys(transition, ["path", "before", "after", "sourceCommit", "buildReceiptIdentity", "reason", "tool"], "package inventory native payload transition")
  if (transition.path !== NATIVE_MAIN_EXECUTABLE) fail(`package inventory native payload transition path must be ${NATIVE_MAIN_EXECUTABLE}`)
  assertExactKeys(transition.before, ["byteClass", "size", "sha256"], "package inventory native payload transition before")
  assertExactKeys(transition.after, ["byteClass", "size", "sha256"], "package inventory native payload transition after")
  if (transition.before.byteClass !== PRE_BUNDLE_BYTE_CLASS || transition.after.byteClass !== POST_BUNDLE_BYTE_CLASS) {
    fail("package inventory native payload transition byte classes are swapped or unsupported")
  }
  const transitionSourceCommit = normalizeCommit(transition.sourceCommit, "package inventory native payload transition sourceCommit")
  if (transitionSourceCommit !== sourceCommit) fail("package inventory native payload transition source commit does not match inventory sourceCommit")
  const transitionReceiptIdentity = requireDigest(transition.buildReceiptIdentity, "sha256", "package inventory native payload transition buildReceiptIdentity")
  if (transitionReceiptIdentity !== buildReceipt.identitySha256) fail("package inventory native payload transition build receipt identity does not match inventory buildReceipt")
  if (transition.reason !== TAURI_BUNDLE_TRANSITION_REASON) fail("package inventory native payload transition reason is unsupported")
  assertExactKeys(transition.tool, ["name", "version", "operation", "identitySha256"], "package inventory native payload transition tool")
  if (transition.tool.name !== TAURI_BUNDLE_TRANSITION_TOOL
    || transition.tool.operation !== TAURI_BUNDLE_TRANSITION_OPERATION) {
    fail("package inventory native payload transition tool is unsupported")
  }
  const tauriCli = requireString(transition.tool.version, "package inventory native payload transition tool.version")
  const tauriIdentitySha256 = requireDigest(
    transition.tool.identitySha256,
    "sha256",
    "package inventory native payload transition tool.identitySha256",
  )
  if (tauriCli !== tools.tauriCli.version
    || tauriIdentitySha256 !== digestBytes(canonicalBytes(tools.tauriCli), "sha256")) {
    fail("package inventory native payload transition tool identity does not match inventory tools")
  }
  const before = {
    byteClass: PRE_BUNDLE_BYTE_CLASS,
    size: requireInteger(transition.before.size, "package inventory native payload transition before.size"),
    sha256: requireDigest(transition.before.sha256, "sha256", "package inventory native payload transition before.sha256"),
  }
  const after = {
    byteClass: POST_BUNDLE_BYTE_CLASS,
    size: requireInteger(transition.after.size, "package inventory native payload transition after.size"),
    sha256: requireDigest(transition.after.sha256, "sha256", "package inventory native payload transition after.sha256"),
  }
  const expected = makeNativePayloadByteClasses({
    preBundleFiles: preBundle.files,
    postBundleFiles: postBundle.files,
    sourceCommit,
    buildReceipt,
    tools,
  })
  const normalized = {
    byteClasses: {
      [PRE_BUNDLE_BYTE_CLASS]: preBundle,
      [POST_BUNDLE_BYTE_CLASS]: postBundle,
    },
    transitions: [{
      path: NATIVE_MAIN_EXECUTABLE,
      before,
      after,
      sourceCommit: transitionSourceCommit,
      buildReceiptIdentity: transitionReceiptIdentity,
      reason: TAURI_BUNDLE_TRANSITION_REASON,
      tool: {
        name: TAURI_BUNDLE_TRANSITION_TOOL,
        version: tauriCli,
        operation: TAURI_BUNDLE_TRANSITION_OPERATION,
        identitySha256: tauriIdentitySha256,
      },
    }],
    unchanged: normalizeNativePayload(value.unchanged, "package inventory native payload unchanged", { exact: true }),
  }
  if (!isDeepStrictEqual(normalized, expected)) {
    fail("package inventory native payload transition or unchanged bindings do not match its byte classes")
  }
  return normalized
}

function makeInventory({ sourceCommit, buildReceipt, tools, nsisExtraction, installer, lockfiles, npmPackages, cargoPackages, nativePayload }) {
  return {
    schemaVersion: 2,
    sourceCommit,
    buildReceipt,
    tools,
    nsisExtraction,
    installer,
    lockfiles,
    npmPackages,
    cargoPackages,
    nativePayload,
  }
}

function validateInventory(value) {
  assertExactKeys(value, ["schemaVersion", "sourceCommit", "buildReceipt", "tools", "nsisExtraction", "installer", "lockfiles", "npmPackages", "cargoPackages", "nativePayload"], "package inventory evidence")
  if (value.schemaVersion !== 2) fail("package inventory evidence has unsupported schema version")
  const sourceCommit = normalizeCommit(value.sourceCommit, "package inventory sourceCommit")
  const buildReceipt = normalizeBuildReceiptBinding(value.buildReceipt, "package inventory buildReceipt", { exact: true })
  const tools = normalizeBuildToolIdentities(value.tools, "package inventory tools")
  const nsisExtraction = normalizeNsisExtractionDescriptor(value.nsisExtraction, "package inventory nsisExtraction", tools)
  const installer = normalizeInstaller(value.installer, "package inventory installer", { exact: true })
  if (Object.values(EVIDENCE_FILES).some((name) => name.toLowerCase() === installer.fileName.toLowerCase())) fail("installer file name collides with evidence")
  return makeInventory({
    sourceCommit,
    buildReceipt,
    tools,
    nsisExtraction,
    installer,
    lockfiles: normalizeLockfileEntries(value.lockfiles, "package inventory lockfiles", { exact: true }),
    npmPackages: validateNpmPackages(value.npmPackages, "package inventory npm packages", { exact: true }),
    cargoPackages: validateCargoPackages(value.cargoPackages, "package inventory Cargo packages", { exact: true, licenses: true }),
    nativePayload: validateNativePayloadByteClasses(value.nativePayload, sourceCommit, buildReceipt, tools),
  })
}

function validateLegacyInventory(value) {
  assertExactKeys(value, [
    "schemaVersion",
    "installer",
    "lockfiles",
    "npmPackages",
    "cargoPackages",
    "nativePayload",
  ], "legacy package inventory evidence")
  if (value.schemaVersion !== 1) fail("legacy package inventory evidence has unsupported schema version")
  return {
    schemaVersion: 1,
    installer: normalizeInstaller(value.installer, "legacy package inventory installer", { exact: true }),
    lockfiles: normalizeLockfileEntries(value.lockfiles, "legacy package inventory lockfiles", { exact: true }),
    npmPackages: validateNpmPackages(value.npmPackages, "legacy package inventory npm packages", { exact: true }),
    cargoPackages: validateCargoPackages(value.cargoPackages, "legacy package inventory Cargo packages", { exact: true, licenses: true }),
    nativePayload: normalizeNativePayload(value.nativePayload, "legacy package inventory native payload", { exact: true }),
  }
}

export async function migrateSupplyChainInventoryV1({
  legacyInventory,
  preBundleRoot,
  postBundleRoot,
  gitCommit,
  installer,
  buildReceipt,
  toolIdentities,
  nsisExtraction,
} = {}) {
  requireString(preBundleRoot, "schema-v1 migration pre_bundle root")
  requireString(postBundleRoot, "schema-v1 migration post_bundle root")
  await requireRealDirectory(preBundleRoot, "schema-v1 migration pre_bundle root")
  await requireRealDirectory(postBundleRoot, "schema-v1 migration post_bundle root")
  if (await realpath(preBundleRoot) === await realpath(postBundleRoot)) {
    fail("schema-v1 migration requires independent distinct pre_bundle and post_bundle roots")
  }
  const legacy = validateLegacyInventory(legacyInventory)
  const commit = normalizeCommit(gitCommit)
  const tools = normalizeBuildToolIdentities(toolIdentities, "schema-v1 migration tool identities")
  const normalizedExtraction = normalizeNsisExtractionDescriptor(
    nsisExtraction,
    "schema-v1 migration NSIS extraction descriptor",
    tools,
  )
  const preBundleFiles = await createNativePayloadInventory(preBundleRoot)
  const postBundleFiles = await createNativePayloadInventory(postBundleRoot)
  if (!isDeepStrictEqual(legacy.nativePayload, preBundleFiles)) {
    fail("legacy native payload does not match independently measured pre_bundle")
  }
  requireRecord(installer, "schema-v1 migration installer")
  const installerFileName = safeFileName(installer.fileName, "schema-v1 migration installer fileName")
  const installerBytes = await readRegularFile(requireString(installer.path, "schema-v1 migration installer path"), "schema-v1 migration installer")
  const measuredInstaller = {
    fileName: installerFileName,
    size: installerBytes.length,
    sha256: digestBytes(installerBytes, "sha256"),
    sha512: digestBytes(installerBytes, "sha512"),
  }
  if (!isDeepStrictEqual(legacy.installer, measuredInstaller)) {
    fail("legacy installer does not match independently measured installer")
  }
  requireRecord(buildReceipt, "schema-v1 migration build receipt")
  const receiptFileName = safeFileName(buildReceipt.fileName, "schema-v1 migration build receipt fileName")
  if (receiptFileName !== TAURI_BUILD_RECEIPT) fail(`schema-v1 migration build receipt fileName must be ${TAURI_BUILD_RECEIPT}`)
  const receiptBytes = await readRegularFile(
    requireString(buildReceipt.path, "schema-v1 migration build receipt path"),
    "schema-v1 migration build receipt",
  )
  const receiptValue = parseJsonText(
    decodeUtf8(receiptBytes, "schema-v1 migration build receipt"),
    "schema-v1 migration build receipt",
  )
  const normalizedReceipt = normalizeBuildReceiptIdentity(receiptValue, {
    expectedCommit: commit,
    installer: measuredInstaller,
    postBundleFiles,
    expectedTools: tools,
    expectedNsisExtraction: normalizedExtraction,
    label: "schema-v1 migration build receipt",
  })
  const nativePayload = makeNativePayloadByteClasses({
    preBundleFiles,
    postBundleFiles,
    sourceCommit: commit,
    buildReceipt: normalizedReceipt.binding,
    tools,
  })
  const migrated = makeInventory({
    sourceCommit: commit,
    buildReceipt: normalizedReceipt.binding,
    tools,
    nsisExtraction: normalizedExtraction,
    installer: measuredInstaller,
    lockfiles: legacy.lockfiles,
    npmPackages: legacy.npmPackages,
    cargoPackages: legacy.cargoPackages,
    nativePayload,
  })
  return validateInventory(migrated)
}

function makeLicenseManifest(inventory) {
  const postBundleFiles = inventory.nativePayload.byteClasses[POST_BUNDLE_BYTE_CLASS].files
  return {
    schemaVersion: 1,
    packages: [
      ...inventory.npmPackages.map((entry) => ({
        ecosystem: "npm",
        name: entry.name,
        version: entry.version,
        path: entry.path,
        license: entry.license,
      })),
      ...inventory.cargoPackages.map((entry) => ({
        ecosystem: "cargo",
        name: entry.name,
        version: entry.version,
        source: entry.source,
        license: entry.license,
      })),
    ],
    nativeFiles: postBundleFiles
      .filter((entry) => /^(?:LICENSE|COPYING|NOTICE)/iu.test(entry.path.split("/").at(-1)))
      .map((entry) => ({ path: entry.path, size: entry.size, sha256: entry.sha256 })),
  }
}

function npmBomRef(entry) {
  return `${npmPurl(entry)}?path=${encodeURIComponent(entry.path)}`
}

function npmPurl(entry) {
  const separator = entry.name.indexOf("/")
  const encodedName = separator > 0
    ? `${encodeURIComponent(entry.name.slice(0, separator))}/${encodeURIComponent(entry.name.slice(separator + 1))}`
    : encodeURIComponent(entry.name)
  return `pkg:npm/${encodedName}@${encodeURIComponent(entry.version)}`
}

function cargoBomRef(entry) {
  const source = entry.source === null ? "" : `?source=${encodeURIComponent(entry.source)}`
  return `pkg:cargo/${encodeURIComponent(entry.name)}@${encodeURIComponent(entry.version)}${source}`
}

function makeSbom(inventory) {
  const postBundleFiles = inventory.nativePayload.byteClasses[POST_BUNDLE_BYTE_CLASS].files
  const transition = inventory.nativePayload.transitions[0]
  const unchangedPaths = new Set(inventory.nativePayload.unchanged.map((entry) => entry.path))
  const npmComponents = inventory.npmPackages.map((entry) => ({
    type: "library",
    "bom-ref": npmBomRef(entry),
    name: entry.name,
    version: entry.version,
    purl: npmPurl(entry),
    licenses: [{ license: { name: entry.license } }],
    properties: [
      { name: "codevalanche:npm:path", value: entry.path },
      { name: "codevalanche:npm:dev", value: String(entry.dev) },
      { name: "codevalanche:npm:optional", value: String(entry.optional) },
      { name: "codevalanche:npm:peer", value: String(entry.peer) },
    ],
  }))
  const cargoComponents = inventory.cargoPackages.map((entry) => {
    const component = {
      type: "library",
      "bom-ref": cargoBomRef(entry),
      name: entry.name,
      version: entry.version,
      purl: `pkg:cargo/${encodeURIComponent(entry.name)}@${encodeURIComponent(entry.version)}`,
    }
    if (entry.checksum !== null) component.hashes = [{ alg: "SHA-256", content: entry.checksum }]
    component.licenses = [{ license: { name: entry.license } }]
    if (entry.source !== null) component.externalReferences = [{ type: "distribution", url: entry.source.replace(/^registry\+/u, "") }]
    if (entry.dependencies.length > 0) component.properties = entry.dependencies.map((dependency) => ({ name: "codevalanche:cargo:dependency", value: dependency }))
    return component
  })
  const nativeComponents = postBundleFiles.map((entry) => {
    const properties = [
      { name: "codevalanche:file:size", value: String(entry.size) },
      { name: "codevalanche:file:byte-class", value: POST_BUNDLE_BYTE_CLASS },
    ]
    if (entry.path === transition.path) {
      properties.push(
        { name: "codevalanche:transition:pre-bundle-sha256", value: transition.before.sha256 },
        { name: "codevalanche:transition:reason", value: transition.reason },
        { name: "codevalanche:transition:tool", value: `${transition.tool.name}@${transition.tool.version}` },
      )
    } else if (unchangedPaths.has(entry.path)) {
      properties.push({ name: "codevalanche:file:unchanged-from", value: PRE_BUNDLE_BYTE_CLASS })
    }
    return {
      type: "file",
      "bom-ref": `native:${encodeURIComponent(entry.path)}`,
      name: entry.path,
      hashes: [{ alg: "SHA-256", content: entry.sha256 }],
      properties,
    }
  })
  const cargoDependencies = inventory.cargoPackages.map((entry) => {
    const dependsOn = []
    for (const dependency of entry.dependencies) {
      const match = /^([^\s]+)(?:\s+([^\s]+))?(?:\s+\((.+)\))?$/u.exec(dependency)
      if (!match) continue
      const candidates = inventory.cargoPackages.filter((candidate) => candidate.name === match[1]
        && (match[2] === undefined || candidate.version === match[2])
        && (match[3] === undefined || candidate.source === match[3]))
      if (candidates.length === 1) dependsOn.push(cargoBomRef(candidates[0]))
    }
    return { ref: cargoBomRef(entry), dependsOn: [...new Set(dependsOn)].sort(compareOrdinal) }
  })
  return {
    $schema: "https://cyclonedx.org/schema/bom-1.6.schema.json",
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    version: 1,
    metadata: {
      component: {
        type: "application",
        name: inventory.installer.fileName,
        hashes: [
          { alg: "SHA-256", content: inventory.installer.sha256 },
          { alg: "SHA-512", content: inventory.installer.sha512 },
        ],
        properties: [
          { name: "codevalanche:source:git-commit", value: inventory.sourceCommit },
          { name: "codevalanche:build-receipt:identity-sha256", value: inventory.buildReceipt.identitySha256 },
          { name: "codevalanche:build-tool:tauri-cli-sha256", value: digestBytes(canonicalBytes(inventory.tools.tauriCli), "sha256") },
          { name: "codevalanche:build-tool:seven-zip-sha256", value: digestBytes(canonicalBytes(inventory.tools.sevenZip), "sha256") },
          { name: "codevalanche:nsis-archive:entry-count", value: String(inventory.nsisExtraction.archive.entryCount) },
          { name: "codevalanche:nsis-archive:total-uncompressed-bytes", value: String(inventory.nsisExtraction.archive.totalUncompressedBytes) },
        ],
      },
    },
    components: [...npmComponents, ...cargoComponents, ...nativeComponents].sort((left, right) => compareOrdinal(left["bom-ref"], right["bom-ref"])),
    dependencies: cargoDependencies.sort((left, right) => compareOrdinal(left.ref, right.ref)),
  }
}

function canonicalBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8")
}

function evidenceSubjects(inventory, evidenceBytes) {
  const subjects = [{
    name: inventory.installer.fileName,
    digest: { sha256: inventory.installer.sha256, sha512: inventory.installer.sha512 },
  }]
  for (const name of [EVIDENCE_FILES.inventory, EVIDENCE_FILES.licenses, EVIDENCE_FILES.sbom]) {
    subjects.push({ name, digest: { sha256: digestBytes(evidenceBytes[name], "sha256") } })
  }
  return subjects.sort((left, right) => compareOrdinal(left.name, right.name))
}

function makeProvenance(commit, inventory, evidenceBytes) {
  return {
    _type: "https://in-toto.io/Statement/v1",
    subject: evidenceSubjects(inventory, evidenceBytes),
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {
      buildDefinition: {
        buildType: "https://codevalanche.dev/build-types/desktop-release/v1",
        externalParameters: {
          gitCommit: commit,
          installerFileName: inventory.installer.fileName,
        },
        internalParameters: {
          buildReceipt: inventory.buildReceipt,
          tools: inventory.tools,
          nsisExtraction: inventory.nsisExtraction,
          nativePayloadByteClasses: [PRE_BUNDLE_BYTE_CLASS, POST_BUNDLE_BYTE_CLASS],
          nativePayloadTransitions: inventory.nativePayload.transitions,
        },
        resolvedDependencies: [
          { uri: "git+https://github.com/Radovar-com/Codevalanche.git", digest: { gitCommit: commit } },
          {
            uri: `codevalanche:tauri-build-receipt-identity/${inventory.buildReceipt.fileName}`,
            digest: { sha256: inventory.buildReceipt.identitySha256 },
          },
          ...inventory.lockfiles.map((entry) => ({ uri: `file:${entry.path}`, digest: { sha256: entry.sha256 } })),
        ],
      },
      runDetails: {
        builder: { id: "https://github.com/Radovar-com/Codevalanche" },
        metadata: {},
      },
    },
  }
}

export async function buildSupplyChainDocuments(input) {
  requireRecord(input, "supply-chain input")
  const commit = normalizeCommit(input.gitCommit)
  requireRecord(input.installer, "installer input")
  const installerFileName = safeFileName(input.installer.fileName, "installer fileName")
  if (Object.values(EVIDENCE_FILES).some((name) => name.toLowerCase() === installerFileName.toLowerCase())) fail("installer file name collides with evidence")
  const installerBytes = await readRegularFile(requireString(input.installer.path, "installer path"), "installer")
  const installer = {
    fileName: installerFileName,
    size: installerBytes.length,
    sha256: digestBytes(installerBytes, "sha256"),
    sha512: digestBytes(installerBytes, "sha512"),
  }
  const lockfileInputs = requireArray(input.lockfiles, "lockfiles").map((entry, index) => {
    requireRecord(entry, `lockfiles[${index}]`)
    return {
      path: requireString(entry.path, `lockfiles[${index}].path`),
      fileName: safeRelativeSlashPath(entry.fileName, `lockfiles[${index}].fileName`),
    }
  })
  assertNoCaseCollisions(lockfileInputs.map((entry) => entry.fileName), "lockfiles")
  lockfileInputs.sort((left, right) => compareOrdinal(left.fileName, right.fileName))
  const lockfiles = []
  for (const entry of lockfileInputs) {
    const bytes = await readRegularFile(entry.path, `lockfile ${entry.fileName}`)
    lockfiles.push({ path: entry.fileName, sha256: digestBytes(bytes, "sha256") })
  }
  requireRecord(input.nativePayload, "native payload")
  assertExactKeys(input.nativePayload, [PRE_BUNDLE_BYTE_CLASS, POST_BUNDLE_BYTE_CLASS], "native payload")
  const preBundleFiles = normalizeNativePayload(input.nativePayload[PRE_BUNDLE_BYTE_CLASS], PRE_BUNDLE_BYTE_CLASS)
  const postBundleFiles = normalizeNativePayload(input.nativePayload[POST_BUNDLE_BYTE_CLASS], POST_BUNDLE_BYTE_CLASS)
  const tools = normalizeBuildToolIdentities(input.toolIdentities, "build tool identities")
  const nsisExtraction = normalizeNsisExtractionDescriptor(input.nsisExtraction, "NSIS extraction descriptor", tools)
  requireRecord(input.buildReceipt, "build receipt input")
  const buildReceiptFileName = safeFileName(input.buildReceipt.fileName, "build receipt fileName")
  if (buildReceiptFileName !== TAURI_BUILD_RECEIPT) fail(`build receipt fileName must be ${TAURI_BUILD_RECEIPT}`)
  const buildReceiptBytes = await readRegularFile(requireString(input.buildReceipt.path, "build receipt path"), "Tauri build receipt")
  const buildReceiptValue = parseJsonText(decodeUtf8(buildReceiptBytes, "Tauri build receipt"), "Tauri build receipt")
  const normalizedReceipt = normalizeBuildReceiptIdentity(buildReceiptValue, {
    expectedCommit: commit,
    installer,
    postBundleFiles,
    expectedTools: tools,
    expectedNsisExtraction: nsisExtraction,
  })
  const nativePayload = makeNativePayloadByteClasses({
    preBundleFiles,
    postBundleFiles,
    sourceCommit: commit,
    buildReceipt: normalizedReceipt.binding,
    tools,
  })
  const inventory = makeInventory({
    sourceCommit: commit,
    buildReceipt: normalizedReceipt.binding,
    tools,
    nsisExtraction,
    installer,
    lockfiles,
    npmPackages: validateNpmPackages(input.npmPackages, "npm packages"),
    cargoPackages: validateCargoPackages(input.cargoPackages, "Cargo packages", { licenses: true }),
    nativePayload,
  })
  const files = {}
  files[EVIDENCE_FILES.inventory] = canonicalBytes(inventory)
  files[EVIDENCE_FILES.licenses] = canonicalBytes(makeLicenseManifest(inventory))
  files[EVIDENCE_FILES.sbom] = canonicalBytes(makeSbom(inventory))
  files[EVIDENCE_FILES.provenance] = canonicalBytes(makeProvenance(commit, inventory, files))
  return { files }
}

const SPAWN_MAX_BUFFER = 16 * 1024 * 1024
const GIT_TIMEOUT_MS = 30_000
const CARGO_METADATA_TIMEOUT_MS = 120_000

function decodeUtf8(bytes, label) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    fail(`${label} is not valid UTF-8`)
  }
}

function parseJsonText(text, label) {
  try {
    return JSON.parse(text)
  } catch {
    fail(`${label} contains malformed JSON`)
  }
}

function runSpawnSyncChecked(spawnSyncImpl, command, args, options, label) {
  let result
  try {
    result = spawnSyncImpl(command, args, options)
  } catch (error) {
    fail(`${label} could not start: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(result)) fail(`${label} returned no process result`)
  if (result.error) fail(`${label} failed to spawn: ${result.error.message ?? String(result.error)}`)
  if (result.signal !== null && result.signal !== undefined) fail(`${label} was terminated by signal ${result.signal}`)
  if (result.status !== 0) {
    const detail = typeof result.stderr === "string" ? result.stderr.trim().slice(0, 1_000) : ""
    fail(`${label} exited with status ${String(result.status)}${detail === "" ? "" : `: ${detail}`}`)
  }
  if (typeof result.stdout !== "string") fail(`${label} returned malformed stdout`)
  return result.stdout
}

async function readContainedRegularFile(canonicalRoot, filePath, label) {
  let canonicalBefore
  try {
    canonicalBefore = await realpath(filePath)
  } catch (error) {
    if (error?.code === "ENOENT") fail(`missing ${label}`)
    throw error
  }
  assertContainedRealPath(canonicalRoot, canonicalBefore, label)
  const expectedInfo = await lstat(filePath, { bigint: true })
  const bytes = await readRegularFile(filePath, label, expectedInfo)
  const canonicalAfter = await realpath(filePath)
  if (canonicalAfter !== canonicalBefore) fail(`${label} changed while it was being read`)
  assertContainedRealPath(canonicalRoot, canonicalAfter, label)
  return bytes
}

function cargoIdentity(entry) {
  return `${entry.name}\0${entry.version}\0${entry.source ?? ""}`
}

function mergeCargoPackageOccurrence(byIdentity, candidate, label) {
  const identity = cargoIdentity(candidate)
  const existing = byIdentity.get(identity)
  if (!existing) {
    byIdentity.set(identity, { ...candidate, dependencies: [...candidate.dependencies].sort(compareOrdinal) })
    return
  }
  const { dependencies: existingDependencies, ...existingFields } = existing
  const { dependencies: candidateDependencies, ...candidateFields } = candidate
  if (!isDeepStrictEqual(existingFields, candidateFields)) {
    fail(`${label} has conflicting non-dependency fields for ${candidate.name}@${candidate.version}`)
  }
  existing.dependencies = [...new Set([...existingDependencies, ...candidateDependencies])].sort(compareOrdinal)
}

function discoverTrackedCargoLockPaths(spawnSyncImpl, repoRoot) {
  const trackedOutput = runSpawnSyncChecked(
    spawnSyncImpl,
    "git",
    ["-C", repoRoot, "ls-files", "--", "*Cargo.lock"],
    {
      cwd: repoRoot,
      shell: false,
      encoding: "utf8",
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: SPAWN_MAX_BUFFER,
    },
    "tracked Cargo.lock discovery",
  )
  // Only a file named exactly Cargo.lock is a workspace lockfile (as in the notices generator):
  // an audit copy such as audit/ASTRA-121/review/dependency-parity/before-Cargo.lock has no manifest.
  const cargoLockPaths = trackedOutput.split(/\r?\n/u)
    .filter((entry) => entry === "Cargo.lock" || entry.endsWith("/Cargo.lock"))
  if (cargoLockPaths.length === 0) fail("tracked Cargo.lock discovery found zero Cargo lockfiles")
  for (const [index, lockPath] of cargoLockPaths.entries()) {
    safeRelativeSlashPath(lockPath, `tracked Cargo path ${index + 1}`)
    if (!lockPath.endsWith("Cargo.lock")) fail(`tracked Cargo path is not a *Cargo.lock file: ${lockPath}`)
  }
  assertNoCaseCollisions(cargoLockPaths, "tracked Cargo paths")
  return cargoLockPaths.sort(compareOrdinal)
}

function parseCargoMetadata(stdout, label) {
  const metadata = parseJsonText(stdout, label)
  requireRecord(metadata, label)
  const packages = requireArray(metadata.packages, `${label}.packages`)
  const byIdentity = new Map()
  for (const [index, value] of packages.entries()) {
    const packageLabel = `${label}.packages[${index}]`
    requireRecord(value, packageLabel)
    for (const field of ["name", "version", "source", "license", "license_file", "manifest_path"]) {
      if (!own(value, field)) fail(`${packageLabel} is missing ${field}`)
    }
    const source = value.source === null ? null : requireString(value.source, `${packageLabel}.source`)
    if (source !== null && containsLocalPathReference(source)) fail(`${packageLabel}.source contains a local path`)
    const license = value.license === null
      ? null
      : requireString(value.license, `${packageLabel}.license`).trim()
    if (value.license_file !== null) requireString(value.license_file, `${packageLabel}.license_file`)
    requireString(value.manifest_path, `${packageLabel}.manifest_path`)
    const normalized = {
      name: requireString(value.name, `${packageLabel}.name`),
      version: requireString(value.version, `${packageLabel}.version`),
      source,
      license: license === "" ? null : license,
    }
    const identity = cargoIdentity(normalized)
    if (byIdentity.has(identity)) fail(`${label} contains duplicate Cargo package identity ${normalized.name}@${normalized.version}`)
    byIdentity.set(identity, normalized)
  }
  return byIdentity
}

async function writeEvidenceFile(filePath, bytes, label) {
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0)
  const handle = await open(filePath, flags, 0o600)
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile()) fail(`${label} must be a regular file`)
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function assertStableDirectory(directoryPath, expectedInfo, expectedCanonicalPath, label) {
  const currentInfo = await lstat(directoryPath, { bigint: true })
  if (currentInfo.isSymbolicLink() || !currentInfo.isDirectory()
    || !sameFileIdentity(expectedInfo, currentInfo)
    || await realpath(directoryPath) !== expectedCanonicalPath) {
    fail(`${label} changed during evidence generation`)
  }
}

export async function writeCodevalancheDesktopSupplyChainEvidence({
  repoRoot,
  distDir,
  preBundleRoot,
  postBundleRoot,
  gitCommit,
  installerPath,
  installerFileName,
  toolIdentities,
  nsisExtraction,
  buildReceiptPath = path.join(distDir, TAURI_BUILD_RECEIPT),
  spawnSyncImpl = spawnSync,
}) {
  requireString(repoRoot, "repository root")
  requireString(distDir, "distribution directory")
  requireString(preBundleRoot, "pre_bundle native root")
  requireString(postBundleRoot, "post_bundle native root")
  requireString(installerPath, "installer path")
  requireString(buildReceiptPath, "Tauri build receipt path")
  const commit = normalizeCommit(gitCommit)
  const safeInstallerFileName = safeFileName(installerFileName, "installer fileName")
  if (path.basename(installerPath) !== safeInstallerFileName) fail("installer path does not match installer fileName")
  if (typeof spawnSyncImpl !== "function") fail("spawnSyncImpl must be a function")

  await requireRealDirectory(repoRoot, "repository root")
  await requireRealDirectory(distDir, "distribution directory")
  const canonicalRepoRoot = await realpath(repoRoot)
  const canonicalDistDir = await realpath(distDir)
  const expectedRepoInfo = await lstat(repoRoot, { bigint: true })
  const expectedDistInfo = await lstat(distDir, { bigint: true })
  const canonicalInstaller = await realpath(installerPath)
  assertContainedRealPath(canonicalDistDir, canonicalInstaller, "installer path")
  const canonicalBuildReceipt = await realpath(buildReceiptPath)
  assertContainedRealPath(canonicalDistDir, canonicalBuildReceipt, "Tauri build receipt path")
  const buildReceiptBytes = await readRegularFile(buildReceiptPath, "Tauri build receipt")
  const buildReceiptValue = parseJsonText(decodeUtf8(buildReceiptBytes, "Tauri build receipt"), "Tauri build receipt")
  requireRecord(buildReceiptValue, "Tauri build receipt")
  const receiptUnpackedRoot = requireString(buildReceiptValue.unpackedRoot, "Tauri build receipt unpackedRoot")
  if (!path.isAbsolute(receiptUnpackedRoot) || path.resolve(receiptUnpackedRoot) !== path.resolve(postBundleRoot)) {
    fail("Tauri build receipt unpackedRoot does not identify post_bundle native root")
  }

  const packageLockPath = path.join(repoRoot, "package-lock.json")
  await assertStableDirectory(repoRoot, expectedRepoInfo, canonicalRepoRoot, "repository root")
  const packageLockBytes = await readContainedRegularFile(canonicalRepoRoot, packageLockPath, "root package-lock.json")
  const packageLock = parseJsonText(decodeUtf8(packageLockBytes, "root package-lock.json"), "root package-lock.json")
  const npmPackages = createNpmPackageInventory(packageLock, "package-lock.json")

  const cargoLockPaths = discoverTrackedCargoLockPaths(spawnSyncImpl, repoRoot)
  await assertStableDirectory(repoRoot, expectedRepoInfo, canonicalRepoRoot, "repository root")

  const cargoCommand = process.env.CODEVALANCHE_RUST_CARGO || "cargo"
  const cargoByIdentity = new Map()
  const cargoLockInputs = []
  for (const lockRelativePath of cargoLockPaths) {
    await assertStableDirectory(repoRoot, expectedRepoInfo, canonicalRepoRoot, "repository root")
    const lockPath = path.join(repoRoot, ...lockRelativePath.split("/"))
    const lockBytes = await readContainedRegularFile(canonicalRepoRoot, lockPath, `Cargo lockfile ${lockRelativePath}`)
    const manifestPath = path.join(path.dirname(lockPath), "Cargo.toml")
    await readContainedRegularFile(canonicalRepoRoot, manifestPath, `adjacent Cargo.toml for ${lockRelativePath}`)
    const lockPackages = parseCargoLockPackages(decodeUtf8(lockBytes, `Cargo lockfile ${lockRelativePath}`), lockRelativePath)
    const metadataOutput = runSpawnSyncChecked(
      spawnSyncImpl,
      cargoCommand,
      ["metadata", "--format-version", "1", "--locked", "--all-features", "--manifest-path", manifestPath],
      {
        cwd: repoRoot,
        env: rustEnvironment(),
        shell: false,
        encoding: "utf8",
        windowsHide: true,
        timeout: CARGO_METADATA_TIMEOUT_MS,
        maxBuffer: SPAWN_MAX_BUFFER,
      },
      `Cargo metadata for ${lockRelativePath}`,
    )
    const metadataByIdentity = parseCargoMetadata(metadataOutput, `Cargo metadata for ${lockRelativePath}`)
    await assertStableDirectory(repoRoot, expectedRepoInfo, canonicalRepoRoot, "repository root")
    for (const lockPackage of lockPackages) {
      const identity = cargoIdentity(lockPackage)
      const metadataPackage = metadataByIdentity.get(identity)
      if (!metadataPackage && lockPackage.source !== null) {
        fail(`external Cargo license metadata is missing exact package ${lockPackage.name}@${lockPackage.version} for ${lockRelativePath}`)
      }
      const license = metadataPackage?.license
        ?? (lockPackage.source === null ? "LicenseRef-Codevalanche-Proprietary" : null)
      if (license === null) fail(`external Cargo package ${lockPackage.name}@${lockPackage.version} is missing license metadata`)
      const enriched = { ...lockPackage, license }
      mergeCargoPackageOccurrence(cargoByIdentity, enriched, "Cargo lockfiles")
    }
    cargoLockInputs.push({ path: lockPath, fileName: lockRelativePath })
  }
  const cargoPackages = sortCargoPackages([...cargoByIdentity.values()])
  await assertStableDirectory(repoRoot, expectedRepoInfo, canonicalRepoRoot, "repository root")
  const preBundleFiles = await createNativePayloadInventory(preBundleRoot)
  const postBundleFiles = await createNativePayloadInventory(postBundleRoot)
  const documents = await buildSupplyChainDocuments({
    gitCommit: commit,
    toolIdentities,
    nsisExtraction,
    buildReceipt: { path: buildReceiptPath, fileName: TAURI_BUILD_RECEIPT },
    installer: { path: installerPath, fileName: safeInstallerFileName },
    lockfiles: [{ path: packageLockPath, fileName: "package-lock.json" }, ...cargoLockInputs],
    npmPackages,
    cargoPackages,
    nativePayload: {
      [PRE_BUNDLE_BYTE_CLASS]: preBundleFiles,
      [POST_BUNDLE_BYTE_CLASS]: postBundleFiles,
    },
  })
  for (const fileName of Object.values(EVIDENCE_FILES)) {
    await assertStableDirectory(distDir, expectedDistInfo, canonicalDistDir, "distribution directory")
    await writeEvidenceFile(path.join(distDir, fileName), documents.files[fileName], `evidence output ${fileName}`)
  }
  await assertStableDirectory(distDir, expectedDistInfo, canonicalDistDir, "distribution directory")
  await verifySupplyChainEvidence({
    distDir,
    unpackedRoot: postBundleRoot,
    expectedCommit: commit,
    repoRoot,
    expectedCargoLockPaths: cargoLockPaths,
    buildReceiptPath,
  })
  return {
    npmPackageCount: npmPackages.length,
    cargoPackageCount: cargoPackages.length,
    nativeFileCount: postBundleFiles.length,
  }
}

function parseCanonicalJson(bytes, fileName) {
  let value
  try {
    value = JSON.parse(bytes.toString("utf8"))
  } catch {
    fail(`${fileName} evidence contains malformed JSON`)
  }
  if (!bytes.equals(canonicalBytes(value))) fail(`${fileName} evidence is not canonical JSON with a final newline`)
  return value
}

function assertCanonicalDerived(actual, expected, fileName) {
  if (!isDeepStrictEqual(actual, expected)) fail(`${fileName} evidence does not match the package inventory`)
}

async function verifyLockfileInventories({ repoRoot, inventory, expectedCargoLockPaths }) {
  requireString(repoRoot, "repository root")
  await requireRealDirectory(repoRoot, "repository root")
  const canonicalRepoRoot = await realpath(repoRoot)
  const expectedRepoInfo = await lstat(repoRoot, { bigint: true })
  const packageLockEntries = inventory.lockfiles.filter((entry) => entry.path === "package-lock.json")
  if (packageLockEntries.length !== 1) fail("package inventory must bind exactly one root package-lock.json")
  const cargoLockEntries = inventory.lockfiles.filter((entry) => entry.path !== "package-lock.json")
  for (const entry of cargoLockEntries) {
    if (!entry.path.endsWith("Cargo.lock")) fail(`package inventory contains an unsupported lockfile path: ${entry.path}`)
  }
  const inventoryCargoLockPaths = cargoLockEntries.map((entry) => entry.path)
  if (expectedCargoLockPaths !== undefined) {
    const expected = requireArray(expectedCargoLockPaths, "expected Cargo lock paths")
      .map((entry, index) => safeRelativeSlashPath(entry, `expected Cargo lock path ${index + 1}`))
    for (const entry of expected) {
      if (!entry.endsWith("Cargo.lock")) fail(`expected Cargo lock path is not a *Cargo.lock file: ${entry}`)
    }
    assertNoCaseCollisions(expected, "expected Cargo lock paths")
    expected.sort(compareOrdinal)
    if (!isDeepStrictEqual(expected, inventoryCargoLockPaths)) fail("tracked Cargo lock path set drifted from package inventory")
  }

  const lockBytesByPath = new Map()
  for (const lockEntry of inventory.lockfiles) {
    await assertStableDirectory(repoRoot, expectedRepoInfo, canonicalRepoRoot, "repository root")
    const lockPath = path.join(repoRoot, ...lockEntry.path.split("/"))
    const bytes = await readContainedRegularFile(canonicalRepoRoot, lockPath, `lockfile ${lockEntry.path}`)
    if (digestBytes(bytes, "sha256") !== lockEntry.sha256) fail(`lockfile digest mismatch: ${lockEntry.path}`)
    lockBytesByPath.set(lockEntry.path, bytes)
  }
  await assertStableDirectory(repoRoot, expectedRepoInfo, canonicalRepoRoot, "repository root")

  const packageLockBytes = lockBytesByPath.get("package-lock.json")
  const packageLock = parseJsonText(
    decodeUtf8(packageLockBytes, "root package-lock.json"),
    "root package-lock.json",
  )
  const actualNpmPackages = createNpmPackageInventory(packageLock, "package-lock.json")
  if (!isDeepStrictEqual(actualNpmPackages, inventory.npmPackages)) {
    fail("npm package inventory does not match root package-lock.json")
  }

  const cargoByIdentity = new Map()
  for (const lockEntry of cargoLockEntries) {
    const packages = parseCargoLockPackages(
      decodeUtf8(lockBytesByPath.get(lockEntry.path), `Cargo lockfile ${lockEntry.path}`),
      lockEntry.path,
    )
    for (const cargoPackage of packages) mergeCargoPackageOccurrence(cargoByIdentity, cargoPackage, "Cargo lockfiles")
  }
  const actualCargoPackages = sortCargoPackages([...cargoByIdentity.values()])
  const inventoryCargoPackages = inventory.cargoPackages.map(({ license: _license, ...entry }) => entry)
  if (!isDeepStrictEqual(actualCargoPackages, inventoryCargoPackages)) {
    fail("Cargo package inventory does not match the bound Cargo lockfiles")
  }
}

export async function verifySupplyChainEvidence({
  distDir,
  unpackedRoot,
  expectedCommit,
  repoRoot: suppliedRepoRoot,
  expectedCargoLockPaths,
  buildReceiptPath = path.join(distDir, TAURI_BUILD_RECEIPT),
  extractInstaller = false,
  extractPayloadImpl = openCodevalancheDesktopNsisPayloadExtraction,
  measureTauriCliIdentityImpl = measureCodevalancheTauriCliIdentity,
  inspectPostBundle,
}) {
  requireString(distDir, "distribution directory")
  requireBoolean(extractInstaller, "extractInstaller")
  if (extractInstaller) {
    if (unpackedRoot !== undefined && unpackedRoot !== null) fail("unpackedRoot conflicts with extractInstaller")
    if (typeof extractPayloadImpl !== "function") fail("extractPayloadImpl must be a function")
  } else requireString(unpackedRoot, "unpacked native root")
  const repoRoot = suppliedRepoRoot ?? path.dirname(path.resolve(distDir))
  const commit = normalizeCommit(expectedCommit, "expected commit")
  await requireRealDirectory(distDir, "distribution directory")
  const evidenceBytes = {}
  for (const fileName of Object.values(EVIDENCE_FILES)) {
    evidenceBytes[fileName] = await readRegularFile(path.join(distDir, fileName), `evidence file ${fileName}`)
  }
  const inventoryValue = parseCanonicalJson(evidenceBytes[EVIDENCE_FILES.inventory], EVIDENCE_FILES.inventory)
  const inventory = validateInventory(inventoryValue)
  if (!isDeepStrictEqual(inventoryValue, inventory)) fail("package inventory evidence is not normalized and sorted")
  if (inventory.sourceCommit !== commit) fail("package inventory source commit does not match expected commit")
  if (typeof measureTauriCliIdentityImpl !== "function") fail("measureTauriCliIdentityImpl must be a function")
  let measuredTauriCli
  try {
    measuredTauriCli = measureTauriCliIdentityImpl({
      repoRoot,
      expectedIdentity: inventory.tools.tauriCli,
    })
  } catch (error) {
    fail(`Tauri CLI identity verification failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isDeepStrictEqual(measuredTauriCli?.identity, inventory.tools.tauriCli)) {
    fail("Tauri CLI identity does not match package inventory tools")
  }
  await verifyLockfileInventories({ repoRoot, inventory, expectedCargoLockPaths })
  const licenseValue = parseCanonicalJson(evidenceBytes[EVIDENCE_FILES.licenses], EVIDENCE_FILES.licenses)
  assertCanonicalDerived(licenseValue, makeLicenseManifest(inventory), EVIDENCE_FILES.licenses)
  const sbomValue = parseCanonicalJson(evidenceBytes[EVIDENCE_FILES.sbom], EVIDENCE_FILES.sbom)
  assertCanonicalDerived(sbomValue, makeSbom(inventory), EVIDENCE_FILES.sbom)
  const provenanceValue = parseCanonicalJson(evidenceBytes[EVIDENCE_FILES.provenance], EVIDENCE_FILES.provenance)
  assertCanonicalDerived(provenanceValue, makeProvenance(commit, inventory, evidenceBytes), EVIDENCE_FILES.provenance)

  const installerPath = path.join(distDir, inventory.installer.fileName)
  const installerBytes = await readRegularFile(installerPath, `installer ${inventory.installer.fileName}`)
  const actualInstaller = {
    fileName: inventory.installer.fileName,
    size: installerBytes.length,
    sha256: digestBytes(installerBytes, "sha256"),
    sha512: digestBytes(installerBytes, "sha512"),
  }
  if (!isDeepStrictEqual(actualInstaller, inventory.installer)) fail("installer size or digest mismatch")
  const postBundleFiles = inventory.nativePayload.byteClasses[POST_BUNDLE_BYTE_CLASS].files
  const buildReceiptBytes = await readRegularFile(buildReceiptPath, `Tauri build receipt ${TAURI_BUILD_RECEIPT}`)
  const buildReceiptValue = parseJsonText(decodeUtf8(buildReceiptBytes, "Tauri build receipt"), "Tauri build receipt")
  const normalizedReceipt = normalizeBuildReceiptIdentity(buildReceiptValue, {
    expectedCommit: commit,
    installer: actualInstaller,
    postBundleFiles,
    expectedTools: inventory.tools,
    expectedNsisExtraction: inventory.nsisExtraction,
  })
  if (!isDeepStrictEqual(normalizedReceipt.binding, inventory.buildReceipt)) {
    fail("Tauri build receipt identity does not match package inventory")
  }
  if (inventory.nativePayload.transitions[0].tool.version !== normalizedReceipt.identity.tauriCli) {
    fail("native payload transition tool version does not match Tauri build receipt identity")
  }
  let extraction = null
  try {
    let measuredRoot = unpackedRoot
    if (extractInstaller) {
      extraction = extractPayloadImpl({
        installerPath,
        stageParent: process.env.CODEVALANCHE_DESKTOP_TAURI_STAGE_DIR
          || process.env.CODEVALANCHE_DESKTOP_TAURI_UNPACKED_ROOT,
        expectedToolIdentity: inventory.tools.sevenZip,
      })
      if (!isRecord(extraction)
        || typeof extraction.cleanup !== "function"
        || !isRecord(extraction.descriptor)
        || !isDeepStrictEqual(extraction.descriptor, inventory.nsisExtraction)) {
        fail("NSIS extraction descriptor does not match package inventory")
      }
      measuredRoot = extraction.payloadRoot
    }
    requireString(measuredRoot, "measured post_bundle native root")
    const actualNativePayload = await createNativePayloadInventory(measuredRoot)
    if (!isDeepStrictEqual(actualNativePayload, postBundleFiles)) fail("post_bundle native payload set, size, or digest mismatch")
    const inspection = typeof inspectPostBundle === "function"
      ? await inspectPostBundle(measuredRoot)
      : null
    return {
      schema: "codevalanche.desktop.supply-chain-verification@1",
      sourceCommit: commit,
      installer: actualInstaller,
      buildReceipt: inventory.buildReceipt,
      tools: inventory.tools,
      postBundle: {
        fileCount: postBundleFiles.length,
        totalBytes: postBundleFiles.reduce((total, entry) => total + entry.size, 0),
      },
      extraction: extraction?.descriptor ?? null,
      inspection,
    }
  } finally {
    extraction?.cleanup()
  }
}

function parseVerifyCliArguments(args) {
  if (args[0] !== "--verify") fail("usage: codevalanche-desktop-supply-chain-evidence.mjs --verify [--dist PATH --unpacked PATH --commit SHA]")
  if (args.length === 1) return null
  const names = new Map([
    ["--dist", "distDir"],
    ["--unpacked", "unpackedRoot"],
    ["--commit", "expectedCommit"],
  ])
  const parsed = {}
  for (let index = 1; index < args.length; index += 2) {
    const option = args[index]
    const field = names.get(option)
    if (!field) fail(`unknown verifier argument: ${String(option)}`)
    if (own(parsed, field)) fail(`duplicate verifier argument: ${option}`)
    const value = args[index + 1]
    if (value === undefined || value.startsWith("--")) fail(`missing value for verifier argument: ${option}`)
    parsed[field] = value
  }
  for (const [option, field] of names) {
    if (!own(parsed, field)) fail(`missing required verifier argument: ${option}`)
  }
  return parsed
}

async function resolveCiVerifierInput() {
  const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
  const distDir = path.join(repoRoot, "dist-tauri")
  const receiptPath = path.join(distDir, TAURI_BUILD_RECEIPT)
  const receiptBytes = await readRegularFile(receiptPath, `Tauri build receipt ${TAURI_BUILD_RECEIPT}`)
  const receipt = parseJsonText(decodeUtf8(receiptBytes, "Tauri build receipt"), "Tauri build receipt")
  requireRecord(receipt, "Tauri build receipt")
  if (receipt.schema !== TAURI_BUILD_RECEIPT_SCHEMA) fail("Tauri build receipt has an unsupported schema")
  if (receipt.releaseBindable !== true) fail("Tauri build receipt is not release-bindable")
  const receiptUnpackedRoot = requireString(receipt.unpackedRoot, "Tauri build receipt unpackedRoot")
  if (!path.isAbsolute(receiptUnpackedRoot)) fail("Tauri build receipt unpackedRoot must be absolute")
  const receiptInstaller = requireRecord(receipt.installer, "Tauri build receipt installer")
  safeFileName(receiptInstaller.fileName, "Tauri build receipt installer fileName")
  const receiptCommit = normalizeCommit(receipt.commit, "Tauri build receipt commit")
  const headOutput = runSpawnSyncChecked(
    spawnSync,
    "git",
    ["-C", repoRoot, "rev-parse", "HEAD"],
    {
      cwd: repoRoot,
      shell: false,
      encoding: "utf8",
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: SPAWN_MAX_BUFFER,
    },
    "git commit discovery",
  )
  const expectedCommit = normalizeCommit(headOutput.trim(), "git HEAD commit")
  if (receiptCommit !== expectedCommit) fail("Tauri build receipt commit does not match git HEAD")
  const expectedCargoLockPaths = discoverTrackedCargoLockPaths(spawnSync, repoRoot)
  return {
    distDir,
    expectedCommit,
    repoRoot,
    expectedCargoLockPaths,
    buildReceiptPath: receiptPath,
    extractInstaller: true,
  }
}

async function runVerifierCli(args) {
  const explicit = parseVerifyCliArguments(args)
  const input = explicit ?? await resolveCiVerifierInput()
  await verifySupplyChainEvidence(input)
  process.stdout.write(`[supply-chain] verified evidence for ${normalizeCommit(input.expectedCommit)}\n`)
}

async function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return await realpath(process.argv[1]) === await realpath(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (await isMainModule()) {
  try {
    await runVerifierCli(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`[supply-chain] ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
