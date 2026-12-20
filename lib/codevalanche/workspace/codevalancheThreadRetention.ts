/**
 * Retention POLICY for Codevalanche threads and their managed worktrees.
 *
 * This module CLASSIFIES. It never archives, never deletes, never touches a
 * filesystem or a git worktree. Every export is a pure function of its
 * arguments; the only thing it produces is a verdict and a reason.
 *
 * Two defects shape every rule below, and both have already happened:
 *
 * 1. A retention pass that HID threads. Recovering them needed a dedicated
 *    migration that rewrote the authoritative event log, because the rows
 *    themselves had already been marked deleted. That is why archival replaced
 *    hiding: an archived thread stays listable and restorable, so a wrong
 *    retention decision costs a click instead of a migration. Nothing here can
 *    ever classify a thread as `prunable` -- threads are archivable at most.
 *
 * 2. Worktree removal that followed a junction. On Windows, removing a worktree
 *    whose `node_modules` is a junction walks THROUGH the junction and deletes
 *    the junction's TARGET. That is a data-loss bug in the executor, not in the
 *    policy, which is exactly why the policy refuses to hand an executor
 *    anything it cannot justify: unknown ownership is always `keep`, a
 *    `KEEP-*.md` marker always wins, and every `prunable` verdict carries
 *    `requiresConfirmation: true` plus the preconditions an executor must meet.
 *
 * Totality is a hard requirement: every input shape -- missing timestamps,
 * future timestamps, malformed records, a broken clock -- yields a verdict with
 * a non-empty reason. A classifier that throws is a classifier that gets
 * wrapped in a try/catch whose catch branch invents a decision.
 */

export type CodevalancheRetentionVerdict =
  | { readonly kind: "keep"; readonly reason: string }
  | { readonly kind: "archivable"; readonly reason: string }
  | { readonly kind: "prunable"; readonly reason: string; readonly requiresConfirmation: true }

/** Accepted clock shapes. Anything else is treated as "no clock" -> keep. */
export type CodevalancheRetentionClock = Date | number | string | null | undefined

const DAY_MS = 24 * 60 * 60 * 1000

/** Matches the donor's 7-day inactivity window. */
export const CODEVALANCHE_THREAD_RETENTION_INACTIVITY_MS = 7 * DAY_MS

/**
 * The most recently archived worktrees stay on disk even once their thread is
 * archived, so "archive then immediately reopen" does not require a restore
 * from a snapshot. Matches the donor's retention count.
 */
export const CODEVALANCHE_ARCHIVED_WORKTREE_RETENTION_COUNT = 15

/**
 * `KEEP-*.md` at a worktree root is this workspace's existing hands-off
 * convention. The pattern is deliberately LENIENT (bare `KEEP.md` counts,
 * case-insensitive): every false positive costs one worktree that survives a
 * sweep, while every false negative costs a worktree someone explicitly asked
 * to keep. Only one of those is recoverable.
 */
export const CODEVALANCHE_RETENTION_KEEP_MARKER_PATTERN = /^KEEP(-.*)?\.md$/iu

/**
 * The opt-in disposal marker, symmetric with KEEP. It is the ONLY route to
 * `prunable` that does not require ownership proof, and a KEEP marker on the
 * same worktree always beats it -- conflicting markers mean a human disagreed
 * with a human, which is never a licence to remove anything.
 */
export const CODEVALANCHE_RETENTION_RETIRED_MARKER_PATTERN = /^RETIRED(-.*)?\.md$/iu

/**
 * Run states that mean "idle enough to archive". Anything outside this set --
 * including a state this build has never heard of -- is treated as busy. A new
 * run state shipped by another surface must not silently become archivable
 * here just because this module has not been taught about it yet.
 */
const IDLE_RUN_STATES: ReadonlySet<string> = new Set([
  "",
  "idle",
  "completed",
  "complete",
  "done",
  "failed",
  "error",
  "cancelled",
  "canceled",
  "stopped",
])

const BUSY_RUN_STATES: ReadonlySet<string> = new Set([
  "starting",
  "running",
  "queued",
  "pending",
  "paused",
  "awaiting_approval",
  "awaiting-approval",
])

/**
 * The only thread state retention reads. Structural on purpose so a projection
 * row, a desktop thread record and a test fixture all satisfy it without this
 * module importing a schema -- and so the policy stays importable from
 * `node --test` with no runtime dependencies at all.
 */
export interface CodevalancheRetentionThread {
  readonly id: string
  readonly title?: string | null | undefined
  readonly createdAt?: string | null | undefined
  readonly updatedAt?: string | null | undefined
  readonly latestUserMessageAt?: string | null | undefined
  /**
   * When the thread was last marked read. A read receipt no longer moves
   * `updatedAt` (2026-10-07), and it always counted toward this clock through
   * it, so it is read here directly.
   */
  readonly readAt?: string | null | undefined
  readonly archivedAt?: string | null | undefined
  readonly deletedAt?: string | null | undefined
  readonly pinned?: boolean | null | undefined
  readonly runState?: string | null | undefined
  readonly hasPendingApprovals?: boolean | null | undefined
  readonly hasPendingUserInput?: boolean | null | undefined
  readonly protectedByAutomationId?: string | null | undefined
  readonly worktreePath?: string | null | undefined
}

/** The only worktree state retention reads. */
export interface CodevalancheRetentionWorktree {
  readonly path: string
  readonly ownerThreadId?: string | null | undefined
  /**
   * Root-level file names observed by whoever scanned the worktree. Full paths
   * are accepted too: a scanner that returns `C:\...\KEEP-X.md` instead of
   * `KEEP-X.md` must not silently match nothing and turn a protected worktree
   * into a removal candidate.
   */
  readonly markerFiles?: readonly string[] | null | undefined
  readonly hasUncommittedChanges?: boolean | null | undefined
  readonly isLocked?: boolean | null | undefined
  readonly isPrimaryWorkspaceRoot?: boolean | null | undefined
}

function keep(reason: string): CodevalancheRetentionVerdict {
  return { kind: "keep", reason }
}

function archivable(reason: string): CodevalancheRetentionVerdict {
  return { kind: "archivable", reason }
}

/**
 * The single construction site for a `prunable` verdict. `requiresConfirmation`
 * is written here and nowhere else, and the type pins it to the literal `true`,
 * so no caller and no future branch can mint a prunable verdict that an
 * executor is allowed to act on unattended.
 */
function prunable(reason: string): CodevalancheRetentionVerdict {
  return { kind: "prunable", reason, requiresConfirmation: true }
}

// Generic on purpose: narrowing to a bare `Record<string, unknown>` would ERASE
// the caller's own type, and every downstream use would then need a cast that
// silently re-admits the malformed value this guard exists to reject.
function isRecord<T>(value: T): value is T & Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function readText(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function toEpochMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  const text = readText(value)
  if (text === null) return null
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Never trust a single timestamp: a forked or handed-off thread inherits the
 * source conversation's message timestamps, so `latestUserMessageAt` can
 * predate the thread's own creation. The NEWEST signal wins, so a thread is
 * only swept when every timestamp we hold is past the cutoff.
 */
export function codevalancheThreadLastActivityMs(thread: CodevalancheRetentionThread): number | null {
  if (!isRecord(thread)) return null
  let latestMs: number | null = null
  for (const candidate of [thread.latestUserMessageAt, thread.updatedAt, thread.readAt, thread.createdAt]) {
    const ms = toEpochMs(candidate)
    if (ms === null) continue
    if (latestMs === null || ms > latestMs) latestMs = ms
  }
  return latestMs
}

function markerBasename(value: unknown): string | null {
  const text = readText(value)
  if (text === null) return null
  const segments = text.split(/[\\/]+/u)
  const basename = segments[segments.length - 1] ?? ""
  return basename.length > 0 ? basename : null
}

function hasMarker(
  markerFiles: readonly string[] | null | undefined,
  pattern: RegExp,
): string | null {
  if (!Array.isArray(markerFiles)) return null
  for (const entry of markerFiles) {
    const basename = markerBasename(entry)
    if (basename !== null && pattern.test(basename)) return basename
  }
  return null
}

function describeDuration(ms: number): string {
  if (ms >= DAY_MS) {
    const days = Math.round(ms / DAY_MS)
    return days === 1 ? "1 day" : days + " days"
  }
  const hours = Math.max(1, Math.round(ms / (60 * 60 * 1000)))
  return hours === 1 ? "1 hour" : hours + " hours"
}

function isThreadBusy(thread: CodevalancheRetentionThread): string | null {
  if (thread.hasPendingApprovals === true) return "an approval is still pending"
  if (thread.hasPendingUserInput === true) return "it is still waiting on user input"
  const runState = readText(thread.runState)?.toLowerCase() ?? ""
  if (BUSY_RUN_STATES.has(runState)) return "its run state is " + runState
  if (!IDLE_RUN_STATES.has(runState)) {
    return "its run state " + runState + " is not recognised as idle"
  }
  return null
}

/**
 * Classify one thread. The result is `keep` or `archivable` -- NEVER `prunable`.
 * Retention does not remove thread data; the recovery migration that had to
 * rewrite an event log to undo an earlier sweep is the whole reason.
 */
export function classifyCodevalancheThreadRetention(
  thread: CodevalancheRetentionThread,
  now: CodevalancheRetentionClock,
  inactivityMs: number = CODEVALANCHE_THREAD_RETENTION_INACTIVITY_MS,
): CodevalancheRetentionVerdict {
  if (!isRecord(thread)) return keep("the thread record is not an object, so nothing can be judged")
  if (readText(thread.id) === null) {
    return keep("the thread has no id, so no archive command could address it")
  }
  if (readText(thread.deletedAt) !== null) {
    return keep("the thread is already deleted; retention never acts on deleted threads")
  }
  if (readText(thread.archivedAt) !== null) {
    return keep("the thread is already archived, which is an explicit keep-it-out-of-my-way signal")
  }
  if (thread.pinned === true) return keep("the thread is pinned")
  if (readText(thread.protectedByAutomationId) !== null) {
    return keep("an enabled automation still continues this thread")
  }
  const busyReason = isThreadBusy(thread)
  if (busyReason !== null) return keep("the thread is busy: " + busyReason)

  const nowMs = toEpochMs(now)
  if (nowMs === null) return keep("no usable clock was supplied, so no age can be computed")
  const windowMs = Number.isFinite(inactivityMs) && inactivityMs > 0
    ? inactivityMs
    : CODEVALANCHE_THREAD_RETENTION_INACTIVITY_MS
  const lastActivityMs = codevalancheThreadLastActivityMs(thread)
  if (lastActivityMs === null) {
    return keep("the thread carries no usable activity timestamp, so its age is unknown")
  }
  if (lastActivityMs > nowMs - windowMs) {
    // A future timestamp lands here too, and that is deliberate: clock skew must
    // not be allowed to make a thread look older than it is.
    return keep("the thread was active within the last " + describeDuration(windowMs))
  }
  return archivable(
    "the thread has been inactive for more than " + describeDuration(windowMs)
      + "; archiving keeps it listable and restorable",
  )
}

interface ThreadOwnershipIndex {
  readonly threadsById: ReadonlyMap<string, CodevalancheRetentionThread[]>
  readonly threadsByWorktreePath: ReadonlyMap<string, CodevalancheRetentionThread[]>
}

/**
 * Path comparison has to survive Windows: the same worktree reaches the policy
 * as `C:\x\y` from one scanner and `C:/x/y` from another, and case differs
 * between a shell and a git listing. A comparison that misses is not a harmless
 * miss -- it means "no thread owns this path", which is the input that makes a
 * worktree look unowned.
 */
function normalizeWorktreePath(value: unknown): string | null {
  const text = readText(value)
  if (text === null) return null
  const unified = text.replace(/[\\/]+/gu, "/").replace(/\/+$/u, "")
  return (unified.length > 0 ? unified : "/").toLowerCase()
}

function buildThreadOwnershipIndex(
  threads: readonly CodevalancheRetentionThread[] | null | undefined,
): ThreadOwnershipIndex {
  const threadsById = new Map<string, CodevalancheRetentionThread[]>()
  const threadsByWorktreePath = new Map<string, CodevalancheRetentionThread[]>()
  if (!Array.isArray(threads)) return { threadsById, threadsByWorktreePath }
  for (const thread of threads) {
    if (!isRecord(thread)) continue
    const id = readText(thread.id)
    if (id !== null) {
      const bucket = threadsById.get(id) ?? []
      bucket.push(thread)
      threadsById.set(id, bucket)
    }
    const worktreePath = normalizeWorktreePath(thread.worktreePath)
    if (worktreePath !== null) {
      const bucket = threadsByWorktreePath.get(worktreePath) ?? []
      bucket.push(thread)
      threadsByWorktreePath.set(worktreePath, bucket)
    }
  }
  return { threadsById, threadsByWorktreePath }
}

function classifyWorktreeWithIndex(
  worktree: CodevalancheRetentionWorktree,
  index: ThreadOwnershipIndex,
  now: CodevalancheRetentionClock,
): CodevalancheRetentionVerdict {
  if (!isRecord(worktree)) {
    return keep("the worktree record is not an object, so nothing can be judged")
  }
  const path = readText(worktree.path)
  if (path === null) return keep("the worktree has no path, so nothing could be addressed")

  // The KEEP marker is checked FIRST and beats every other signal, including
  // age, ownership, and an explicit RETIRED marker on the same worktree.
  const keepMarker = hasMarker(worktree.markerFiles, CODEVALANCHE_RETENTION_KEEP_MARKER_PATTERN)
  if (keepMarker !== null) {
    return keep(keepMarker + " at the worktree root marks it hands-off, whatever its age")
  }
  if (worktree.isPrimaryWorkspaceRoot === true) {
    return keep("this is the primary workspace root, which is never a retention candidate")
  }
  if (worktree.isLocked === true) return keep("the worktree is locked")
  if (worktree.hasUncommittedChanges === true) {
    return keep("the worktree has uncommitted changes that nobody has reviewed")
  }

  const retiredMarker = hasMarker(worktree.markerFiles, CODEVALANCHE_RETENTION_RETIRED_MARKER_PATTERN)
  if (retiredMarker !== null) {
    return prunable(
      retiredMarker
        + " at the worktree root explicitly retires it, and it is clean, unlocked and not the workspace root",
    )
  }

  const ownerThreadId = readText(worktree.ownerThreadId)
  if (ownerThreadId === null) {
    return keep("no owning thread is recorded, so ownership is unknown")
  }
  const owners = index.threadsById.get(ownerThreadId) ?? []
  if (owners.length === 0) {
    return keep("the owning thread " + ownerThreadId + " is not in the supplied thread set")
  }
  if (owners.length > 1) {
    return keep("the id " + ownerThreadId + " matches more than one thread, so ownership is ambiguous")
  }
  const normalizedPath = normalizeWorktreePath(path)
  const claimants = normalizedPath === null
    ? []
    : (index.threadsByWorktreePath.get(normalizedPath) ?? [])
  const claimantIds = new Set(
    claimants.map((thread) => readText(thread.id)).filter((id): id is string => id !== null),
  )
  if (claimantIds.size > 1) {
    return keep("more than one thread records this worktree path, so ownership is ambiguous")
  }
  if (claimantIds.size === 1 && !claimantIds.has(ownerThreadId)) {
    return keep("a different thread records this worktree path than the one that claims to own it")
  }

  const owner = owners[0] as CodevalancheRetentionThread
  const archivedAt = readText(owner.archivedAt)
  if (archivedAt === null) {
    if (readText(owner.deletedAt) !== null) {
      // Deleted-but-never-archived is exactly the state the recovery migration
      // had to repair. Reclaiming its worktree would compound that mistake with
      // one that no migration can undo.
      return keep(
        "the owning thread " + ownerThreadId
          + " is deleted but was never archived, so its worktree is not safely attributable",
      )
    }
    return keep("the owning thread " + ownerThreadId + " is still active")
  }
  const busyReason = isThreadBusy(owner)
  if (busyReason !== null) {
    return keep("the owning thread " + ownerThreadId + " is archived but still busy: " + busyReason)
  }
  if (owner.pinned === true) return keep("the owning thread " + ownerThreadId + " is pinned")
  const nowMs = toEpochMs(now)
  const archivedAtMs = toEpochMs(archivedAt)
  if (nowMs !== null && archivedAtMs !== null && archivedAtMs > nowMs) {
    return keep(
      "the owning thread " + ownerThreadId
        + " reports an archive time in the future, so the clock cannot be trusted",
    )
  }
  return prunable(
    "the owning thread " + ownerThreadId + " was archived at " + archivedAt
      + " and the worktree is clean, unlocked and unambiguously its own",
  )
}

/**
 * Classify one worktree against the threads that might own it. `threads` is the
 * candidate set, not a filtered set: a worktree whose owner is absent from it
 * is `keep`, because "I could not find the owner" and "the owner is gone" are
 * indistinguishable from here.
 */
export function classifyCodevalancheWorktreeRetention(
  worktree: CodevalancheRetentionWorktree,
  threads: readonly CodevalancheRetentionThread[] | null | undefined,
  now: CodevalancheRetentionClock,
): CodevalancheRetentionVerdict {
  return classifyWorktreeWithIndex(worktree, buildThreadOwnershipIndex(threads), now)
}

export interface CodevalancheRetentionSweepInput {
  readonly threads?: readonly CodevalancheRetentionThread[] | null | undefined
  readonly worktrees?: readonly CodevalancheRetentionWorktree[] | null | undefined
  readonly now?: CodevalancheRetentionClock
  readonly inactivityMs?: number | null | undefined
  readonly keepMostRecentArchivedWorktrees?: number | null | undefined
}

export interface CodevalancheRetentionPlanEntry {
  readonly kind: "thread" | "worktree"
  readonly id: string
  readonly verdict: CodevalancheRetentionVerdict
}

export interface CodevalancheRetentionRemovalPreview {
  readonly path: string
  readonly ownerThreadId: string | null
  readonly reason: string
}

export interface CodevalancheRetentionSweepPlan {
  readonly generatedAt: string | null
  readonly threads: readonly CodevalancheRetentionPlanEntry[]
  readonly worktrees: readonly CodevalancheRetentionPlanEntry[]
  readonly counts: {
    readonly keep: number
    readonly archivable: number
    readonly prunable: number
  }
  readonly archivableThreadIds: readonly string[]
  /** What an executor WOULD remove. This plan removes nothing. */
  readonly wouldRemove: readonly CodevalancheRetentionRemovalPreview[]
  readonly requiresConfirmation: boolean
  readonly blockers: readonly string[]
  readonly executorPreconditions: readonly string[]
}

/**
 * What an executor must satisfy BEFORE acting on a `prunable` entry. Carried in
 * the plan rather than left in a doc, because the plan is the thing that gets
 * handed to whoever does the removing.
 */
export const CODEVALANCHE_RETENTION_EXECUTOR_PRECONDITIONS: readonly string[] = [
  "Re-confirm every verdict against live state; a plan is a snapshot, and the worktree may have been reused since.",
  "Obtain explicit human confirmation for each prunable entry -- no prunable verdict is self-authorising.",
  "Take a restorable snapshot of the worktree BEFORE removal, and verify the snapshot exists on disk.",
  "Windows junction hazard: node_modules inside a managed worktree is commonly a junction, and worktree removal follows it and deletes the junction's TARGET. Detach or exclude reparse points first, or remove with a tool that does not traverse them.",
  "Never remove the primary workspace root, and never remove a worktree carrying a KEEP-*.md marker even if this plan predates the marker.",
  "Stop the whole sweep on the first unexpected failure; a partially applied removal pass is unreviewable.",
]

/**
 * Build a reviewable sweep plan. Pure: it reads the inputs and returns a
 * description. It does not archive, remove, snapshot, or touch the filesystem.
 */
export function planCodevalancheRetentionSweep(
  input: CodevalancheRetentionSweepInput,
): CodevalancheRetentionSweepPlan {
  const safeInput: CodevalancheRetentionSweepInput = isRecord(input) ? input : {}
  const threads = Array.isArray(safeInput.threads) ? safeInput.threads : []
  const worktrees = Array.isArray(safeInput.worktrees) ? safeInput.worktrees : []
  const now = safeInput.now
  const nowMs = toEpochMs(now)
  const inactivityMs = typeof safeInput.inactivityMs === "number"
      && Number.isFinite(safeInput.inactivityMs)
      && safeInput.inactivityMs > 0
    ? safeInput.inactivityMs
    : CODEVALANCHE_THREAD_RETENTION_INACTIVITY_MS
  const retentionCount = typeof safeInput.keepMostRecentArchivedWorktrees === "number"
      && Number.isFinite(safeInput.keepMostRecentArchivedWorktrees)
      && safeInput.keepMostRecentArchivedWorktrees >= 0
    ? Math.floor(safeInput.keepMostRecentArchivedWorktrees)
    : CODEVALANCHE_ARCHIVED_WORKTREE_RETENTION_COUNT

  const blockers: string[] = []
  if (nowMs === null) {
    blockers.push("No usable clock was supplied, so every age-based verdict falls back to keep.")
  }

  const threadEntries: CodevalancheRetentionPlanEntry[] = []
  const archivableThreadIds: string[] = []
  for (const [position, thread] of threads.entries()) {
    const verdict = classifyCodevalancheThreadRetention(thread, now, inactivityMs)
    const id = (isRecord(thread) ? readText(thread.id) : null) ?? "thread-at-index-" + position
    threadEntries.push({ kind: "thread", id, verdict })
    if (verdict.kind === "archivable") archivableThreadIds.push(id)
  }

  const index = buildThreadOwnershipIndex(threads)

  // A path listed twice is an inventory this policy cannot reason about: the two
  // entries may disagree, and acting on either could remove a directory the
  // other entry protects.
  const inventoryCountByPath = new Map<string, number>()
  for (const worktree of worktrees) {
    const normalized = isRecord(worktree) ? normalizeWorktreePath(worktree.path) : null
    if (normalized === null) continue
    inventoryCountByPath.set(normalized, (inventoryCountByPath.get(normalized) ?? 0) + 1)
  }

  const classified = worktrees.map((worktree, position) => {
    const path = (isRecord(worktree) ? readText(worktree.path) : null)
      ?? "worktree-at-index-" + position
    const normalized = isRecord(worktree) ? normalizeWorktreePath(worktree.path) : null
    const duplicated = normalized !== null && (inventoryCountByPath.get(normalized) ?? 0) > 1
    const verdict = duplicated
      ? keep("the inventory lists this worktree path more than once, so it is ambiguous")
      : classifyWorktreeWithIndex(worktree, index, now)
    const ownerThreadId = isRecord(worktree) ? readText(worktree.ownerThreadId) : null
    const owner = ownerThreadId === null ? null : (index.threadsById.get(ownerThreadId) ?? [])[0]
    return {
      path,
      ownerThreadId,
      archivedAt: owner ? readText(owner.archivedAt) : null,
      verdict,
      position,
    }
  })

  // The donor's shield, kept: the most recently archived worktrees survive the
  // sweep so "archive, change your mind, reopen" costs nothing. Applying it here
  // rather than inside the classifier keeps the shield strictly conservative --
  // it can only turn prunable into keep, never the reverse.
  const shielded = classified
    .filter((entry) => entry.verdict.kind === "prunable" && entry.archivedAt !== null)
    .sort((left, right) => {
      const byArchivedAt = (right.archivedAt ?? "").localeCompare(left.archivedAt ?? "")
      return byArchivedAt !== 0 ? byArchivedAt : left.position - right.position
    })
    .slice(0, retentionCount)
  const shieldedPositions = new Set(shielded.map((entry) => entry.position))

  const worktreeEntries: CodevalancheRetentionPlanEntry[] = []
  const wouldRemove: CodevalancheRetentionRemovalPreview[] = []
  for (const entry of classified) {
    const verdict = shieldedPositions.has(entry.position)
      ? keep(
        "it is among the " + retentionCount
          + " most recently archived worktrees, which are retained so a restore needs no snapshot",
      )
      : entry.verdict
    worktreeEntries.push({ kind: "worktree", id: entry.path, verdict })
    if (verdict.kind === "prunable") {
      wouldRemove.push({
        path: entry.path,
        ownerThreadId: entry.ownerThreadId,
        reason: verdict.reason,
      })
    }
  }

  const allVerdicts = [...threadEntries, ...worktreeEntries].map((entry) => entry.verdict)
  const counts = {
    keep: allVerdicts.filter((verdict) => verdict.kind === "keep").length,
    archivable: allVerdicts.filter((verdict) => verdict.kind === "archivable").length,
    prunable: allVerdicts.filter((verdict) => verdict.kind === "prunable").length,
  }

  return {
    generatedAt: nowMs === null ? null : new Date(nowMs).toISOString(),
    threads: threadEntries,
    worktrees: worktreeEntries,
    counts,
    archivableThreadIds,
    wouldRemove,
    requiresConfirmation: wouldRemove.length > 0,
    blockers,
    executorPreconditions: CODEVALANCHE_RETENTION_EXECUTOR_PRECONDITIONS,
  }
}
