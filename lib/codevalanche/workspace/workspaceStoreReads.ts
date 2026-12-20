/**
 * TREE AND FILE READS (Lot 7A.3).
 *
 * The bounded tree snapshot behind its per-workspace cache, and reading one
 * file's text. The cache key carries the root, the manifest's updatedAt and the
 * tree's revision (a watcher's change counter, or the topology walk where no
 * watcher covers the root), so it is invalidated by a real change rather than
 * by a clock.
 *
 * Split out of workspaceStore.ts, which is now the compatible facade. The
 * readable-path assertion and the contained resolve are the same calls they
 * were.
 */

import fs from "node:fs/promises"
import path from "node:path"
import { type CodevalancheWorkspaceTreeEntry } from "./workspaceSchemas.ts"
import { assertCodevalancheWorkspaceAgentReadablePath } from "./workspacePathPolicy.ts"
import { readCodevalancheWorkspaceGitIgnoredPaths } from "./workspaceGitIgnoredPaths.ts"
import {
  type CodevalancheWorkspaceGitIgnoredPaths,
} from "./workspaceGitIgnoredPathSet.ts"
import {
  readTreeSnapshot,
  type CodevalancheWorkspaceTreeSnapshot,
  readWorkspaceTreeTopologyRevision,
  resolveWorkspaceFilePath,
} from "./workspaceStoreFileTree.ts"
import {
  isCodevalancheWorkspaceTreeWatchLiveOnArm,
  observeCodevalancheWorkspaceTreeChangeSignal,
  settleCodevalancheWorkspaceTreeChangeSignal,
} from "./workspaceTreeChangeSignal.ts"
import {
  getCodevalancheWorkspace,
} from "./workspaceStoreRegistry.ts"

const CODEVALANCHE_WORKSPACE_TREE_CACHE_TTL_MS = 5 * 60 * 1000

type CodevalancheWorkspaceTreeCacheEntry = {
  revision: string
  expiresAt: number
  treePromise: Promise<CodevalancheWorkspaceTreeSnapshot>
  /** Q44: git's answer the tree was built with, reused when an ignored folder is opened. */
  gitIgnoredPromise: Promise<CodevalancheWorkspaceGitIgnoredPaths | null>
}

const codevalancheWorkspaceTreeCache = new Map<string, CodevalancheWorkspaceTreeCacheEntry>()

export async function getCodevalancheWorkspaceTree(workspaceId: string): Promise<CodevalancheWorkspaceTreeEntry[]> {
  return (await getCodevalancheWorkspaceTreeSnapshot(workspaceId)).entries
}

/**
 * #167: what one tree read did, for the studio-files route's timing line: wall
 * times in ms and three flags, never a path. Filled only when a caller hands one
 * in; the read itself is the same either way.
 */
export type CodevalancheWorkspaceTreeReadReport = {
  /** The manifest read plus the cache key: a watched root's counter, or the bounded topology walk. */
  revisionMs?: number
  /** The root was already watched before this read, so its key cost no walk. */
  watched?: boolean
  /** The key was the bounded topology walk (a root no watcher covers); false for a counter. */
  keyWalked?: boolean
  /** The cached read was used (finished or still running): no git and no walk of its own. */
  reused?: boolean
  /** Git's answer of what it ignores, when this read started one. */
  gitMs?: number
  /** The walk after git's answer, when this read started one. */
  walkMs?: number
}

export async function getCodevalancheWorkspaceTreeSnapshot(
  workspaceId: string,
  report?: CodevalancheWorkspaceTreeReadReport,
): Promise<CodevalancheWorkspaceTreeSnapshot> {
  const startedAt = report ? performance.now() : 0
  const workspace = await getCodevalancheWorkspace(workspaceId)
  const key = await readTreeCacheKey(workspace.rootDir)
  const revision = `${workspace.rootDir}\u0000${workspace.updatedAt}\u0000${key.topology}`
  if (report) {
    report.revisionMs = performance.now() - startedAt
    report.watched = key.watched
    report.keyWalked = key.walked
  }
  const now = Date.now()
  const cached = codevalancheWorkspaceTreeCache.get(workspace.id)
  if (key.reusable && cached && cached.revision === revision && cached.expiresAt > now) {
    if (report) report.reused = true
    return cached.treePromise
  }

  // Q44: git's answer first (a few stats and no process for a folder that is
  // not a repository), then the walk, which marks what git ignores and does
  // not descend into a folder git ignores as a whole.
  const gitStartedAt = report ? performance.now() : 0
  const gitIgnoredPromise = readCodevalancheWorkspaceGitIgnoredPaths(workspace.rootDir)
  let gitAnsweredAt: number | null = null
  if (report) {
    report.reused = false
    // Registered before the walk's own `then`, so it reads the time git answered.
    void gitIgnoredPromise.then(() => { gitAnsweredAt = performance.now() }, () => undefined)
  }
  const treePromise = gitIgnoredPromise.then((gitIgnored) =>
    readTreeSnapshot(workspace.rootDir, "", undefined, { gitIgnored }))
  codevalancheWorkspaceTreeCache.set(workspace.id, {
    revision,
    expiresAt: now + CODEVALANCHE_WORKSPACE_TREE_CACHE_TTL_MS,
    treePromise,
    gitIgnoredPromise,
  })
  try {
    const snapshot = await treePromise
    if (report && gitAnsweredAt !== null) {
      report.gitMs = gitAnsweredAt - gitStartedAt
      report.walkMs = performance.now() - gitAnsweredAt
    }
    return snapshot
  } catch (error) {
    const current = codevalancheWorkspaceTreeCache.get(workspace.id)
    if (current?.treePromise === treePromise) {
      codevalancheWorkspaceTreeCache.delete(workspace.id)
    }
    throw error
  }
}

type CodevalancheWorkspaceTreeCacheKey = {
  /** Never equal across two watchers of a root, nor to a key of another kind. */
  readonly topology: string
  /** False on the read that armed the watcher: nothing cached before it is vouched for. */
  readonly reusable: boolean
  readonly watched: boolean
  readonly walked: boolean
}

let armingReads = 0

/**
 * The part of the cache key that follows the tree. It is taken BEFORE this
 * read's walk begins, so an entry is never stored under a key newer than what
 * its walk saw: a change after the key was taken makes the next key differ.
 *
 * - A watched root: its change counter, once the `change` events it heard are
 *   verified (#167, N21): a read or a folder listing reports one on Windows
 *   and must not count; an edit must, before this read takes its key.
 * - The read that arms the watcher (#167): no topology walk. On a cold cache it
 *   had nothing to be compared with, and the next read's key is the counter,
 *   so it could never be matched either; on 0.2.9284 it was 1.7 s of a 2.2 s
 *   first Files read. Where the watcher is live when the arming call returns
 *   (Windows), the key is the counter it started at, so the entry is kept and
 *   invalidated exactly as a watched read's is: the walk starts after arming,
 *   so any change it could miss bumps the counter. Elsewhere the key is one no
 *   later read computes: the entry serves this read and the next one walks.
 * - A root no watcher covers (it cannot be watched, or is cooling down after
 *   its watcher died): the bounded topology walk. Q44: that walk of folder
 *   names does not change when `.gitignore` is edited, so the root
 *   `.gitignore` stamp joins it and a new ignore rule is shown without waiting
 *   out the cache. A watcher already counts that edit as a change.
 */
async function readTreeCacheKey(workspaceRoot: string): Promise<CodevalancheWorkspaceTreeCacheKey> {
  // Observed in the same turn the settle returns in: no watcher event runs between.
  await settleCodevalancheWorkspaceTreeChangeSignal(workspaceRoot)
  const signal = observeCodevalancheWorkspaceTreeChangeSignal(workspaceRoot)
  if (signal.kind === "watched") {
    return { topology: `watch:${signal.revision}`, reusable: true, watched: true, walked: false }
  }
  if (signal.reason === "armed") {
    // No watcher event can run between these two synchronous calls: this is
    // the counter the new watcher started at.
    const armed = isCodevalancheWorkspaceTreeWatchLiveOnArm()
      ? observeCodevalancheWorkspaceTreeChangeSignal(workspaceRoot)
      : null
    return {
      topology: armed?.kind === "watched" ? `watch:${armed.revision}` : `armed:${armingReads += 1}`,
      reusable: false,
      watched: false,
      walked: false,
    }
  }
  return {
    topology: `${await readWorkspaceTreeTopologyRevision(workspaceRoot)}:${await readRootGitIgnoreStamp(workspaceRoot)}`,
    reusable: true,
    watched: false,
    walked: true,
  }
}

async function readRootGitIgnoreStamp(workspaceRoot: string): Promise<string> {
  try {
    const stats = await fs.stat(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ workspaceRoot, ".gitignore"))
    return `${stats.size}:${stats.mtimeMs}`
  } catch {
    return "none"
  }
}

export async function readCodevalancheWorkspaceFile(workspaceId: string, relativePath: string): Promise<string> {
  const workspace = await getCodevalancheWorkspace(workspaceId)
  const readablePath = assertCodevalancheWorkspaceAgentReadablePath(relativePath)
  const filePath = resolveWorkspaceFilePath(workspace.rootDir, readablePath)
  const stats = await fs.stat(/*turbopackIgnore: true*/ filePath)
  if (!stats.isFile()) {
    throw new Error(`Workspace path is not a file: ${readablePath}`)
  }
  return fs.readFile(/*turbopackIgnore: true*/ filePath, "utf8")
}
