import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"

const MAIN_EXECUTABLE = "Codevalanche.exe"
const EXTRACTION_PREFIX = "codevalanche-nsis-payload-"
const PROCESS_TIMEOUT_MS = 300_000
const PROCESS_MAX_BUFFER = 16 * 1024 * 1024
const DEVICE_SEGMENT = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu
const DEFAULT_LIMITS = Object.freeze({
  maxEntries: 100_000,
  maxTotalBytes: 2 * 1024 * 1024 * 1024,
  maxEntryBytes: 512 * 1024 * 1024,
  maxDepth: 64,
  maxPathLength: 512,
  maxUnsizedEntries: 4,
})
const ownedExtractions = new Map()
let cleanupRegistered = false

export function openCodevalancheDesktopNsisPayloadExtraction({
  installerPath,
  stageParent = tmpdir(),
  sevenZipPath,
  expectedToolIdentity,
  limits,
  spawnSyncImpl = spawnSync,
  rmSyncImpl = rmSync,
} = {}) {
  const installer = requireRegularFile(installerPath, "nsis_installer_not_regular_file")
  const command = resolveSevenZipPath(sevenZipPath)
  const normalizedLimits = normalizeLimits(limits)
  const versionResult = runSevenZip(
    spawnSyncImpl,
    command,
    ["i"],
    path.dirname(installer),
    "seven_zip_identity",
  )
  const toolIdentity = measureSevenZipIdentity(command, versionResult.stdout)
  if (expectedToolIdentity !== undefined && !isDeepStrictEqual(toolIdentity, expectedToolIdentity)) {
    throw new Error("seven_zip_identity_mismatch")
  }
  const listResult = runSevenZip(
    spawnSyncImpl,
    command,
    ["l", "-slt", "--", installer],
    path.dirname(installer),
    "nsis_archive_listing",
  )
  const archive = parseAndValidateNsisListing(listResult.stdout, normalizedLimits)
  assertToolUnchanged(command, toolIdentity)

  const parent = prepareStageParent(stageParent)
  const extractionRoot = mkdtempSync(path.join(parent.canonical, EXTRACTION_PREFIX))
  assertOwnedExtraction(parent.canonical, extractionRoot)
  const cleanup = createCleanup(extractionRoot, parent.canonical, rmSyncImpl)
  ownedExtractions.set(extractionRoot, cleanup)
  registerExitCleanup()
  try {
    runSevenZip(
      spawnSyncImpl,
      command,
      ["x", "-y", "-bd", "-bso0", "-bsp0", `-o${extractionRoot}`, installer],
      extractionRoot,
      "nsis_extraction",
    )
    assertToolUnchanged(command, toolIdentity)
    const payloadRoot = locateCodevalancheDesktopExtractedPayloadRoot(
      extractionRoot,
      normalizedLimits.maxEntries,
      normalizedLimits.maxTotalBytes,
    )
    return {
      payloadRoot,
      descriptor: {
        schema: "codevalanche.desktop.nsis-payload-extraction@1",
        tool: toolIdentity,
        limits: normalizedLimits,
        archive,
      },
      cleanup,
    }
  } catch (error) {
    try {
      cleanup()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "nsis_extraction_and_cleanup_failed")
    }
    throw error
  }
}

export function parseAndValidateNsisListing(stdout, limits = DEFAULT_LIMITS) {
  if (typeof stdout !== "string") throw new Error("nsis_archive_listing_stdout_invalid")
  const normalizedLimits = normalizeLimits(limits)
  const lines = stdout.replaceAll("\r\n", "\n").split("\n")
  const separator = lines.findIndex((line) => line === "----------")
  if (separator < 0 || !lines.slice(0, separator).some((line) => line === "Type = Nsis")) {
    throw new Error("nsis_archive_listing_type_invalid")
  }
  const records = []
  let record = new Map()
  const finishRecord = () => {
    if (record.size > 0) records.push(record)
    record = new Map()
  }
  for (const line of lines.slice(separator + 1)) {
    if (line === "") {
      finishRecord()
      continue
    }
    const match = /^([^=]+?) = (.*)$/u.exec(line)
    if (!match) throw new Error("nsis_archive_listing_field_invalid")
    const key = match[1].trim()
    if (record.has(key)) throw new Error("nsis_archive_listing_field_duplicate")
    record.set(key, match[2])
  }
  finishRecord()
  if (records.length === 0) throw new Error("nsis_archive_listing_empty")

  let totalUncompressedBytes = 0
  let unsizedEntryCount = 0
  let largestEntryBytes = 0
  let deepestPath = 0
  let longestPath = 0
  const paths = []
  const foldedPaths = new Set()
  const payloadRoots = new Set()
  for (const [index, fields] of records.entries()) {
    if (index + 1 > normalizedLimits.maxEntries) throw new Error("nsis_archive_entry_count_limit_exceeded")
    const archivePath = fields.get("Path")
    if (typeof archivePath !== "string" || archivePath.length === 0) {
      throw new Error("nsis_archive_entry_path_missing")
    }
    const pathFacts = validateArchivePath(archivePath, normalizedLimits)
    const folded = pathFacts.normalized.toLowerCase()
    if (foldedPaths.has(folded)) throw new Error("nsis_archive_path_collision")
    foldedPaths.add(folded)
    // 7-Zip reports an EMPTY size for the last entry of a solid block. That is
    // the real shape of a real NSIS installer, not a malformed listing, so such
    // entries are bounded by COUNT here and by measured bytes after extraction.
    // An ABSENT field is still malformed and still refuses.
    const rawSize = fields.get("Size")
    if (rawSize === undefined) throw new Error("nsis_archive_entry_size_invalid")
    let size = 0
    if (rawSize === "") {
      unsizedEntryCount += 1
      if (unsizedEntryCount > normalizedLimits.maxUnsizedEntries) {
        throw new Error("nsis_archive_unsized_entry_limit_exceeded")
      }
    } else {
      size = parseNonNegativeInteger(rawSize, "nsis_archive_entry_size_invalid")
      if (size > normalizedLimits.maxEntryBytes) throw new Error("nsis_archive_entry_bytes_limit_exceeded")
      totalUncompressedBytes += size
      if (!Number.isSafeInteger(totalUncompressedBytes)) throw new Error("nsis_archive_total_bytes_overflow")
      if (totalUncompressedBytes > normalizedLimits.maxTotalBytes) {
        throw new Error("nsis_archive_total_bytes_limit_exceeded")
      }
    }
    assertNoLinkMetadata(fields)
    largestEntryBytes = Math.max(largestEntryBytes, size)
    deepestPath = Math.max(deepestPath, pathFacts.depth)
    longestPath = Math.max(longestPath, archivePath.length)
    paths.push(pathFacts.normalized)
    if (/^\$R\d+$/iu.test(pathFacts.segments[0])) payloadRoots.add(pathFacts.segments[0])
  }
  if (payloadRoots.size !== 1) throw new Error("nsis_archive_payload_root_ambiguous")
  const payloadRoot = [...payloadRoots][0]
  const mainPath = `${payloadRoot}/${MAIN_EXECUTABLE}`
  const mainCount = paths.filter((entry) => entry === mainPath).length
  const hasResources = paths.some((entry) => entry.startsWith(`${payloadRoot}/resources/`))
  if (mainCount !== 1 || !hasResources) throw new Error("nsis_archive_payload_shape_invalid")
  return {
    entryCount: records.length,
    totalUncompressedBytes,
    unsizedEntryCount,
    largestEntryBytes,
    deepestPath,
    longestPath,
    payloadRoot,
  }
}

export function locateCodevalancheDesktopExtractedPayloadRoot(
  extractionRoot,
  maxEntries = DEFAULT_LIMITS.maxEntries,
  maxTotalBytes = DEFAULT_LIMITS.maxTotalBytes,
) {
  const root = path.resolve(String(extractionRoot || ""))
  if (root === path.parse(root).root) throw new Error("nsis_extraction_root_invalid")
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) throw new Error("nsis_extraction_entry_limit_invalid")
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes <= 0) {
    throw new Error("nsis_extraction_byte_limit_invalid")
  }
  const rootInfo = lstatSync(root)
  if (isLink(rootInfo) || !rootInfo.isDirectory()) throw new Error("nsis_extraction_root_not_real_directory")
  const canonicalRoot = realpathSync(root)
  const candidates = []
  const stack = [root]
  let entriesScanned = 0
  // Entries 7-Zip could not size were admitted on COUNT alone, so the byte
  // bound is enforced here against what actually landed on disk. This walk
  // already visits every extracted entry; the extraction is discarded by the
  // caller when this throws.
  let extractedBytes = 0
  while (stack.length > 0) {
    const current = stack.pop()
    const currentInfo = lstatSync(current)
    if (isLink(currentInfo)) throw new Error("nsis_extraction_link_or_reparse_forbidden")
    const canonicalCurrent = realpathSync(current)
    assertContained(canonicalRoot, canonicalCurrent)
    entriesScanned += 1
    if (entriesScanned > maxEntries) throw new Error("nsis_extraction_entry_limit_exceeded")
    if (currentInfo.isDirectory()) {
      const entries = readdirSync(current).sort().reverse()
      for (const entry of entries) stack.push(path.join(current, entry))
      continue
    }
    extractedBytes += currentInfo.size
    if (!Number.isSafeInteger(extractedBytes) || extractedBytes > maxTotalBytes) {
      throw new Error("nsis_extraction_total_bytes_limit_exceeded")
    }
    if (!currentInfo.isFile() || path.basename(current) !== MAIN_EXECUTABLE) continue
    const candidate = path.dirname(current)
    const resources = path.join(candidate, "resources")
    let resourcesInfo
    try {
      resourcesInfo = lstatSync(resources)
    } catch (error) {
      if (error?.code === "ENOENT") continue
      throw error
    }
    if (isLink(resourcesInfo) || !resourcesInfo.isDirectory()) continue
    assertContained(canonicalRoot, realpathSync(resources))
    candidates.push(path.resolve(candidate))
  }
  candidates.sort()
  if (candidates.length !== 1) {
    throw new Error(`nsis_extracted_payload_candidate_count_invalid:${candidates.length}`)
  }
  return candidates[0]
}

function normalizeLimits(value = undefined) {
  if (value !== undefined && (value === null || typeof value !== "object" || Array.isArray(value))) {
    throw new Error("nsis_archive_limits_invalid")
  }
  const limits = { ...DEFAULT_LIMITS, ...(value ?? {}) }
  const expected = Object.keys(DEFAULT_LIMITS).sort()
  const actual = Object.keys(limits).sort()
  if (!isDeepStrictEqual(actual, expected)) throw new Error("nsis_archive_limits_keys_invalid")
  for (const [key, limit] of Object.entries(limits)) {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error(`nsis_archive_limit_invalid:${key}`)
  }
  return limits
}

function validateArchivePath(value, limits) {
  const hasControl = [...value].some((character) => {
    const codePoint = character.codePointAt(0)
    return codePoint <= 0x1f || codePoint === 0x7f
  })
  if (hasControl
    || value.length > limits.maxPathLength
    || path.win32.isAbsolute(value)
    || value.startsWith("/")
    || value.includes(":")) {
    if (value.length > limits.maxPathLength) throw new Error("nsis_archive_path_length_limit_exceeded")
    throw new Error("nsis_archive_unsafe_path")
  }
  const segments = value.replaceAll("\\", "/").split("/")
  if (segments.length > limits.maxDepth) throw new Error("nsis_archive_path_depth_limit_exceeded")
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error("nsis_archive_unsafe_path")
  }
  if (segments.some((segment) => DEVICE_SEGMENT.test(segment)
    || /[<>"|?*]/u.test(segment)
    || /[. ]$/u.test(segment))) {
    throw new Error("nsis_archive_unsafe_path")
  }
  return { normalized: segments.join("/"), segments, depth: segments.length }
}

function assertNoLinkMetadata(fields) {
  for (const [key, value] of fields) {
    const normalizedKey = key.toLowerCase()
    if (normalizedKey.includes("symbolic link")
      || normalizedKey.includes("hard link")
      || normalizedKey.includes("reparse")
      || normalizedKey.includes("alternate stream")) {
      throw new Error("nsis_archive_link_metadata_forbidden")
    }
    if (normalizedKey === "attributes" && (/^l/u.test(value.trim()) || /(?:^|\s)L(?:\s|$)/u.test(value))) {
      throw new Error("nsis_archive_link_metadata_forbidden")
    }
  }
}

function parseNonNegativeInteger(value, code) {
  if (typeof value !== "string" || !/^(?:0|[1-9]\d*)$/u.test(value)) throw new Error(code)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) throw new Error(code)
  return parsed
}

function measureSevenZipIdentity(command, versionOutput) {
  const canonicalPath = requireRegularFile(command, "seven_zip_not_regular_file")
  const versionMatch = /^7-Zip\s+([0-9]+(?:\.[0-9]+)*)\s+\(([^)]+)\)/mu.exec(versionOutput)
  if (!versionMatch) throw new Error("seven_zip_version_output_invalid")
  const bytes = readFileSync(canonicalPath)
  return {
    schema: "codevalanche.desktop.seven-zip-identity@1",
    fileName: path.basename(canonicalPath),
    size: bytes.length,
    sha256: digest(bytes),
    version: versionMatch[1],
    architecture: versionMatch[2],
    versionOutputSha256: digest(Buffer.from(versionOutput.replaceAll("\r\n", "\n"), "utf8")),
    canonicalPathSha256: digest(Buffer.from(normalizeIdentityPath(canonicalPath), "utf8")),
  }
}

function assertToolUnchanged(command, expected) {
  const bytes = readFileSync(command)
  if (bytes.length !== expected.size || digest(bytes) !== expected.sha256) {
    throw new Error("seven_zip_replaced_during_extraction")
  }
  const pathIdentity = digest(Buffer.from(normalizeIdentityPath(realpathSync(command)), "utf8"))
  if (pathIdentity !== expected.canonicalPathSha256) throw new Error("seven_zip_path_identity_changed")
}

function normalizeIdentityPath(value) {
  const normalized = path.resolve(value).replaceAll("\\", "/")
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

function runSevenZip(spawnSyncImpl, command, args, cwd, label) {
  let result
  try {
    result = spawnSyncImpl(command, args, {
      cwd,
      shell: false,
      encoding: "utf8",
      windowsHide: true,
      timeout: PROCESS_TIMEOUT_MS,
      maxBuffer: PROCESS_MAX_BUFFER,
    })
  } catch (error) {
    throw new Error(`${label}_could_not_start:${error instanceof Error ? error.message : String(error)}`)
  }
  if (!result || result.error) throw new Error(`${label}_could_not_start:${result?.error?.message ?? "no process result"}`)
  if (result.signal !== null && result.signal !== undefined) throw new Error(`${label}_terminated_by_signal:${result.signal}`)
  if (result.status !== 0) {
    const detail = typeof result.stderr === "string" ? result.stderr.trim().slice(0, 1_000) : ""
    throw new Error(`${label}_failed:${String(result.status)}${detail ? `:${detail}` : ""}`)
  }
  if (typeof result.stdout !== "string") throw new Error(`${label}_stdout_invalid`)
  return result
}

function resolveSevenZipPath(explicitPath) {
  const candidates = explicitPath !== undefined
    ? [String(explicitPath)]
    : [
        process.env.CODEVALANCHE_DESKTOP_7Z,
        process.env.ProgramFiles ? path.join(process.env.ProgramFiles, "7-Zip", "7z.exe") : null,
        process.env["ProgramFiles(x86)"] ? path.join(process.env["ProgramFiles(x86)"], "7-Zip", "7z.exe") : null,
        "C:\\Program Files\\7-Zip\\7z.exe",
      ].filter(Boolean)
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || candidate.length === 0 || candidate.includes("\0")) continue
    if (!path.isAbsolute(candidate) || !existsSync(candidate)) continue
    return requireRegularFile(candidate, "seven_zip_not_regular_file")
  }
  throw new Error("seven_zip_not_found")
}

function requireRegularFile(value, code) {
  const resolved = path.resolve(String(value || ""))
  if (resolved === path.parse(resolved).root) throw new Error(code)
  let info
  try {
    info = lstatSync(resolved)
  } catch {
    throw new Error(code)
  }
  if (isLink(info) || !info.isFile()) throw new Error(code)
  return realpathSync(resolved)
}

function prepareStageParent(stageParent) {
  const parent = path.resolve(String(stageParent || ""))
  if (parent === path.parse(parent).root) throw new Error("nsis_extraction_parent_invalid")
  mkdirSync(parent, { recursive: true })
  const parentInfo = lstatSync(parent)
  if (isLink(parentInfo) || !parentInfo.isDirectory()) throw new Error("nsis_extraction_parent_not_real_directory")
  return { canonical: realpathSync(parent) }
}

function createCleanup(extractionRoot, canonicalParent, rmSyncImpl) {
  let cleaned = false
  return () => {
    if (cleaned) return
    assertOwnedExtraction(canonicalParent, extractionRoot)
    let lastError
    const removers = [rmSyncImpl, rmSyncImpl, ...(rmSyncImpl === rmSync ? [] : [rmSync])]
    for (const remove of removers) {
      try {
        remove(extractionRoot, { recursive: true, force: true })
        if (existsSync(extractionRoot)) throw new Error("owned extraction root still exists")
        cleaned = true
        ownedExtractions.delete(extractionRoot)
        return
      } catch (error) {
        lastError = error
      }
    }
    throw new Error(`nsis_extraction_cleanup_failed:${lastError instanceof Error ? lastError.message : String(lastError)}`)
  }
}

function registerExitCleanup() {
  if (cleanupRegistered) return
  cleanupRegistered = true
  process.once("exit", () => {
    for (const cleanup of ownedExtractions.values()) {
      try {
        cleanup()
      } catch {
        // Explicit library callers clean in finally. Exit cleanup is only the
        // final recovery attempt when the process cannot report another error.
      }
    }
    ownedExtractions.clear()
  })
}

function assertContained(canonicalRoot, candidate) {
  const relative = path.relative(canonicalRoot, candidate)
  if (relative === "") return
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("nsis_extraction_path_escape")
  }
}

function assertOwnedExtraction(canonicalParent, extractionRoot) {
  const resolved = path.resolve(extractionRoot)
  assertContained(canonicalParent, resolved)
  if (!path.basename(resolved).startsWith(EXTRACTION_PREFIX)) throw new Error("nsis_extraction_owned_root_invalid")
}

function isLink(info) {
  return info.isSymbolicLink() || (typeof info.isReparsePoint === "function" && info.isReparsePoint())
}
