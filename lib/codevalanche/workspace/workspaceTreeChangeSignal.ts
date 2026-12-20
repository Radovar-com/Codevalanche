/**
 * Event-driven change signal for a workspace's displayed file tree.
 *
 * `getCodevalancheWorkspaceTreeSnapshot` keys its cache on a topology digest
 * that walks the displayed tree — up to 4,000 entries, twelve levels deep — on
 * EVERY read: about 60 ms on a large project, paid at the 20-second client poll
 * and on each Studio render. Once a recursive watcher is armed for a root, this
 * module answers that question with a counter the watcher bumps instead.
 *
 * Contract:
 *   - The first observation of a root arms the watcher and answers "unwatched",
 *     so the caller still walks once: nothing before the watcher existed is
 *     known. Later observations answer "watched" with the current counter
 *     (where arming is live at once, `isCodevalancheWorkspaceTreeWatchLiveOnArm`,
 *     the arming read's own walk may already be keyed by it).
 *   - Events inside generated or internal paths never count, using the same
 *     predicates the tree uses to hide entries; the git files that decide what
 *     git ignores (`.git` itself, `.git/index`, `.git/info/exclude`) are the
 *     exception. A `rename` (something created, deleted or renamed), an event
 *     without a filename (also how Windows reports a lost buffer of events) and
 *     an event about the root itself bump the counter at once.
 *   - A `change` is verified before it counts (#167, N21, 13 Oct). On NTFS
 *     reading a file or listing a folder reports one (a last-access update),
 *     including the tree's own walk and git's ignore query; it moves no change
 *     time (ctime), and every edit, resize, attribute change and `utimes` does.
 *     A `change` heard after the counter's current value was first handed out
 *     is kept by name and checked by the next read, in
 *     `settleCodevalancheWorkspaceTreeChangeSignal`: it counts unless its
 *     target's ctime is older than that hand-out (with a margin). A walk keyed
 *     by a value starts after the value is handed out, so it already saw
 *     anything changed before; a `change` heard before any hand-out is dropped
 *     for the same reason.
 *   - A root whose watcher cannot start, or dies, answers "unwatched" (the caller
 *     walks) and is retried after a cooldown, never on every read.
 *   - At most CODEVALANCHE_WORKSPACE_TREE_MAX_WATCHED_ROOTS watchers live at once;
 *     the least recently observed is closed first. Watchers are non-persistent:
 *     they never keep the process alive.
 *   - A root's next watcher counts on from above every revision its earlier
 *     watchers answered, so a key taken under one watcher never equals a key
 *     taken under a later one: the changes made while no watcher was live are
 *     never vouched for by a counter that restarted.
 */
import { existsSync, watch as fsWatch } from "node:fs"
import { lstat } from "node:fs/promises"
import path from "node:path"

import { isCodevalancheWorkspaceGeneratedDirectoryName } from "./workspaceGeneratedArtifactPolicy.ts"
import { isCodevalancheWorkspaceCredentialOrInternalPath } from "./workspacePathPolicyShared.ts"

export type CodevalancheWorkspaceTreeChangeSignal =
  | { readonly kind: "watched"; readonly revision: number }
  | { readonly kind: "unwatched"; readonly reason: "armed" | "unsupported" | "cooldown" }

/** The two things this module needs from a watcher; `fs.FSWatcher` satisfies it, and so does a test double. */
export type CodevalancheWorkspaceTreeWatcher = {
  close(): void
  on(event: "error", listener: (error: Error) => void): unknown
}

export type CodevalancheWorkspaceTreeWatchFn = (
  root: string,
  options: { recursive: boolean; persistent: boolean },
  listener: (event: string, filename: string | Buffer | null) => void,
) => CodevalancheWorkspaceTreeWatcher

/** A path's change time (ctime, ms); rejects or answers NaN when it cannot be read. */
export type CodevalancheWorkspaceTreeChangeTimeFn = (absolutePath: string) => Promise<number>

export const CODEVALANCHE_WORKSPACE_TREE_MAX_WATCHED_ROOTS = 32
export const CODEVALANCHE_WORKSPACE_TREE_WATCH_RETRY_MS = 60_000
/**
 * #167 (N21): `change` names kept per root until a read verifies them. Past it
 * they count as one change instead (one walk), so an agent reading thousands of
 * files between two reads costs a bounded set, never an unbounded one.
 */
export const CODEVALANCHE_WORKSPACE_TREE_MAX_PENDING_CHANGES = 2_048
/**
 * #167 (N21): a ctime this close to the hand-out is not trusted to predate it.
 * File times and Date.now() read the same system clock to within milliseconds
 * on a local volume (measured: an edit's ctime 1-2 ms after the call began);
 * the margin covers coarse timestamp ticks and clock slewing, and costs at most
 * one extra walk for a file changed just before a read and read again later.
 */
export const CODEVALANCHE_WORKSPACE_TREE_CHANGE_TIME_MARGIN_MS = 2_000
/** Change times read at once by one verification: a bounded fan-out on the thread pool. */
const VERIFY_CHUNK = 64

/** When a counter value was first handed out: the wall clock file times are compared with, and a monotonic one to notice the wall clock moving. */
type HandedOut = { readonly wallMs: number; readonly monotonicMs: number }

type WatchedRoot = {
  watcher: CodevalancheWorkspaceTreeWatcher
  revision: number
  lastObservedAt: number
  /** Set by the first observation that answers `revision`; null until then, and again after each bump. */
  handedOut: HandedOut | null
  /** Root-relative names of the `change` events heard since `handedOut`, verified by the next settle. */
  readonly pending: Set<string>
  verifying: Promise<void> | null
  /** False for a network root: its file times come from another machine's clock, so every `change` counts. */
  readonly verifyByChangeTime: boolean
  readonly changeTime: CodevalancheWorkspaceTreeChangeTimeFn
  readonly now: () => number
  readonly monotonicNow: () => number
}

const watchedRoots = new Map<string, WatchedRoot>()
const failedRoots = new Map<string, { retryAfter: number }>()
/** Where a root's next watcher starts counting: one past the last revision of its previous one. */
const revisionFloors = new Map<string, number>()

/**
 * #167: whether a watcher this module arms already records changes when the
 * arming observation returns, so a walk that starts afterwards can be keyed by
 * the counter at once. On Windows `fs.watch` issues ReadDirectoryChangesW
 * inside the call and the system buffers every change from then on. On macOS
 * FSEvents starts the stream later, on libuv's own thread, so a change in that
 * gap would bump no counter; there, and on platforms not measured, the arming
 * read's walk is not keyed by one.
 */
export function isCodevalancheWorkspaceTreeWatchLiveOnArm(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32"
}

/**
 * #167 (N21): what git's ignore query (`workspaceGitIgnoredPaths.ts`) reads
 * inside `.git`, so a change there can change which entries the tree marks
 * ignored: the index (what is tracked, and so which folders git collapses), the
 * repository's own exclude file, and `.git` itself appearing or going. The
 * folders count only when they come or go: their own `change` is a child coming
 * or going, which that child reports. Lower case: Windows names are
 * case-insensitive, and git writes these names in lower case.
 */
const GIT_IGNORE_AUTHORITY_PATHS = new Set([".git", ".git/index", ".git/info", ".git/info/exclude"])
const GIT_IGNORE_AUTHORITY_FOLDERS = new Set([".git", ".git/info"])

/** The event's root-relative name with `/` separators, or null when it has none. */
function relativeEventPath(filename: string | Buffer | null | undefined): string | null {
  if (filename === null || filename === undefined) return null
  return String(filename).replace(/\\/g, "/").replace(/^\/+/u, "") || null
}

/** A change the displayed tree could show. Generated and internal paths are invisible there, so they do not count. */
export function isCodevalancheWorkspaceTreeRelevantChange(filename: string | Buffer | null | undefined): boolean {
  const relative = relativeEventPath(filename)
  if (relative === null) return true
  if (GIT_IGNORE_AUTHORITY_PATHS.has(relative.toLowerCase())) return true
  if (isCodevalancheWorkspaceCredentialOrInternalPath(relative)) return false
  let parent = ""
  for (const segment of relative.split("/")) {
    if (isCodevalancheWorkspaceGeneratedDirectoryName(segment, parent)) return false
    parent = parent ? `${parent}/${segment}` : segment
  }
  return true
}

/**
 * What one watcher event means for the tree (#167, N21): "count" bumps the
 * counter at once, "verify" is a `change` the next read checks against its
 * target's ctime, "ignore" is invisible in the tree. An event without a name
 * counts: it cannot be checked, and it is also how libuv on Windows reports
 * that the system's buffer overflowed and changes were lost (measured: 6,000
 * creates while the loop was blocked arrived as one nameless `change`).
 */
/** A generated-name leaf may be an authored file; only its parents are known directories. */
function mayBeAuthoredGeneratedLeaf(filename: string | Buffer | null | undefined): boolean {
  const relative = relativeEventPath(filename)
  if (!relative || isCodevalancheWorkspaceCredentialOrInternalPath(relative)) return false
  const parts = relative.split("/")
  const leaf = parts.pop() ?? ""
  const parent = parts.join("/")
  return (!parent || isCodevalancheWorkspaceTreeRelevantChange(parent)) &&
    isCodevalancheWorkspaceGeneratedDirectoryName(leaf, parent)
}
export function classifyCodevalancheWorkspaceTreeWatchEvent(
  event: string,
  filename: string | Buffer | null | undefined,
): "count" | "verify" | "ignore" {
  const relative = relativeEventPath(filename)
  if (relative === null) return "count"
  if (!isCodevalancheWorkspaceTreeRelevantChange(relative)) return "ignore"
  if (event !== "change") return "count"
  return GIT_IGNORE_AUTHORITY_FOLDERS.has(relative.toLowerCase()) ? "ignore" : "verify"
}

/**
 * A UNC root (`\\server\share`, `\\?\UNC\...`): its file times are stamped by
 * another machine's clock, which can lag this one by more than the margin, so a
 * ctime there cannot prove a change came before a hand-out. Local and
 * `\\?\C:\` roots are verified. (A mapped drive letter cannot be told apart
 * here; its skew is bounded by the tree cache's TTL.)
 */
function isNetworkRoot(root: string): boolean {
  return /^\\\\(?![?.]\\[a-z]:)/iu.test(root)
}

async function readChangeTime(absolutePath: string): Promise<number> {
  return (await lstat(/*turbopackIgnore: true*/ absolutePath)).ctimeMs
}

/** A filename that is an absolute path names the watched directory itself, not something inside it. */
function isEventAboutTheRootItself(filename: string | Buffer | null | undefined): boolean {
  if (filename === null || filename === undefined) return false
  const text = String(filename)
  return text.startsWith("\\\\?\\") || path.isAbsolute(text)
}

/**
 * Lets go of a root's watcher before the caller renames or deletes that root, so
 * the platform never holds a handle on a directory that is about to move. Safe
 * to call for a root that was never watched.
 */
export function releaseCodevalancheWorkspaceTreeWatcher(workspaceRoot: string): void {
  closeWatchedRoot(path.resolve(workspaceRoot))
}

export function observeCodevalancheWorkspaceTreeChangeSignal(
  workspaceRoot: string,
  deps: {
    watch?: CodevalancheWorkspaceTreeWatchFn
    now?: () => number
    exists?: (root: string) => boolean
    /** #167 (N21): read when a `change` is verified; the defaults are lstat's ctime and performance.now(). */
    changeTime?: CodevalancheWorkspaceTreeChangeTimeFn
    monotonicNow?: () => number
  } = {},
): CodevalancheWorkspaceTreeChangeSignal {
  const key = path.resolve(workspaceRoot)
  const now = deps.now ?? Date.now
  const observedAt = now()

  const live = watchedRoots.get(key)
  if (live) {
    live.lastObservedAt = observedAt
    // The first answer of this value: every walk keyed by it starts from here on.
    live.handedOut ??= { wallMs: observedAt, monotonicMs: live.monotonicNow() }
    return { kind: "watched", revision: live.revision }
  }

  const failed = failedRoots.get(key)
  if (failed && failed.retryAfter > observedAt) return { kind: "unwatched", reason: "cooldown" }
  failedRoots.delete(key)

  const watch = deps.watch ?? (fsWatch as unknown as CodevalancheWorkspaceTreeWatchFn)
  const exists = deps.exists ?? existsSync
  let entry: WatchedRoot | null = null
  try {
    const watcher = watch(key, { recursive: true, persistent: false }, (event, filename) => {
      if (!entry) return
      // On Windows a watcher whose root was deleted or renamed does not die: it
      // reports the root's own (\\?\-prefixed) path over and over, forever. That
      // event shape never describes a child, so it is the signal to check the root
      // and let go of it; the next read walks and re-arms after the cooldown.
      if (isEventAboutTheRootItself(filename)) {
        if (!exists(key)) retireWatchedRoot(key, now() + CODEVALANCHE_WORKSPACE_TREE_WATCH_RETRY_MS)
        else countChange(entry)
        return
      }
      // No fs work here: under a storm of reads this runs once per event.
      const verdict = classifyCodevalancheWorkspaceTreeWatchEvent(event, filename)
      if (verdict === "count") countChange(entry)
      else if (verdict === "verify" || mayBeAuthoredGeneratedLeaf(filename)) {
        keepChangeToVerify(entry, String(filename))
      }
    })
    entry = {
      watcher,
      revision: revisionFloors.get(key) ?? 0,
      lastObservedAt: observedAt,
      handedOut: null,
      pending: new Set(),
      verifying: null,
      verifyByChangeTime: !isNetworkRoot(key),
      changeTime: deps.changeTime ?? readChangeTime,
      now,
      monotonicNow: deps.monotonicNow ?? (() => performance.now()),
    }
    watcher.on("error", () => {
      // A dying watcher must never crash the server: forget it, walk on the next
      // read, and try to arm again after the cooldown.
      retireWatchedRoot(key, now() + CODEVALANCHE_WORKSPACE_TREE_WATCH_RETRY_MS)
    })
  } catch {
    failedRoots.set(key, { retryAfter: observedAt + CODEVALANCHE_WORKSPACE_TREE_WATCH_RETRY_MS })
    return { kind: "unwatched", reason: "unsupported" }
  }

  evictLeastRecentlyObserved(CODEVALANCHE_WORKSPACE_TREE_MAX_WATCHED_ROOTS - 1)
  watchedRoots.set(key, entry)
  return { kind: "unwatched", reason: "armed" }
}

/**
 * #167 (N21): checks the `change` events a watched root heard since its counter
 * was handed out, and bumps the counter when one of them is a real change. The
 * tree read awaits it before it observes, so an event heard before the read
 * began is counted or cleared by the time the read takes its key; a no-op for a
 * root no watcher covers and for a quiet one.
 *
 * Two reads at once share one verification: the second waits for the first's
 * instead of observing while a real change may still be pending. Bounded in
 * rounds, so a storm of new events cannot hold a read forever; what arrives
 * during its last round arrived after the read began, which the next read
 * checks.
 */
export async function settleCodevalancheWorkspaceTreeChangeSignal(workspaceRoot: string): Promise<void> {
  const key = path.resolve(workspaceRoot)
  for (let round = 0; round < 4; round += 1) {
    const entry = watchedRoots.get(key)
    if (!entry) return
    if (!entry.verifying) {
      if (entry.pending.size === 0) return
      entry.verifying = verifyPendingChanges(key, entry)
        // Never fails a tree read: what could not be verified counts.
        .catch(() => { if (watchedRoots.get(key) === entry) countChange(entry) })
        .finally(() => { entry.verifying = null })
    }
    await entry.verifying
  }
}

function countChange(entry: WatchedRoot): void {
  entry.revision += 1
  // Nothing is keyed by the new value yet, and whatever was pending happened
  // before it: the first walk keyed by it sees all of that.
  entry.handedOut = null
  entry.pending.clear()
}

function keepChangeToVerify(entry: WatchedRoot, filename: string): void {
  // Before the current value is handed out no walk is keyed by it; the first
  // one starts later and sees whatever this event reports.
  if (entry.handedOut === null) return
  if (entry.pending.size >= CODEVALANCHE_WORKSPACE_TREE_MAX_PENDING_CHANGES && !entry.pending.has(filename)) {
    countChange(entry)
    return
  }
  entry.pending.add(filename)
}

/**
 * A pending `change` is a real one unless its target's ctime is older than the
 * hand-out by the margin: a walk keyed by the value started after the hand-out,
 * so it already listed and sized whatever changed before (a write through a
 * handle still open is visible to stat at once, and on Windows its event only
 * arrives when the handle closes). Anything that cannot be shown older counts:
 * a target that is gone or cannot be read, a ctime the volume does not keep
 * (zero, or before 1970), a network root, and a wall clock that moved since the
 * hand-out (the file times and the hand-out would no longer share one clock;
 * a suspend the monotonic clock did not count costs one walk the same way).
 */
async function verifyPendingChanges(key: string, entry: WatchedRoot): Promise<void> {
  const revision = entry.revision
  const handedOut = entry.handedOut
  const names = [...entry.pending]
  entry.pending.clear()
  if (handedOut === null) return
  const mustCount = !entry.verifyByChangeTime || hasWallClockMoved(entry, handedOut)

  const changedBefore = handedOut.wallMs - CODEVALANCHE_WORKSPACE_TREE_CHANGE_TIME_MARGIN_MS
  for (let start = 0; start < names.length; start += VERIFY_CHUNK) {
    const changeTimes = await Promise.all(names.slice(start, start + VERIFY_CHUNK).map(async (name) => {
      const absolute = path.join(/*turbopackIgnore: true*/ key, name)
      if (mayBeAuthoredGeneratedLeaf(name)) {
        try {
          if ((await lstat(absolute)).isDirectory()) return null
        } catch {
          // A deleted or unreadable authored leaf must still invalidate.
          return Number.NaN
        }
      }
      return mustCount ? Number.NaN : entry.changeTime(absolute).catch(() => Number.NaN)
    }))
    // Counted meanwhile (a `rename`), or the watcher is gone (its successor
    // starts above every value this one answered): the rest of this batch
    // happened before a value no walk is keyed by yet.
    if (watchedRoots.get(key) !== entry || entry.revision !== revision) return
    if (changeTimes.some((changeTime) => changeTime !== null && !(changeTime > 0 && changeTime < changedBefore))) {
      countChange(entry)
      return
    }
  }
}

function hasWallClockMoved(entry: WatchedRoot, handedOut: HandedOut): boolean {
  const wallElapsed = entry.now() - handedOut.wallMs
  const monotonicElapsed = entry.monotonicNow() - handedOut.monotonicMs
  return !(Math.abs(wallElapsed - monotonicElapsed) <= CODEVALANCHE_WORKSPACE_TREE_CHANGE_TIME_MARGIN_MS)
}

/** Closes every watcher. For tests and for an orderly shutdown; the next observation arms again. */
export function closeCodevalancheWorkspaceTreeWatchers(): void {
  for (const key of [...watchedRoots.keys()]) closeWatchedRoot(key)
  failedRoots.clear()
}

export function countCodevalancheWorkspaceTreeWatchers(): number {
  return watchedRoots.size
}

function retireWatchedRoot(key: string, retryAfter: number): void {
  closeWatchedRoot(key)
  failedRoots.set(key, { retryAfter })
}

function closeWatchedRoot(key: string): void {
  const entry = watchedRoots.get(key)
  if (!entry) return
  watchedRoots.delete(key)
  // Kept after the watcher is gone (one number per root ever watched), so the
  // root's next watcher never answers a revision this one already answered.
  revisionFloors.set(key, entry.revision + 1)
  try {
    entry.watcher.close()
  } catch {
    // Already closed by the platform; nothing else to release.
  }
}

function evictLeastRecentlyObserved(keep: number): void {
  while (watchedRoots.size > keep) {
    let oldestKey: string | null = null
    let oldestAt = Number.POSITIVE_INFINITY
    for (const [key, entry] of watchedRoots) {
      if (entry.lastObservedAt < oldestAt) {
        oldestAt = entry.lastObservedAt
        oldestKey = key
      }
    }
    if (oldestKey === null) return
    closeWatchedRoot(oldestKey)
  }
}
