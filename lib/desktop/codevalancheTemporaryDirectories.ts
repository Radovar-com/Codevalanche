/**
 * Codevalanche Desktop — who owns a temporary directory, and when it goes away.
 *
 * THE MEASUREMENT (the reference system, %LOCALAPPDATA%\Temp, 2026-09-05):
 *
 *   32,319  entries in the user's temp directory
 *   30,142  of them named `codevalanche-*`  (93.3%)
 *      606  distinct families
 *
 *   2,230  codevalanche-cli-native-*                (tests)
 *   1,748  codevalanche-sterile-git-<pid>-*         (product)
 *   1,397  codevalanche-automation-store-*          (tests)
 *     979  codevalanche-claude-conformance-test-*   (tests)
 *     880  codevalanche-import-codex-*              (tests)
 *     704  codevalanche-import-claude-*             (tests)
 *     417  codevalanche-agent-audit-*               (tests)
 *     139  codevalanche-agent-append-lock-*         (tests)
 *
 * WHY A SWEEPER AND NOT 978 `finally` BLOCKS. `grep -rn mkdtemp` finds the
 * creation sites: 20 in `lib/`, 978 across 369 files in `tests/`. Every one of
 * those sites can be given a cleanup, and every one of them still leaks the
 * moment the process is killed, crashes, or is cut mid-run — which is exactly
 * how 30,142 of them got there. A per-site `finally` is a cleanup that runs
 * only when nothing went wrong. A sweeper is a cleanup moment that does not
 * depend on the previous process having exited politely, and it is one
 * mechanism that covers all 606 families including the ones nobody has written
 * yet.
 *
 * SO EVERY FAMILY HAS AN OWNER, TWO WAYS:
 *
 *   1. Directories made through `createCodevalancheTemporaryDirectory` carry a
 *      `.codevalanche-temp-owner.json` naming the family and the pid that made
 *      them. A sweep reclaims those the moment that pid is gone — no waiting.
 *   2. Everything else named `codevalanche-*` is reclaimed on age alone, after
 *      a retention window long enough (24 h by default) that no live process is
 *      plausibly still holding it.
 *
 * WHAT IT REFUSES TO TOUCH, ALWAYS:
 *   - anything whose name does not start with `codevalanche-`;
 *   - anything that is not a direct child of the sweep root;
 *   - symlinks and junctions, which are how a sweep of a temp directory turns
 *     into a sweep of somewhere else;
 *   - a directory owned by a pid that is still alive;
 *   - the directory this very process owns.
 *
 * BOUNDED, BECAUSE THE FIRST SWEEP HAS 30,142 THINGS TO LOOK AT. A removal
 * budget and a wall-clock deadline both stop the sweep early and say so; the
 * rest is the next boot's problem. It is scheduled off the boot path and its
 * timer is unref'd, so it can never hold the sidecar open or delay first paint.
 */

import fs from "node:fs/promises"
import { createExclusiveFile } from "../../desktop/bridge/durable-file-io.mjs"
import os from "node:os"
import path from "node:path"

const CODEVALANCHE_TEMPORARY_DIRECTORY_PREFIX = "codevalanche-"
export const CODEVALANCHE_TEMPORARY_OWNER_FILE = ".codevalanche-temp-owner.json"

/** A day. Nothing legitimate holds an unowned temp directory for this long. */
export const DEFAULT_TEMPORARY_RETENTION_MS = 24 * 60 * 60 * 1000
/**
 * A live pid on a directory two weeks old is pid reuse, not a two-week-old run.
 * Without this the one shape that can never be reclaimed is the one that
 * accumulates for ever.
 */
export const TEMPORARY_OWNER_PID_REUSE_HORIZON_MS = 14 * 24 * 60 * 60 * 1000
const DEFAULT_MAX_REMOVALS = 5_000
const DEFAULT_DEADLINE_MS = 30_000
const SCAN_CONCURRENCY = 32
/** A log line is a summary, not an inventory. */
const REPORTED_FAMILY_LIMIT = 8

type CodevalancheTemporaryDirectoryOwner = {
  schemaVersion: 1
  family: string
  pid: number
  createdAt: string
}

type CodevalancheTemporarySweepReason =
  /** The owner file names a pid that is gone. */
  | "owner-dead"
  /** The owner file names a live pid, but the directory predates any plausible run. */
  | "owner-stale"
  /** No owner file, and older than the retention window. */
  | "unowned-expired"

type CodevalancheTemporarySweepCandidate = {
  readonly name: string
  readonly path: string
  readonly family: string
  readonly reason: CodevalancheTemporarySweepReason
  readonly ownerPid: number | null
  readonly ageMs: number
}

type CodevalancheTemporarySweepPlan = {
  readonly root: string
  /** Entries named `codevalanche-*` seen in the root. */
  readonly scanned: number
  readonly candidates: readonly CodevalancheTemporarySweepCandidate[]
  /** Kept because a pid named in the owner file is still running. */
  readonly keptLive: number
  /** Kept because it is younger than the retention window. */
  readonly keptRecent: number
  /** Kept because it is a symlink, or could not be inspected at all. */
  readonly keptUninspectable: number
  readonly truncatedByDeadline: boolean
}

type CodevalancheTemporarySweepReport = {
  readonly root: string
  readonly scanned: number
  readonly removed: number
  readonly failed: number
  readonly keptLive: number
  readonly keptRecent: number
  readonly keptUninspectable: number
  readonly remaining: number
  readonly truncatedByBudget: boolean
  readonly truncatedByDeadline: boolean
  readonly durationMs: number
  readonly families: readonly { readonly family: string; readonly removed: number }[]
  /** How many times the removal loop handed the event loop back. */
  readonly slices: number
  /** How many of those yields were taken because a request was in flight. */
  readonly pausedSlices: number
}

type CodevalancheTemporarySweepOptions = {
  root?: string
  now?: Date
  retentionMs?: number
  maxRemovals?: number
  deadlineMs?: number
  /** Injected by tests; defaults to a `kill(pid, 0)` probe. */
  isProcessAlive?: (pid: number) => boolean
  /**
   * Removals per slice before the loop yields with `setImmediate`. 0 or absent
   * keeps the old uninterrupted loop, which is what every existing caller and
   * test gets unless it asks otherwise.
   */
  sliceRemovals?: number
  /**
   * Consulted once per slice boundary, never mid-removal. `true` makes the
   * sweep wait one more slice before continuing. It is advisory: the deadline
   * and the removal budget still bound the whole sweep, so a process that is
   * never idle finishes late rather than never.
   */
  shouldPause?: () => boolean
  /** Injected by tests. Defaults to `setImmediate`. */
  yieldToEventLoop?: () => Promise<void>
}

/**
 * Makes a temp directory that a later sweep can reclaim without guessing.
 *
 * The owner file is written before the path is handed back, so a caller that
 * crashes on its very next statement still leaves a reclaimable directory.
 */
export async function createCodevalancheTemporaryDirectory(input: {
  family: string
  parent?: string
  now?: Date
}): Promise<string> {
  const family = normalizeFamily(input.family)
  const parent = input.parent ?? os.tmpdir()
  const directory = await fs.mkdtemp(
    /*turbopackIgnore: true*/ path.join(parent, `${CODEVALANCHE_TEMPORARY_DIRECTORY_PREFIX}${family}-`),
  )
  await writeCodevalancheTemporaryDirectoryOwner(directory, family, input.now)
  return directory
}

/**
 * Writes (or restores) the owner receipt on a directory made another way.
 *
 * Separate from creation because a directory can be swept out from under a
 * live process — by the OS, by a cleaner, by this sweeper on another machine's
 * schedule — and re-created by the code that owns it. When that happens the
 * receipt has to come back too, or the re-created directory is unowned and
 * only reclaimable on age.
 */
export async function writeCodevalancheTemporaryDirectoryOwner(
  directory: string,
  family: string,
  now?: Date,
): Promise<void> {
  const owner: CodevalancheTemporaryDirectoryOwner = {
    schemaVersion: 1,
    family: normalizeFamily(family),
    pid: process.pid,
    createdAt: (now ?? new Date()).toISOString(),
  }
  try {
    // `wx`: the first receipt wins. A restore after a sweep must not reset
    // `createdAt`, or a directory can never age past the pid-reuse horizon, and
    // a caller that re-materializes on every request must not pay a write.
    await createExclusiveFile(
      /*turbopackIgnore: true*/ path.join(directory, CODEVALANCHE_TEMPORARY_OWNER_FILE),
      `${JSON.stringify(owner)}\n`,
    )
  } catch {
    // An unowned directory is still swept, on age. Refusing to hand back a
    // working directory because its receipt could not be written would turn a
    // hygiene feature into an outage.
    return
  }
}

/** What a sweep WOULD remove. The same inspection the sweep runs, without the removals. */
export async function planCodevalancheTemporarySweep(
  options: CodevalancheTemporarySweepOptions = {},
): Promise<CodevalancheTemporarySweepPlan> {
  const root = options.root ?? os.tmpdir()
  const now = (options.now ?? new Date()).getTime()
  const retentionMs = options.retentionMs ?? DEFAULT_TEMPORARY_RETENTION_MS
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive
  const deadlineAt = Date.now() + (options.deadlineMs ?? DEFAULT_DEADLINE_MS)

  let names: string[]
  try {
    names = await fs.readdir(/*turbopackIgnore: true*/ root)
  } catch {
    return {
      root,
      scanned: 0,
      candidates: [],
      keptLive: 0,
      keptRecent: 0,
      keptUninspectable: 0,
      truncatedByDeadline: false,
    }
  }

  const targets = names.filter((name) => name.startsWith(CODEVALANCHE_TEMPORARY_DIRECTORY_PREFIX))
  const candidates: CodevalancheTemporarySweepCandidate[] = []
  let keptLive = 0
  let keptRecent = 0
  let keptUninspectable = 0
  let truncatedByDeadline = false
  let scanned = 0
  let cursor = 0

  async function worker() {
    for (;;) {
      if (Date.now() >= deadlineAt) {
        truncatedByDeadline = true
        return
      }
      const index = cursor
      cursor += 1
      const name = targets[index]
      if (name === undefined) return
      scanned += 1
      const verdict = await inspectEntry({ root, name, now, retentionMs, isProcessAlive })
      if (verdict.kind === "candidate") candidates.push(verdict.candidate)
      else if (verdict.kind === "live") keptLive += 1
      else if (verdict.kind === "recent") keptRecent += 1
      else keptUninspectable += 1
    }
  }

  await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, targets.length) }, worker))

  return { root, scanned, candidates, keptLive, keptRecent, keptUninspectable, truncatedByDeadline }
}

/** The cleanup moment. Plans, then removes what the plan allows, within the budget. */
export async function sweepStaleCodevalancheTemporaryDirectories(
  options: CodevalancheTemporarySweepOptions = {},
): Promise<CodevalancheTemporarySweepReport> {
  const startedAt = Date.now()
  const maxRemovals = options.maxRemovals ?? DEFAULT_MAX_REMOVALS
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS
  const deadlineAt = startedAt + deadlineMs
  const plan = await planCodevalancheTemporarySweep(options)

  const removedByFamily = new Map<string, number>()
  let removed = 0
  let failed = 0
  let truncatedByBudget = false
  let truncatedByDeadline = plan.truncatedByDeadline
  let considered = 0
  let slices = 0
  let pausedSlices = 0

  // BOUNDED SLICES.
  //
  // The removals below are sequential `fs.rm(recursive)` calls, and on the
  // the reference profile there were 4 994 of them in one uninterrupted run: 8 256 ms
  // during which libuv's four threadpool threads were never free for anything
  // else in the process. Nothing here is faster now; the loop simply stops
  // owning the pool for eight seconds at a stretch, and gets a place to ask
  // whether it should stand down entirely for a moment.
  const sliceRemovals = Math.max(0, Math.trunc(options.sliceRemovals ?? 0))
  const yieldToEventLoop = options.yieldToEventLoop
    ?? (() => new Promise<void>((resolve) => { setImmediate(resolve) }))
  let sinceYield = 0

  for (const candidate of plan.candidates) {
    if (removed >= maxRemovals) {
      truncatedByBudget = true
      break
    }
    if (Date.now() >= deadlineAt) {
      truncatedByDeadline = true
      break
    }
    if (sliceRemovals > 0 && sinceYield >= sliceRemovals) {
      sinceYield = 0
      slices += 1
      await yieldToEventLoop()
      // Asked at a slice boundary only, so a removal is never abandoned
      // half-done. One extra slice of waiting per check, bounded by the same
      // deadline as everything else: housekeeping yields to the product, but it
      // is not allowed to starve.
      if (options.shouldPause?.() === true && Date.now() < deadlineAt) {
        pausedSlices += 1
        await yieldToEventLoop()
      }
    }
    considered += 1
    sinceYield += 1
    try {
      await fs.rm(/*turbopackIgnore: true*/ candidate.path, { recursive: true, force: true, maxRetries: 2 })
      removed += 1
      removedByFamily.set(candidate.family, (removedByFamily.get(candidate.family) ?? 0) + 1)
    } catch {
      // A directory another process has open, or one the user's antivirus is
      // reading. It stays a candidate for the next sweep; it is never retried
      // in a loop here.
      failed += 1
    }
  }

  return {
    root: plan.root,
    scanned: plan.scanned,
    removed,
    failed,
    keptLive: plan.keptLive,
    keptRecent: plan.keptRecent,
    keptUninspectable: plan.keptUninspectable,
    remaining: plan.candidates.length - considered,
    truncatedByBudget,
    truncatedByDeadline,
    slices,
    pausedSlices,
    durationMs: Date.now() - startedAt,
    families: [...removedByFamily.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .slice(0, REPORTED_FAMILY_LIMIT)
      .map(([family, count]) => ({ family, removed: count })),
  }
}

type EntryVerdict =
  | { kind: "candidate"; candidate: CodevalancheTemporarySweepCandidate }
  | { kind: "live" }
  | { kind: "recent" }
  | { kind: "uninspectable" }

async function inspectEntry(input: {
  root: string
  name: string
  now: number
  retentionMs: number
  isProcessAlive: (pid: number) => boolean
}): Promise<EntryVerdict> {
  const entryPath = path.join(input.root, input.name)
  let stats: Awaited<ReturnType<typeof fs.lstat>>
  try {
    stats = await fs.lstat(/*turbopackIgnore: true*/ entryPath)
  } catch {
    // Gone between the readdir and the lstat, or unreadable. Either way it is
    // not this sweep's to remove.
    return { kind: "uninspectable" }
  }
  // A symlink or a junction in the temp directory is a door out of it. Never
  // walked, never removed: the cost of leaving one is one entry, and the cost
  // of following one is somebody's source tree.
  if (stats.isSymbolicLink()) return { kind: "uninspectable" }

  const ageMs = Math.max(0, input.now - stats.mtimeMs)
  const owner = stats.isDirectory() ? await readOwnerFile(entryPath, input.name) : null

  if (owner) {
    if (owner.pid === process.pid) return { kind: "live" }
    const ownerAgeMs = Math.max(0, input.now - Date.parse(owner.createdAt))
    if (!input.isProcessAlive(owner.pid)) {
      return {
        kind: "candidate",
        candidate: { name: input.name, path: entryPath, family: owner.family, reason: "owner-dead", ownerPid: owner.pid, ageMs: ownerAgeMs },
      }
    }
    if (ownerAgeMs >= TEMPORARY_OWNER_PID_REUSE_HORIZON_MS) {
      return {
        kind: "candidate",
        candidate: { name: input.name, path: entryPath, family: owner.family, reason: "owner-stale", ownerPid: owner.pid, ageMs: ownerAgeMs },
      }
    }
    return { kind: "live" }
  }

  if (ageMs < input.retentionMs) return { kind: "recent" }
  return {
    kind: "candidate",
    candidate: {
      name: input.name,
      path: entryPath,
      family: familyFromName(input.name),
      reason: "unowned-expired",
      ownerPid: null,
      ageMs,
    },
  }
}

async function readOwnerFile(entryPath: string, name: string): Promise<CodevalancheTemporaryDirectoryOwner | null> {
  let source: string
  try {
    source = await fs.readFile(/*turbopackIgnore: true*/ path.join(entryPath, CODEVALANCHE_TEMPORARY_OWNER_FILE), "utf8")
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const owner = parsed as Partial<CodevalancheTemporaryDirectoryOwner>
  if (
    owner.schemaVersion !== 1 ||
    typeof owner.family !== "string" ||
    typeof owner.pid !== "number" ||
    !Number.isInteger(owner.pid) ||
    owner.pid <= 0 ||
    typeof owner.createdAt !== "string" ||
    !Number.isFinite(Date.parse(owner.createdAt))
  ) {
    // An owner file we cannot believe is not an owner file. Falling back to the
    // age rule is the conservative direction: it waits instead of removing.
    return null
  }
  return { schemaVersion: 1, family: owner.family || familyFromName(name), pid: owner.pid, createdAt: owner.createdAt }
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM is a process we are not allowed to signal — which means it exists.
    return (error as NodeJS.ErrnoException)?.code === "EPERM"
  }
}

/**
 * The family a directory belongs to, for the summary line.
 *
 * `codevalanche-sterile-git-12345-AbCdEf` is the sterile-git family, not 1,748
 * families. `mkdtemp` appends its six random characters immediately after the
 * caller's prefix, and every prefix in this codebase ends in `-`, so the last
 * segment is the random suffix and nothing else. Pure-digit segments before it
 * are the pid some prefixes carry. Nothing further is guessed.
 */
export function familyFromName(name: string): string {
  const withoutPrefix = name.startsWith(CODEVALANCHE_TEMPORARY_DIRECTORY_PREFIX)
    ? name.slice(CODEVALANCHE_TEMPORARY_DIRECTORY_PREFIX.length)
    : name
  const segments = withoutPrefix.split("-").filter((segment) => segment.length > 0)
  segments.pop()
  while (segments.length > 1 && /^\d+$/u.test(segments[segments.length - 1] as string)) segments.pop()
  return segments.join("-") || "unknown"
}

function normalizeFamily(family: string): string {
  const normalized = family.trim().replace(/[^A-Za-z0-9-]/gu, "-").replace(/-+/gu, "-").replace(/^-|-$/gu, "")
  if (!normalized) throw new Error("A temporary directory family must have a name.")
  return normalized
}
