/**
 * What the local-model stores actually cost on disk — F-06 — and where a
 * PREVIOUS generation's store still is — LAI-02.
 *
 * Two independent defects, one measurement.
 *
 * F-06: "Models use {size}" summed catalog/remote-ADVERTISED artifact sizes, for
 * compiled catalog entries only. Imported models, Discover installs, staging
 * partials, orphan folders and receipts all contributed zero, and no byte was
 * ever read from the filesystem. On the audited machine the arithmetic happened
 * to land within 1,008 B of the truth, which is luck, not correctness.
 *
 * LAI-02: the resolver only ever chooses `CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE`
 * or `<userData>/codevalanche-models`. The Creator -> Codevalanche rename moved
 * the root, and 37,042,395,351 B in `<userData>/creator-models` became invisible
 * to every surface — including an EXACT duplicate of the installed DeepSeek
 * artifact (same 8,988,110,240 bytes, same SHA-256) and a 1,810,774,556 B
 * interrupted download.
 *
 * THIS MODULE ONLY READS. It never deletes, moves, or adopts anything: Rust's
 * engine-control is the sole writer of the model store, and a legacy tree is the
 * last place to make an exception to that. Symlinks and junctions are never
 * followed, so a link cannot make another tree's bytes appear as store usage —
 * nor make a deletion offer point outside the store.
 */

import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import {
  CODEVALANCHE_MODEL_REGISTRY_BLOBS_DIR,
  CODEVALANCHE_MODEL_REGISTRY_INSTALLATIONS_DIR,
  CODEVALANCHE_MODEL_REGISTRY_STAGING_DIR,
} from "../codevalancheDesktopModelPackageV2.ts"

/**
 * The store directories the previous generation wrote, beside the current
 * `codevalanche-models` / `codevalanche-engine` pair. Order is stable so the UI
 * lists them the same way twice.
 */
export const CODEVALANCHE_DESKTOP_LOCAL_AI_LEGACY_STORE_DIRECTORIES = [
  "creator-models",
  "creator-engine",
] as const

/** Suffixes both downloaders leave behind for an interrupted transfer. */
const PARTIAL_SUFFIXES = [".download", ".part"] as const

const STAGING_DIR = CODEVALANCHE_MODEL_REGISTRY_STAGING_DIR
const LOCKS_DIR = ".locks"

export type CodevalancheDesktopLocalAiStoreUsage = {
  readonly root: string
  readonly exists: boolean
  /** EXACT bytes of every regular file under the root. */
  readonly totalBytes: number
  /** Model directories the catalog/registry still claims, receipts included. */
  readonly installedArtifactBytes: number
  /** The content-addressed blob store for imported models. */
  readonly importedBlobBytes: number
  /** Interrupted transfers under `.staging`. */
  readonly stagingBytes: number
  /** Model directories nothing claims any more. */
  readonly orphanBytes: number
  /** Registry records and locks. */
  readonly metadataBytes: number
}

type Measurement = { bytes: number; files: number }

function measureTree(root: string): Measurement {
  let bytes = 0
  let files = 0
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(/*turbopackIgnore: true*/ root, { withFileTypes: true })
  } catch {
    return { bytes: 0, files: 0 }
  }
  for (const entry of entries) {
    const entryPath = path.join(root, entry.name)
    // A junction/symlink is NOT followed. `readdirSync` reports a Windows
    // junction as a directory, so the identity has to be re-established with an
    // lstat rather than trusted from the dirent alone.
    let stats: fs.Stats
    try {
      stats = fs.lstatSync(/*turbopackIgnore: true*/ entryPath)
    } catch {
      continue
    }
    if (stats.isSymbolicLink()) continue
    if (stats.isDirectory()) {
      const nested = measureTree(entryPath)
      bytes += nested.bytes
      files += nested.files
      continue
    }
    if (!stats.isFile()) continue
    bytes += stats.size
    files += 1
  }
  return { bytes, files }
}

function measureTopLevelEntry(root: string, name: string): number {
  const entryPath = path.join(root, name)
  try {
    const stats = fs.lstatSync(/*turbopackIgnore: true*/ entryPath)
    if (stats.isSymbolicLink()) return 0
    if (stats.isDirectory()) return measureTree(entryPath).bytes
    if (stats.isFile()) return stats.size
  } catch {
    return 0
  }
  return 0
}

/**
 * Exact recursive bytes for one store root, with a breakdown that adds back up
 * to the total. A breakdown that does not reconstitute the headline is just a
 * second wrong number, so the categories are exhaustive by construction: every
 * top-level entry lands in exactly one of them.
 */
export function measureCodevalancheDesktopLocalAiStoreUsage(input: {
  readonly root: string
  /** Model directory names the catalog or registry still claims. */
  readonly knownDirectoryNames: readonly string[]
}): CodevalancheDesktopLocalAiStoreUsage {
  const root = input.root
  const empty: CodevalancheDesktopLocalAiStoreUsage = {
    root,
    exists: false,
    totalBytes: 0,
    installedArtifactBytes: 0,
    importedBlobBytes: 0,
    stagingBytes: 0,
    orphanBytes: 0,
    metadataBytes: 0,
  }
  let names: fs.Dirent[]
  try {
    names = fs.readdirSync(/*turbopackIgnore: true*/ root, { withFileTypes: true })
  } catch {
    return empty
  }

  const known = new Set(input.knownDirectoryNames)
  let installedArtifactBytes = 0
  let importedBlobBytes = 0
  let stagingBytes = 0
  let orphanBytes = 0
  let metadataBytes = 0

  for (const entry of names) {
    const bytes = measureTopLevelEntry(root, entry.name)
    if (bytes === 0) continue
    if (entry.name === STAGING_DIR) stagingBytes += bytes
    else if (entry.name === CODEVALANCHE_MODEL_REGISTRY_BLOBS_DIR) importedBlobBytes += bytes
    else if (entry.name === CODEVALANCHE_MODEL_REGISTRY_INSTALLATIONS_DIR || entry.name === LOCKS_DIR) {
      metadataBytes += bytes
    } else if (known.has(entry.name)) installedArtifactBytes += bytes
    // Anything else at the top level is a model directory nothing claims — the
    // same set the Rust orphans reader would name.
    else orphanBytes += bytes
  }

  return {
    root,
    exists: true,
    totalBytes: installedArtifactBytes + importedBlobBytes + stagingBytes + orphanBytes + metadataBytes,
    installedArtifactBytes,
    importedBlobBytes,
    stagingBytes,
    orphanBytes,
    metadataBytes,
  }
}

export type CodevalancheDesktopLocalAiLegacyStore = {
  readonly directoryName: string
  readonly root: string
  readonly usage: CodevalancheDesktopLocalAiStoreUsage
}

/**
 * Legacy store roots that exist beside the current one.
 *
 * The CURRENT root is never reported, even when the owner's
 * `CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE` still points at the old directory
 * name: that store is in USE, and offering to reclaim it would be catastrophic.
 */
export function discoverCodevalancheDesktopLocalAiLegacyStores(input: {
  readonly userDataRoot: string
  readonly currentModelStoreRoot: string
  readonly knownDirectoryNames: readonly string[]
}): readonly CodevalancheDesktopLocalAiLegacyStore[] {
  const current = path.resolve(input.currentModelStoreRoot)
  const stores: CodevalancheDesktopLocalAiLegacyStore[] = []
  for (const directoryName of CODEVALANCHE_DESKTOP_LOCAL_AI_LEGACY_STORE_DIRECTORIES) {
    const root = path.resolve(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ input.userDataRoot, directoryName))
    if (root === current) continue
    const usage = measureCodevalancheDesktopLocalAiStoreUsage({
      root,
      knownDirectoryNames: input.knownDirectoryNames,
    })
    if (!usage.exists) continue
    stores.push({ directoryName, root, usage })
  }
  return stores
}

export type CodevalancheDesktopLocalAiReclaimableLegacyEntry = {
  /** `duplicate`: byte-identical to a file in the CURRENT store. */
  readonly kind: "duplicate" | "partial"
  readonly relativePath: string
  readonly sizeBytes: number
  /** Empty for a partial, which is by definition not a complete artifact. */
  readonly sha256: string
}

function listFiles(root: string, prefix = ""): { relativePath: string; size: number; mtimeMs: number }[] {
  const found: { relativePath: string; size: number; mtimeMs: number }[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(/*turbopackIgnore: true*/ root, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    const entryPath = path.join(root, entry.name)
    let stats: fs.Stats
    try {
      stats = fs.lstatSync(/*turbopackIgnore: true*/ entryPath)
    } catch {
      continue
    }
    if (stats.isSymbolicLink()) continue
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name
    if (stats.isDirectory()) {
      found.push(...listFiles(entryPath, relativePath))
      continue
    }
    if (!stats.isFile()) continue
    found.push({ relativePath, size: stats.size, mtimeMs: stats.mtimeMs })
  }
  return found
}

function digestFile(filePath: string): string | null {
  try {
    const hash = crypto.createHash("sha256")
    const fd = fs.openSync(filePath, "r")
    try {
      const buffer = Buffer.alloc(1024 * 1024)
      for (;;) {
        const read = fs.readSync(fd, buffer, 0, buffer.length, null)
        if (read <= 0) break
        hash.update(buffer.subarray(0, read))
      }
    } finally {
      fs.closeSync(fd)
    }
    return hash.digest("hex")
  } catch {
    return null
  }
}

function isPartial(relativePath: string): boolean {
  const lower = relativePath.toLowerCase()
  return PARTIAL_SUFFIXES.some((suffix) => lower.endsWith(suffix))
}

/**
 * What in a legacy store can be freed WITHOUT losing anything.
 *
 * Only two classes qualify, and the bar is deliberately high because the user's
 * only copy of a model must never be offered for deletion:
 *
 *  - `duplicate` — a file whose SHA-256 matches a file already in the CURRENT
 *    store. Size equality is NOT enough: two different quants of the same model
 *    can share a byte count, and only the digest may authorize a deletion offer.
 *  - `partial` — an interrupted transfer, which is not a usable artifact.
 *
 * A model that exists only in the legacy store is never listed. Digests are
 * computed only for legacy files whose SIZE matches something in the current
 * store, so a 37 GB scan hashes gigabytes rather than tens of them.
 */
export function findCodevalancheDesktopLocalAiReclaimableLegacyEntries(input: {
  readonly legacyRoot: string
  readonly currentModelStoreRoot: string
}): readonly CodevalancheDesktopLocalAiReclaimableLegacyEntry[] {
  const legacyFiles = listFiles(input.legacyRoot)
  if (legacyFiles.length === 0) return []

  const currentFiles = listFiles(input.currentModelStoreRoot).filter((file) => !file.relativePath.startsWith(`${STAGING_DIR}/`) && !isPartial(file.relativePath))
  const currentSizes = new Set(currentFiles.map((file) => file.size))
  const currentDigests = new Map<string, string>()
  const entries: CodevalancheDesktopLocalAiReclaimableLegacyEntry[] = []

  for (const file of legacyFiles) {
    if (isPartial(file.relativePath)) {
      entries.push({ kind: "partial", relativePath: file.relativePath, sizeBytes: file.size, sha256: "" })
      continue
    }
    // Cheap gate first: no file of this size exists in the current store, so no
    // digest can match and there is nothing to hash.
    if (!currentSizes.has(file.size)) continue

    if (currentDigests.size === 0) {
      for (const candidate of currentFiles) {
        const digest = digestFile(path.join(input.currentModelStoreRoot, candidate.relativePath))
        if (digest) currentDigests.set(digest, candidate.relativePath)
      }
    }
    const legacyDigest = digestFile(path.join(input.legacyRoot, file.relativePath))
    if (!legacyDigest || !currentDigests.has(legacyDigest)) continue
    entries.push({
      kind: "duplicate",
      relativePath: file.relativePath,
      sizeBytes: file.size,
      sha256: legacyDigest,
    })
  }
  return entries
}

async function digestFileAsync(filePath: string): Promise<string | null> {
  let handle: fs.promises.FileHandle | null = null
  try {
    const hash = crypto.createHash("sha256")
    handle = await fs.promises.open(filePath, "r")
    const buffer = Buffer.alloc(1024 * 1024)
    for (;;) {
      // One awaited read per megabyte: the loop is free between chunks, so
      // hashing gigabytes never holds it for more than one chunk's digest.
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (bytesRead <= 0) break
      hash.update(buffer.subarray(0, bytesRead))
    }
    return hash.digest("hex")
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/**
 * L2-G round 2: the same verdict as
 * `findCodevalancheDesktopLocalAiReclaimableLegacyEntries`, off the event loop.
 *
 * The synchronous version SHA-256'd with `readSync`, inside the Local Models
 * GET: on the owner's store shape that was 21.6 s during which the sidecar
 * served nothing else. This one reads asynchronously, and digests only the
 * current files whose size matches a legacy candidate — equal digests need
 * equal sizes, so the verdict is identical while the owner's 49 GB of hashing
 * becomes 18 GB.
 */
export async function findCodevalancheDesktopLocalAiReclaimableLegacyEntriesAsync(input: {
  readonly legacyRoot: string
  readonly currentModelStoreRoot: string
}): Promise<readonly CodevalancheDesktopLocalAiReclaimableLegacyEntry[]> {
  const legacyFiles = listFiles(input.legacyRoot)
  if (legacyFiles.length === 0) return []

  const currentFiles = listFiles(input.currentModelStoreRoot).filter((file) => !file.relativePath.startsWith(`${STAGING_DIR}/`) && !isPartial(file.relativePath))
  const currentSizes = new Set(currentFiles.map((file) => file.size))
  const candidateSizes = new Set(
    legacyFiles
      .filter((file) => !isPartial(file.relativePath) && currentSizes.has(file.size))
      .map((file) => file.size),
  )
  const currentDigests = new Map<string, string>()
  for (const candidate of currentFiles) {
    if (!candidateSizes.has(candidate.size)) continue
    const digest = await digestFileAsync(path.join(input.currentModelStoreRoot, candidate.relativePath))
    if (digest) currentDigests.set(digest, candidate.relativePath)
  }

  const entries: CodevalancheDesktopLocalAiReclaimableLegacyEntry[] = []
  for (const file of legacyFiles) {
    if (isPartial(file.relativePath)) {
      entries.push({ kind: "partial", relativePath: file.relativePath, sizeBytes: file.size, sha256: "" })
      continue
    }
    if (!candidateSizes.has(file.size)) continue
    const legacyDigest = await digestFileAsync(path.join(input.legacyRoot, file.relativePath))
    if (!legacyDigest || !currentDigests.has(legacyDigest)) continue
    entries.push({
      kind: "duplicate",
      relativePath: file.relativePath,
      sizeBytes: file.size,
      sha256: legacyDigest,
    })
  }
  return entries
}

/** Read-only preflight on the staging volume, accounting for resumable bytes. */
export function checkCodevalancheDesktopLocalAiDownloadSpace(input: {
  readonly root: string
  readonly id: string
  readonly sha256: string
  readonly sizeBytes: number
}): string | null {
  let volume = path.join(input.root, STAGING_DIR, input.id)
  let stats: fs.StatsFs
  for (;;) {
    try { stats = fs.statfsSync(volume); break } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(volume) === volume) {
        return "Storage capacity could not be checked. Check the model storage permissions and retry."
      }
      volume = path.dirname(volume)
    }
  }
  let existingBytes = 0
  try {
    const partial = fs.lstatSync(path.join(input.root, STAGING_DIR, input.id, `${input.sha256}.part`))
    if (partial.isFile() && !partial.isSymbolicLink() && partial.size <= input.sizeBytes) existingBytes = partial.size
  } catch { /* An absent partial requires the full transfer. */ }
  const outstanding = input.sizeBytes - existingBytes
  if (outstanding <= 0) return null
  const reserve = Math.max(256 * 1024 * 1024, Math.ceil(input.sizeBytes / 50))
  const needed = outstanding + reserve
  const free = stats.bavail * stats.bsize
  return free < needed
    ? `disk_full: needed=${needed} free=${free} (includes reserve=${reserve}). Free up disk space or choose another model storage location, then retry.`
    : null
}
