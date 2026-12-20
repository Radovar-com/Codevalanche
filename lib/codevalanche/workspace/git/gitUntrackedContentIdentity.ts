import { createHash } from "node:crypto"
import { constants } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import type { BigIntStats } from "node:fs"
import { CodevalancheWorkspaceGitError } from "../workspaceGitModel.ts"

/** null means unreadable, unstable, or a directory: it is never deletion authority. */
export type CodevalancheUntrackedContentIdentity = string | null

function identity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(":")
}

async function assertParentsContained(root: string, candidate: string) {
  const physicalRoot = await fs.realpath(root)
  const segments = candidate.split("/")
  for (let index = 1; index < segments.length; index += 1) {
    const parent = path.resolve(root, ...segments.slice(0, index))
    const stat = await fs.lstat(parent)
    const physical = await fs.realpath(parent)
    const relative = path.relative(physicalRoot, physical)
    if (stat.isSymbolicLink() || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error("untracked_parent_not_contained")
    }
  }
}

/**
 * Hash bytes through a verified file handle, with bounded memory and a read
 * budget equal to the captured size. A file growing during the scan cannot
 * keep the reader alive indefinitely. Stat/path checks bracket the read so
 * replacement, truncation and observed concurrent writes fail closed.
 *
 * Final-component links bind the link text/identity, never target contents.
 * Directories (e.g. an untracked nested repository) are not recursively
 * authorized by Git's one path: they remain visible but require manual review.
 */
export async function readCodevalancheUntrackedContentIdentity(
  root: string, candidate: string,
): Promise<CodevalancheUntrackedContentIdentity> {
  try {
    const file = path.resolve(root, candidate)
    const relative = path.relative(path.resolve(root), file)
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null
    await assertParentsContained(root, candidate)
    const before = await fs.lstat(file, { bigint: true })
    const signature = identity(before)
    if (before.isSymbolicLink()) {
      const target = await fs.readlink(file)
      if (identity(await fs.lstat(file, { bigint: true })) !== signature) return null
      return createHash("sha256").update("link\0").update(signature).update("\0").update(target).digest("hex")
    }
    if (!before.isFile() || before.size > BigInt(Number.MAX_SAFE_INTEGER)) return null
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      // Opening may have raced a path replacement. Do not read any bytes from
      // the new target unless it is the regular file lstat just identified.
      const opened = await handle.stat({ bigint: true })
      if (!opened.isFile() || identity(opened) !== signature) return null
      const hash = createHash("sha256").update("file\0").update(signature).update("\0")
      const buffer = Buffer.allocUnsafe(64 * 1024)
      let remaining = Number(before.size)
      while (remaining > 0) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, remaining), null)
        if (bytesRead === 0) return null
        hash.update(buffer.subarray(0, bytesRead))
        remaining -= bytesRead
      }
      const extra = await handle.read(buffer, 0, 1, null)
      if (extra.bytesRead !== 0 || identity(await handle.stat({ bigint: true })) !== signature) return null
      await assertParentsContained(root, candidate)
      if (identity(await fs.lstat(file, { bigint: true })) !== signature) return null
      return hash.digest("hex")
    } finally {
      await handle.close()
    }
  } catch {
    // Status must still list an unreadable path. The discard authority below
    // refuses null even if two status reads encounter the same failure.
    return null
  }
}

// Status-only hints. A matching stat tuple reuses the digest of bytes already
// observed; it never authorizes deletion. Bound the process-wide memory, and
// cache neither failures nor directory identities.
const statusContentCache = new Map<string, { signature: string; content: string }>()
const STATUS_CONTENT_CACHE_LIMIT = 8192

async function readUntrackedStatusContentIdentity(root: string, candidate: string) {
  const file = path.resolve(root, candidate)
  try {
    const relative = path.relative(path.resolve(root), file)
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null
    await assertParentsContained(root, candidate)
    const before = await fs.lstat(file, { bigint: true })
    if (!before.isFile() && !before.isSymbolicLink()) {
      statusContentCache.delete(file)
      return null
    }
    const signature = identity(before)
    const cached = statusContentCache.get(file)
    if (cached?.signature === signature) {
      statusContentCache.delete(file)
      statusContentCache.set(file, cached)
      return cached.content
    }
    statusContentCache.delete(file)
    const content = await readCodevalancheUntrackedContentIdentity(root, candidate)
    // Do not publish a digest under metadata captured before a concurrent write.
    if (content && identity(await fs.lstat(file, { bigint: true })) === signature) {
      statusContentCache.set(file, { signature, content })
      if (statusContentCache.size > STATUS_CONTENT_CACHE_LIMIT) {
        const oldest = statusContentCache.keys().next().value
        if (oldest !== undefined) statusContentCache.delete(oldest)
      }
    }
    return content
  } catch {
    statusContentCache.delete(file)
    return null
  }
}

export async function readCodevalancheUntrackedContentIdentities(
  root: string, paths: readonly string[], { reuseStatusCache = false } = {},
) {
  const result = new Map<string, CodevalancheUntrackedContentIdentity>()
  if (!reuseStatusCache) {
    // Mutation admission always observes real bytes, even if the filesystem
    // reports unchanged metadata. The per-file deletion checks below are fresh
    // too. Invalidate display hints so a refused mutation refreshes the review.
    for (const candidate of paths) {
      statusContentCache.delete(path.resolve(root, candidate))
      result.set(candidate, await readCodevalancheUntrackedContentIdentity(root, candidate))
    }
    return result
  }
  // Bound status I/O and hash-buffer memory (at most16 x64KiB), while keeping
  // Git's path order deterministic regardless of completion order.
  for (let start = 0; start < paths.length; start += 16) {
    const batch = paths.slice(start, start + 16)
    const identities = await Promise.all(batch.map(candidate => readUntrackedStatusContentIdentity(root, candidate)))
    for (let index = 0; index < batch.length; index++) result.set(batch[index], identities[index])
  }
  return result
}

export async function assertCodevalancheUntrackedContentCurrent(
  root: string, candidate: string, reviewed: CodevalancheUntrackedContentIdentity | undefined,
) {
  if (!reviewed) {
    throw new CodevalancheWorkspaceGitError("path_check_failed", `"${candidate}" could not be verified as a stable file or link. Nothing at this path was discarded.`)
  }
  if (await readCodevalancheUntrackedContentIdentity(root, candidate) !== reviewed) {
    throw new CodevalancheWorkspaceGitError("status_stale", `"${candidate}" changed after review. Review Changes again before discarding it.`)
  }
}

