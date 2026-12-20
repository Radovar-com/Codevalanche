import { lstatSync, readdirSync, realpathSync, statfsSync, statSync } from "node:fs"
import path from "node:path"
import { performance } from "node:perf_hooks"

const MAX_SAFE_BYTES = BigInt(Number.MAX_SAFE_INTEGER)

function absolutePath(value, label) {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) throw new TypeError(`${label} path must be a nonempty string`)
  return path.resolve(value)
}

function nonnegativeInteger(value, label) {
  if (typeof value === "bigint" && value >= 0n) return value
  if (Number.isSafeInteger(value) && value >= 0) return BigInt(value)
  throw new TypeError(`build disk capacity ${label} must be a nonnegative integer`)
}

function existingAncestor(location) {
  let candidate = location
  for (;;) {
    try {
      const stats = statSync(candidate, { bigint: true })
      return { path: realpathSync(candidate), device: String(stats.dev) }
    } catch (error) {
      if (error.code !== "ENOENT") throw error
      const parent = path.dirname(candidate)
      if (parent === candidate) throw error
      candidate = parent
    }
  }
}

// GB is decimal; round need up and availability down so the message cannot
// promise capacity that the exact byte comparison refused.
function displayGb(bytes, round) {
  return (round(bytes / 10_000_000) / 100).toFixed(2)
}

/** Reserve additional simultaneous allocations, once per physical volume.
 * This is a free-space guard, not a measured peak-size claim or reservation.
 * Every location needs an explicit positive byte budget; there is no bypass.
 */
export function assertCodevalancheBuildDiskSpace({ locations, statfsImpl = statfsSync } = {}) {
  if (!Array.isArray(locations) || locations.length === 0) throw new TypeError("build disk locations must be a nonempty array")
  if (typeof statfsImpl !== "function") throw new TypeError("build disk statfsImpl must be a function")
  const normalized = locations.map(location => {
    if (!Number.isSafeInteger(location?.requiredBytes) || location.requiredBytes <= 0) throw new TypeError("build disk requiredBytes must be a positive safe integer")
    return { path: absolutePath(location.path, "build disk location"), requiredBytes: location.requiredBytes }
  })
  const grouped = new Map()
  for (const location of normalized) {
    const ancestor = existingAncestor(location.path)
    const stats = statfsImpl(ancestor.path, { bigint: true })
    const blockSize = nonnegativeInteger(stats?.bsize, "bsize")
    const availableBlocks = nonnegativeInteger(stats?.bavail, "bavail")
    if (blockSize === 0n) throw new TypeError("build disk capacity bsize must be positive")
    const available = availableBlocks * blockSize
    // Capping at MAX_SAFE_INTEGER is conservative and keeps receipts JSON safe.
    const availableBytes = Number(available > MAX_SAFE_BYTES ? MAX_SAFE_BYTES : available)
    let volume = grouped.get(ancestor.device)
    if (!volume) {
      volume = { device: ancestor.device, existingPath: ancestor.path, requiredBytes: 0, availableBytes, locations: [] }
      grouped.set(ancestor.device, volume)
    }
    volume.requiredBytes += location.requiredBytes
    if (!Number.isSafeInteger(volume.requiredBytes)) throw new TypeError("build disk summed requiredBytes exceeds the safe integer range")
    volume.availableBytes = Math.min(volume.availableBytes, availableBytes)
    volume.locations.push(location)
  }
  const volumes = [...grouped.values()]
  const insufficient = volumes.filter(volume => volume.availableBytes < volume.requiredBytes)
  if (insufficient.length > 0) {
    const details = insufficient.map(volume => `${volume.existingPath}: need ${displayGb(volume.requiredBytes, Math.ceil)} GB, have ${displayGb(volume.availableBytes, Math.floor)} GB`).join("; ")
    const error = new Error(`[tauri-build] insufficient disk space: ${details}`)
    error.code = "CODEVALANCHE_BUILD_DISK_SPACE_INSUFFICIENT"
    error.volumes = volumes
    throw error
  }
  return { volumes }
}

function normalizeRoots(roots) {
  if (!Array.isArray(roots) || roots.length === 0) throw new TypeError("build disk roots must be a nonempty array")
  const names = new Set()
  return roots.map(root => {
    if (typeof root?.name !== "string" || root.name.trim().length === 0 || names.has(root.name)) throw new TypeError("build disk root name must be nonempty and unique")
    names.add(root.name)
    return { name: root.name, path: absolutePath(root.path, "build disk root") }
  })
}

function usageCounter() {
  return { logicalBytes: 0, allocatedBytes: process.platform === "win32" ? null : 0, fileCount: 0, uniqueFileCount: 0, skippedSymlinkCount: 0 }
}

function safeBytes(value) {
  if (value < 0n || value > MAX_SAFE_BYTES) throw new RangeError("build disk usage exceeds the safe integer range")
  return Number(value)
}

function addFile(counter, stats, inodes) {
  counter.fileCount += 1
  counter.logicalBytes = safeBytes(BigInt(counter.logicalBytes) + stats.size)
  const inode = `${stats.dev}:${stats.ino}`
  if (inodes.has(inode)) return
  inodes.add(inode)
  counter.uniqueFileCount += 1
  // Node does not provide a reliable allocated-size measurement on Windows.
  // Never substitute logical file length and label it physical allocation.
  if (counter.allocatedBytes === null) return
  if (typeof stats.blocks !== "bigint" || stats.blocks < 0n) counter.allocatedBytes = null
  else counter.allocatedBytes = safeBytes(BigInt(counter.allocatedBytes) + stats.blocks * 512n)
}

/** Snapshot only the explicitly named roots. Logical bytes count file paths;
 * allocated bytes count each dev/inode once (including across roots in total).
 * Symlinks/junctions are counted as skipped and never traversed. Directory
 * metadata is excluded. A missing root is valid before its build stage runs.
 * This is a point-in-time observation, not peak working-set evidence.
 */
export function snapshotCodevalancheBuildDiskUsage({ roots } = {}) {
  const normalized = normalizeRoots(roots)
  const statsByPath = new Map()
  const childrenByPath = new Map()
  const total = usageCounter()
  const totalInodes = new Set()
  const totalPaths = new Set()
  const totalSymlinks = new Set()
  function readStats(filePath) {
    if (!statsByPath.has(filePath)) statsByPath.set(filePath, lstatSync(filePath, { bigint: true }))
    return statsByPath.get(filePath)
  }
  function visit(filePath, counter, inodes) {
    const stats = readStats(filePath)
    if (stats.isSymbolicLink()) {
      counter.skippedSymlinkCount += 1
      if (!totalSymlinks.has(filePath)) {
        totalSymlinks.add(filePath)
        total.skippedSymlinkCount += 1
      }
    } else if (stats.isFile()) {
      addFile(counter, stats, inodes)
      if (!totalPaths.has(filePath)) {
        totalPaths.add(filePath)
        addFile(total, stats, totalInodes)
      }
    } else if (stats.isDirectory()) {
      if (!childrenByPath.has(filePath)) childrenByPath.set(filePath, readdirSync(filePath))
      for (const child of childrenByPath.get(filePath)) visit(path.join(filePath, child), counter, inodes)
    }
  }
  const measurements = normalized.map(root => {
    const counter = usageCounter()
    try {
      readStats(root.path)
    } catch (error) {
      if (error.code !== "ENOENT") throw error
      return { ...root, exists: false, ...counter }
    }
    visit(root.path, counter, new Set())
    return { ...root, exists: true, ...counter }
  })
  return { roots: measurements, total }
}

/** Measure synchronous or asynchronous stage work using a monotonic clock.
 * The duration excludes the final disk scan. Failed work retains its original
 * error, with buildStageMeasurement attached when the error is extensible.
 */
export async function measureCodevalancheBuildStage({ name, roots, startedAt, now = () => performance.now() } = {}, work) {
  if (typeof name !== "string" || name.trim().length === 0) throw new TypeError("build stage name must be nonempty")
  const normalized = normalizeRoots(roots)
  if (typeof now !== "function" || typeof work !== "function") throw new TypeError("build stage clock and work must be functions")
  const start = startedAt === undefined ? now() : startedAt
  if (!Number.isFinite(start)) throw new TypeError("build stage startedAt must be finite")
  function measurement() {
    const durationMs = now() - start
    if (!Number.isFinite(durationMs) || durationMs < 0) throw new RangeError("build stage clock must be finite and monotonic")
    return { name, durationMs, diskUsage: snapshotCodevalancheBuildDiskUsage({ roots: normalized }) }
  }
  let result
  try {
    result = await work()
  } catch (error) {
    // Failure to observe must never replace the actual stage failure.
    try {
      Object.defineProperty(error, "buildStageMeasurement", { value: measurement(), configurable: true, enumerable: true })
    } catch { /* Non-extensible errors and unavailable snapshots remain failures. */ }
    throw error
  }
  return { result, measurement: measurement() }
}
