/**
 * Reference for the native settings report. Only the four rotated shell
 * logs from logging.rs have an existing age and size policy here. Keep the
 * other rows for wire compatibility. Cache producers manage their own data.
 */
import { lstat, unlink } from "node:fs/promises"
import path from "node:path"

type CodevalancheDiskCleanupCategoryId =
  | "logs"
  | "computerUseCaptures"
  | "fsJournal"
  | "crashDumps"
  | "temp"

type CodevalancheDiskCleanupCategory = {
  readonly id: CodevalancheDiskCleanupCategoryId
  readonly maxBytes: number
  readonly maxAgeDays: number
}

const MIB = 1024 * 1024
const GIB = 1024 * MIB
const ROTATIONS = ["main.log.1", "main.log.2", "main.log.3", "main.log.4"] as const
const CODEVALANCHE_DISK_CLEANUP_CATEGORIES: readonly CodevalancheDiskCleanupCategory[] = Object.freeze([
  { id: "logs", maxBytes: 200 * MIB, maxAgeDays: 30 },
  { id: "computerUseCaptures", maxBytes: GIB, maxAgeDays: 14 },
  { id: "fsJournal", maxBytes: 4 * GIB, maxAgeDays: 90 },
  { id: "crashDumps", maxBytes: 500 * MIB, maxAgeDays: 30 },
  { id: "temp", maxBytes: GIB, maxAgeDays: 7 },
])

/** A file changed more recently than this is assumed to be in use. */
const CODEVALANCHE_DISK_CLEANUP_MIN_IDLE_MS = 10 * 60 * 1000

type CodevalancheDiskCleanupFile = { readonly abs: string; readonly bytes: number; readonly mtimeMs: number; readonly mtimeNs: bigint; readonly ctimeNs: bigint; readonly dev: bigint; readonly ino: bigint }

type CodevalancheDiskCleanupCategoryReport = {
  readonly id: CodevalancheDiskCleanupCategoryId
  readonly maxBytes: number
  readonly maxAgeDays: number
  /** Bytes of the files this category covers, before the run. */
  readonly bytesBefore: number
  readonly bytesAfter: number
  readonly files: number
  readonly removedFiles: number
  readonly removedBytes: number
  readonly keptRecent: number
  readonly keptInUse: number
  readonly failed: number
}

export type CodevalancheDiskCleanupReport = {
  readonly ranAtMs: number
  readonly durationMs: number
  readonly dryRun: boolean
  readonly truncated: boolean
  readonly categories: readonly CodevalancheDiskCleanupCategoryReport[]
}

export type CodevalancheDiskCleanupOptions = {
  readonly root: string
  readonly now?: () => number
  readonly categories?: readonly CodevalancheDiskCleanupCategory[]
  readonly minIdleMs?: number
  /** Measure only. */
  readonly dryRun?: boolean
  /** Stops the walk once this many entries were looked at (a runaway folder). */
  readonly maxEntries?: number
  readonly deadlineMs?: number
  /** Called between files; lets the caller yield the event loop. */
  readonly yieldEvery?: () => Promise<void>
  /** Test seam: how a file is removed (default `unlink`). */
  readonly removeFile?: (abs: string) => Promise<void>
}

const DEFAULT_MAX_ENTRIES = ROTATIONS.length
const DEFAULT_DEADLINE_MS = 20_000

// Include ancestors of the caller's root. A junction there can redirect the
// entire lookup even if the last two directories look like ordinary folders.
async function plainDirectory(dir: string): Promise<boolean> {
  const base = path.parse(dir).root
  let current = base
  for (const segment of dir.slice(base.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment)
    const info = await lstat(current).catch(() => null)
    if (!info?.isDirectory() || info.isSymbolicLink()) return false
  }
  return true
}

async function inventory(
  root: string, limits: { maxEntries: number; deadline: number; now: () => number },
): Promise<{ files: CodevalancheDiskCleanupFile[]; truncated: boolean }> {
  const files: CodevalancheDiskCleanupFile[] = []
  const dir = path.join(root, "logs")
  if (!path.isAbsolute(root) || root.split(path.sep).includes("..") || !(await plainDirectory(dir))) {
    return { files, truncated: false }
  }
  for (const [index, name] of ROTATIONS.entries()) {
    if (index >= limits.maxEntries || limits.now() > limits.deadline) return { files, truncated: true }
    const abs = path.join(dir, name)
    const info = await lstat(abs, { bigint: true }).catch(() => null)
    if (!info?.isFile() || info.nlink !== BigInt(1) || !info.ino || info.mtimeNs <= BigInt(0) ||
        (info.mode & BigInt(0o222)) === BigInt(0)) continue
    files.push({ abs, bytes: Number(info.size), mtimeMs: Number(info.mtimeNs) / 1e6,
      mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, dev: info.dev, ino: info.ino })
  }
  return { files, truncated: false }
}

/** Measures and (unless `dryRun`) cleans every category. Never throws. */
export async function runCodevalancheDiskCleanup(
  options: CodevalancheDiskCleanupOptions,
): Promise<CodevalancheDiskCleanupReport> {
  const now = options.now ?? Date.now
  const started = now()
  const root = options.root
  const minIdle = options.minIdleMs ?? CODEVALANCHE_DISK_CLEANUP_MIN_IDLE_MS
  const limits = {
    maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
    deadline: started + (options.deadlineMs ?? DEFAULT_DEADLINE_MS),
    now,
  }
  const reports: CodevalancheDiskCleanupCategoryReport[] = []
  let truncated = false

  for (const category of options.categories ?? CODEVALANCHE_DISK_CLEANUP_CATEGORIES) {
    const state = category.id === "logs" ? await inventory(root, limits) : { files: [], truncated: false }
    if (state.truncated) truncated = true
    await options.yieldEvery?.()

    const bytesBefore = state.files.reduce((sum, file) => sum + file.bytes, 0)
    const ageMs = category.maxAgeDays * 24 * 60 * 60 * 1000
    let remainingBytes = bytesBefore
    let removedFiles = 0
    let removedBytes = 0
    let keptInUse = 0
    let changedRecent = 0
    let failed = 0
    const oldestFirst = [...state.files].sort((a, b) => a.mtimeMs - b.mtimeMs)

    for (const file of oldestFirst) {
      const age = started - file.mtimeMs
      if (age < minIdle) continue
      const overAge = age > ageMs
      const overCap = remainingBytes > category.maxBytes
      if (!overAge && !overCap) break // sorted oldest first: nothing later is older or needed
      if (options.dryRun) {
        remainingBytes -= file.bytes; removedFiles += 1; removedBytes += file.bytes
        continue
      }
      try {
        if (!(await plainDirectory(path.dirname(file.abs)))) { keptInUse += 1; continue }
        const current = await lstat(file.abs, { bigint: true })
        if (!current.isFile() || current.dev !== file.dev || current.ino !== file.ino ||
          current.nlink !== BigInt(1) || Number(current.size) !== file.bytes ||
          current.mtimeNs !== file.mtimeNs || current.ctimeNs !== file.ctimeNs) {
          if (started - Number(current.mtimeNs) / 1e6 < minIdle) changedRecent += 1
          else keptInUse += 1
          continue
        }
        await (options.removeFile ?? unlink)(file.abs)
        remainingBytes -= file.bytes; removedFiles += 1; removedBytes += file.bytes
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code === "ENOENT") { remainingBytes -= file.bytes; continue }
        if (code === "EBUSY" || code === "EPERM" || code === "EACCES") keptInUse += 1
        else failed += 1
      }
      await options.yieldEvery?.()
    }

    const keptRecent = changedRecent + oldestFirst.filter((file) => started - file.mtimeMs < minIdle).length
    reports.push({
      id: category.id,
      maxBytes: category.maxBytes,
      maxAgeDays: category.maxAgeDays,
      bytesBefore,
      bytesAfter: Math.max(0, remainingBytes),
      files: state.files.length,
      removedFiles,
      removedBytes,
      keptRecent,
      keptInUse,
      failed,
    })
  }

  return { ranAtMs: started, durationMs: Math.max(0, now() - started), dryRun: options.dryRun === true, truncated, categories: reports }
}
