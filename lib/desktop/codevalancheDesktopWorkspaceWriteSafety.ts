/**
 * What a native turn did to the workspace, checked around the turn itself.
 *
 * Measured, 2026-09-04 (COMPUTER-USE-TEST-20260904.md, Round 9 addendum): a
 * Codex-harness Gemma run was asked to fix a Tetris page. Its third attempt
 * left `index.html` at 0 bytes and then died on a 502 from the local engine.
 * Nothing put the file back, and nothing in the transcript said the file had
 * been emptied — the run simply ended.
 *
 * Four facts this guard establishes that a `git diff` alone cannot:
 *
 *   1. Files the run CREATED. The desktop diff readers run `git diff HEAD` or
 *      `git diff`, and neither shows an untracked file. A run that wrote one
 *      new file therefore produced an empty diff, which the transcript then
 *      reports as "no files changed" — a false negative the receipt line in
 *      `_runtimeTranscript.ts` must not print.
 *   2. Files the run EMPTIED. A file that was non-empty before the turn and is
 *      0 bytes after it is data loss, not an edit. When the file was TRACKED
 *      and clean before the run, its pre-run bytes are still in the index and
 *      `git checkout -- <path>` puts them back exactly, binary included. When
 *      it was already dirty, or UNTRACKED — and in a Codevalanche workspace,
 *      which is `git init`-only until something commits
 *      (`lib/codevalanche/workspace/workspaceGit.ts`), every file a model
 *      writes from zero is untracked — no copy of its pre-run content exists
 *      here, so the guard says so instead of guessing.
 *   3. Whether the run COMMITTED its own work. `git diff HEAD` and
 *      `git status` are both empty after a commit, so a turn that rewrote a
 *      file and committed it looks byte-identical to a turn that did nothing.
 *      HEAD is read before and after; a moved HEAD forbids any "no files
 *      changed" claim downstream.
 *   4. WHERE the repository actually starts. `git status --porcelain` prints
 *      repo-root-relative paths, so a workspace nested inside a larger
 *      repository (`<repo>/apps/tetris`) yields paths that do not resolve
 *      against the workspace root. The toplevel is resolved once at `begin`,
 *      every git call runs from there, and reported paths are made relative to
 *      the workspace again. A workspace that is not inside the toplevel at all
 *      degrades to `baselineCaptured: false` rather than claiming to have
 *      watched it.
 *   5. Files the run DELETED. A removed file is not in `git status` at all
 *      afterwards, so a loop over what SURVIVED the turn cannot see it: a run
 *      that deleted the user's page left every list empty and let the
 *      transcript print "No files changed" over it. The sizes taken at
 *      `begin` are the record — a path that was here, was not empty, and is
 *      gone at `finish` is a deletion, and costs no extra git call. A file the
 *      run STAGES and then deletes (`AD` in porcelain) is a deletion too, and
 *      it is asked about BEFORE it is handed to the tracked pass: that pass
 *      asks "is this file 0 bytes?", which a file that is not there answers
 *      with no, so a staged-then-deleted page used to land in no list at all.
 *      A file that was TRACKED when the turn started is reported separately
 *      (`deletedTrackedPaths`), because git holds the recorded version and the
 *      sentence for it must not say that nothing can put it back. Nothing is
 *      restored on either path: a deletion can be exactly what was asked for,
 *      where a 0-byte file never is.
 *   6. WHAT GIT CANNOT SEE. `git status --untracked-files=all` honours
 *      .gitignore, so a file inside `dist/` can be emptied inside this
 *      window with every list still empty. `--ignored=matching` is added to
 *      the same call — it costs nothing measurable, see the cost note below —
 *      and it answers in two shapes. A file git names individually
 *      (`run.log` under `*.log`) is watched like any other untracked file.
 *      An ignored DIRECTORY collapses to one entry (`dist/`) whose contents
 *      git will not enumerate at any acceptable cost, so it is reported as an
 *      unobserved region and the receipt downstream narrows its claim to the
 *      files git watches instead of to the project. An ignored directory that
 *      CONTAINS the workspace (an outer repo ignoring `apps/`) means nothing
 *      inside is reported at all, and the guard degrades to
 *      `baselineCaptured: false`.
 *   7. Files the run REWROTE that git does not watch. A file that was
 *      already on disk and untracked when the turn started, and whose bytes
 *      the run replaced, is not created, is not empty, is not gone, and is in
 *      no diff — `git diff` and `git diff HEAD` both ignore untracked paths.
 *      Every list stayed empty and the bold "No files changed." receipt
 *      printed over it. In a Codevalanche workspace every file a model writes
 *      is untracked, so this is simply the SECOND turn on the same page. The
 *      stat taken at `begin` already answers it: a path whose size or
 *      modification time moved was written. mtime is compared, never read as
 *      a time; it is what catches a rewrite that happens to keep the byte
 *      count. Its limit is stated rather than hidden: Windows file times
 *      follow the system clock, whose default granularity is about 15 ms, so
 *      a same-size rewrite landing in the SAME clock tick as the baseline is
 *      invisible here. A native turn takes seconds to minutes, so that window
 *      is the first instant of the turn, not the turn.
 *
 * Cost, measured on this repository (4,728 tracked files, 2026-09-05): the
 * status call is `git status --porcelain=v1 -z --untracked-files=all
 * --ignored=matching`, which DOES walk the working tree. Four independent
 * measurements on this worktree, back to back with and without the ignored
 * pass, read 76/77/79 against 121/86/85, then 109/111/120 against 135/130/133,
 * then 59/71/65 against 72/137/63; a fourth, taken by an independent reader on
 * the same worktree, read 111/109/134 against 102/105/219. The ABSOLUTE
 * numbers move with whatever else the machine is doing, they are not a
 * constant to quote, and the ordering does NOT always favour the shorter
 * command — an earlier version of this note claimed it did, and the fourth
 * set reverses it twice. What all four sets support is only this: the two
 * variants land inside each other's spread, so adding `--ignored=matching`
 * costs nothing measurable here, because git stops AT an ignored directory
 * instead of descending into it. Read the shape, not the milliseconds. Two
 * calls per native turn. `rev-parse --show-toplevel` and `rev-parse HEAD` cost 74-87 ms each
 * here, which is git's process start on Windows rather than any work; three of
 * them run per turn. Five git processes, roughly half a second, once per
 * native turn — against a turn that takes minutes. The size probes are one
 * `stat` per path git already reported. The guard is total: every failure
 * degrades to `baselineCaptured: false` and never fails the run.
 */

import { measureManagedLocalGitInventory } from "./local-models/codexCliManagedLocalPreparation.ts"
import {
  CODEVALANCHE_PRETURN_GIT_STATUS_ARGS,
  readCodevalanchePreturnGitStatus,
  type CodevalanchePreturnInventoryContext,
} from "./git/codevalancheDesktopPreturnGitStatus.ts"
import type {
  CodevalancheAgentExternalAgentEmptiedFile,
  CodevalancheAgentExternalAgentWorkspaceWriteSafety,
} from "../agent/codevalancheAgentExternalAgentRun.ts"

type CodevalancheDesktopWorkspaceWriteSafetyGitRun = (
  args: string[],
  /** `signal` only on the pre-turn reads (WP-WORKSCAN M2): Stop kills them. */
  options: { cwd: string; windowsHide: boolean; signal?: AbortSignal },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>

/** What one `stat` of a worktree file answers. */
type CodevalancheDesktopWorkspaceWriteSafetyFileStamp = {
  /** Byte size on disk. */
  readonly size: number
  /**
   * Modification time in milliseconds, or null when the platform reported
   * none. Only ever compared for equality with an earlier reading of the same
   * file — never read as a point in time, never trusted across machines.
   */
  readonly mtimeMs: number | null
}

export type CodevalancheDesktopWorkspaceWriteSafetyIo = {
  readonly gitRun: CodevalancheDesktopWorkspaceWriteSafetyGitRun
  /**
   * Size and modification time of a worktree file, or null when it is missing
   * only. Unreadable is an error, never evidence of deletion. Size decides
   * whether a file was emptied, and a rewrite that happens to keep the byte
   * count is invisible to size alone.
   */
  readonly fileStamp: (absolutePath: string) => Promise<CodevalancheDesktopWorkspaceWriteSafetyFileStamp | null>
  /** Joins the repository root with a repo-relative path. Injected for tests. */
  readonly resolvePath?: (repositoryRoot: string, repoRelativePath: string) => string
}

type CodevalancheDesktopWorkspaceWriteSafetySession = {
  /**
   * Closes the guard: restores what can be restored and reports what happened.
   * Call this BEFORE reading the run's diff, so the diff the user reviews
   * describes the workspace as it now stands.
   */
  readonly finish: () => Promise<CodevalancheAgentExternalAgentWorkspaceWriteSafety>
}

export type CodevalancheDesktopWorkspaceWriteSafetyGuard = {
  /**
   * `preturn` (WP-WORKSCAN): the turn's pre-turn observation -- its signal and
   * the ONE status the turn shares with the diff baseline. Absent on a
   * standalone caller, which reads its own status exactly as before.
   */
  readonly begin: (workspaceRoot: string, preturn?: CodevalanchePreturnInventoryContext) => Promise<CodevalancheDesktopWorkspaceWriteSafetySession>
}

const UNOBSERVED: CodevalancheAgentExternalAgentWorkspaceWriteSafety = {
  format: "codevalanche.external_agent.workspace_write_safety.v1",
  baselineCaptured: false,
  headMovedDuringRun: false,
  createdPaths: [],
  rewrittenPaths: [],
  restoredEmptiedPaths: [],
  unrestoredEmptiedPaths: [],
  deletedPaths: [],
  deletedTrackedPaths: [],
  unobservedIgnoredPaths: [],
}

/** The unobserved report: shaped like the others, claiming nothing. */
export function unobservedCodevalancheDesktopWorkspaceWriteSafety(): CodevalancheAgentExternalAgentWorkspaceWriteSafety {
  return UNOBSERVED
}

export function createCodevalancheDesktopWorkspaceWriteSafetyGuard(
  io: CodevalancheDesktopWorkspaceWriteSafetyIo,
): CodevalancheDesktopWorkspaceWriteSafetyGuard {
  const joinPath = io.resolvePath ?? ((root: string, relative: string) => `${root}/${relative}`)
  return {
    async begin(workspaceRoot: string, preturn?: CodevalanchePreturnInventoryContext): Promise<CodevalancheDesktopWorkspaceWriteSafetySession> {
      const signal = preturn?.signal
      const anchor = await resolveRepositoryAnchor(io.gitRun, workspaceRoot, signal)
      if (!anchor) return { finish: async () => UNOBSERVED }
      const headBefore = await readHead(io.gitRun, anchor.repositoryRoot, signal)
      const before = await readWorkspaceState(io.gitRun, anchor, preturn)
      // Abandoned (Stop): a reading cut short claims nothing.
      if (!before || signal?.aborted) return { finish: async () => UNOBSERVED }
      // git ignores the workspace itself: status reports the ignored directory
      // above it and nothing inside, so this guard observes exactly nothing.
      if (before.workspaceIsIgnored) return { finish: async () => UNOBSERVED }
      // Snapshot untracked stamps for empty/rewrite detection, and presence of
      // baseline-dirty tracked paths to distinguish prior deletions from this
      // run's. Without the untracked stamps, a file a previous turn wrote into
      // a commit-less workspace could be emptied with nothing to compare it to.
      const [untrackedStampsBefore, dirtyTrackedStampsBefore] = await Promise.all([
        readStamps(io, anchor.repositoryRoot, joinPath, before.untracked).catch(() => null),
        readStamps(io, anchor.repositoryRoot, joinPath, before.dirtyTracked).catch(() => null),
      ])
      if (untrackedStampsBefore === null || dirtyTrackedStampsBefore === null || signal?.aborted) return { finish: async () => UNOBSERVED }
      const dirtyTrackedBefore = new Set(before.dirtyTracked)
      // Status at finish cannot say whether a tracked deletion happened before
      // or during this run. Remember which baseline-dirty tracked paths existed
      // on disk so a pre-existing deletion is not credited to this run.
      const dirtyTrackedPresentBefore = new Set(dirtyTrackedStampsBefore.keys())
      return {
        async finish() {
          try {
            const after = await readWorkspaceState(io.gitRun, anchor)
            if (!after || after.workspaceIsIgnored) return UNOBSERVED
            const headAfter = await readHead(io.gitRun, anchor.repositoryRoot)
            const createdPaths: string[] = []
            const rewrittenPaths: string[] = []
            const deletedPaths: string[] = []
            const deletedTrackedPaths: string[] = []
            // What the untracked pass below has already accounted for, so the
            // tracked pass cannot report the same path a second time.
            const consumedByUntrackedPass = new Set<string>()
            const restoredEmptiedPaths: { path: string; restoredBytes: number }[] = []
            const unrestoredEmptiedPaths: CodevalancheAgentExternalAgentEmptiedFile[] = []
            const untrackedBefore = new Set(before.untracked)
            const dirtyTrackedAfter = new Set(after.dirtyTracked)
            for (const candidate of after.untracked) {
              if (!untrackedBefore.has(candidate)) createdPaths.push(anchor.toWorkspaceRelative(candidate))
            }
            // Walked over what was here BEFORE the turn, not over what survived
            // it: a file the run deleted is absent from `after` entirely, which
            // is how a removed page left every list empty. git holds no copy of
            // any of these — they were untracked — so nothing is guessed at.
            for (const [candidate, stampBefore] of untrackedStampsBefore) {
              const stampAfter = await io
                .fileStamp(joinPath(anchor.repositoryRoot, candidate))
              // Gone from disk — reported here whether or not the run also
              // staged it. Handing a staged path straight to the tracked pass
              // dropped a staged-then-deleted file out of every list: that
              // pass reports only files whose size is 0, and a file that is
              // not there has no size at all. Porcelain calls this shape
              // `AD`, and in a commit-less workspace (a Codevalanche project
              // until something commits) `git diff HEAD` exits 128, so this
              // report is the only thing standing between a deleted page and
              // the bold "No files changed." receipt. A file that was ALREADY
              // empty and is now gone is not reported: nothing was lost.
              if (stampAfter === null) {
                if (stampBefore.size > 0) {
                  deletedPaths.push(anchor.toWorkspaceRelative(candidate))
                  consumedByUntrackedPass.add(candidate)
                }
                continue
              }
              // Still here, and not empty: did the run WRITE to it? Neither
              // diff reader can answer — both are `git diff [HEAD]`, which
              // ignores an untracked path — and none of the lists below fit
              // it: it was not created, it is not empty, it is not gone. So a
              // rewritten page landed in no list at all and the receipt called
              // the turn quiet. The two stats answer it for free. This runs
              // before the staged hand-off on purpose: a file the run staged
              // AND rewrote (`AM` in porcelain) is equally invisible to the
              // pass below, which reports only files whose size is 0.
              if (stampAfter.size > 0 && stampMoved(stampBefore, stampAfter)) {
                rewrittenPaths.push(anchor.toWorkspaceRelative(candidate))
              }
              // Emptying is asked about only for a file that HAD bytes.
              if (stampBefore.size <= 0) continue
              // Still on disk and staged during the turn: it is tracked now,
              // and the pass below owns it — that one can restore from the
              // index, which this one has no copy to do.
              if (dirtyTrackedAfter.has(candidate)) continue
              if (stampAfter.size > 0) continue
              unrestoredEmptiedPaths.push({
                path: anchor.toWorkspaceRelative(candidate),
                reason: "never_committed",
              })
            }
            for (const candidate of after.dirtyTracked) {
              if (consumedByUntrackedPass.has(candidate)) continue
              const sizeAfter = (await io
                .fileStamp(joinPath(anchor.repositoryRoot, candidate)))?.size ?? null
              // Missing, not empty. Both branches below asked "is this file 0
              // bytes?", which a file that is not there answers with no. It
              // therefore fell out of every list. Nothing is written back
              // here: a deletion can be exactly what was asked for, where a
              // 0-byte file never is — this only refuses to call the turn
              // quiet, and names who can put the file back.
              if (sizeAfter === null) {
                if (dirtyTrackedBefore.has(candidate)
                  && !dirtyTrackedPresentBefore.has(candidate)) continue
                if (untrackedBefore.has(candidate)) {
                  deletedPaths.push(anchor.toWorkspaceRelative(candidate))
                } else {
                  deletedTrackedPaths.push(anchor.toWorkspaceRelative(candidate))
                }
                continue
              }
              if (dirtyTrackedBefore.has(candidate)) {
                // Emptied, but this process never held its pre-run bytes: the
                // file already differed from the index when the turn started.
                if (sizeAfter === 0) {
                  unrestoredEmptiedPaths.push({
                    path: anchor.toWorkspaceRelative(candidate),
                    reason: "unsaved_changes_before_run",
                  })
                }
                continue
              }
              if (sizeAfter !== 0) continue
              const restoredBytes = await restoreFromIndex(io, anchor.repositoryRoot, joinPath, candidate)
              if (restoredBytes === null) {
                unrestoredEmptiedPaths.push({
                  path: anchor.toWorkspaceRelative(candidate),
                  // Untracked when the turn started and staged during it: the
                  // only copy git has is the empty one the run itself added.
                  reason: untrackedBefore.has(candidate)
                    ? "never_committed"
                    : "unsaved_changes_before_run",
                })
              } else {
                restoredEmptiedPaths.push({ path: anchor.toWorkspaceRelative(candidate), restoredBytes })
              }
            }
            return {
              format: "codevalanche.external_agent.workspace_write_safety.v1" as const,
              baselineCaptured: true,
              headMovedDuringRun: headBefore !== headAfter,
              createdPaths,
              rewrittenPaths,
              restoredEmptiedPaths,
              unrestoredEmptiedPaths,
              deletedPaths,
              deletedTrackedPaths,
              unobservedIgnoredPaths: describeUnobservedIgnoredPaths(anchor, [before, after]),
            }
          } catch {
            return UNOBSERVED
          }
        },
      }
    },
  }
}

/** Size and mtime of the paths git just reported, keyed repo-relative. */
async function readStamps(
  io: CodevalancheDesktopWorkspaceWriteSafetyIo,
  repositoryRoot: string,
  joinPath: (root: string, relative: string) => string,
  repoRelativePaths: readonly string[],
): Promise<Map<string, CodevalancheDesktopWorkspaceWriteSafetyFileStamp>> {
  const stamps = new Map<string, CodevalancheDesktopWorkspaceWriteSafetyFileStamp>()
  const measured = await Promise.all(
    repoRelativePaths.map(async (repoRelativePath) => ({
      path: repoRelativePath,
      stamp: await io.fileStamp(joinPath(repositoryRoot, repoRelativePath)),
    })),
  )
  for (const entry of measured) {
    if (entry.stamp !== null) stamps.set(entry.path, entry.stamp)
  }
  return stamps
}

/**
 * Whether the file on disk moved between the two stats.
 *
 * Size answers most rewrites. mtime answers the rest — a rewrite that keeps
 * the byte count is invisible to size alone — and is compared for equality
 * only. When either reading carries no mtime, size is the whole answer, which
 * is a narrower claim rather than a guess.
 */
function stampMoved(
  before: CodevalancheDesktopWorkspaceWriteSafetyFileStamp,
  after: CodevalancheDesktopWorkspaceWriteSafetyFileStamp,
): boolean {
  if (before.size !== after.size) return true
  if (before.mtimeMs === null || after.mtimeMs === null) return false
  return before.mtimeMs !== after.mtimeMs
}

/**
 * Puts the file back from the index and reports how many bytes returned.
 * Null when git refused, or when the restore produced another empty file —
 * the index copy was empty too, so nothing was lost and nothing was restored.
 */
async function restoreFromIndex(
  io: CodevalancheDesktopWorkspaceWriteSafetyIo,
  repositoryRoot: string,
  joinPath: (root: string, relative: string) => string,
  repoRelativePath: string,
): Promise<number | null> {
  const indexedSize = await readIndexedSize(io.gitRun, repositoryRoot, repoRelativePath)
  if (indexedSize === null || indexedSize <= 0) return null
  const restored = await io.gitRun(["checkout", "--", repoRelativePath], {
    cwd: repositoryRoot,
    windowsHide: true,
  }).catch(() => null)
  if (!restored || restored.exitCode !== 0) return null
  const stamp = await io.fileStamp(joinPath(repositoryRoot, repoRelativePath)).catch(() => null)
  return stamp !== null && stamp.size > 0 ? stamp.size : null
}

/** Size of the blob the index holds for this path, or null when there is none. */
async function readIndexedSize(
  gitRun: CodevalancheDesktopWorkspaceWriteSafetyGitRun,
  repositoryRoot: string,
  repoRelativePath: string,
): Promise<number | null> {
  const result = await gitRun(["cat-file", "-s", `:${repoRelativePath}`], {
    cwd: repositoryRoot,
    windowsHide: true,
  }).catch(() => null)
  if (!result || result.exitCode !== 0) return null
  const parsed = Number.parseInt(result.stdout.trim(), 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

/**
 * Where the repository starts and how its paths map onto the workspace.
 *
 * Null when the directory is not in a repository at all, and null when the
 * workspace root is not inside the toplevel git reports — in both cases the
 * guard has no honest way to line a porcelain path up with a file on disk.
 */
type RepositoryAnchor = {
  readonly repositoryRoot: string
  /** Repo-relative prefix of the workspace: "" or a string ending in "/". */
  readonly prefix: string
  readonly toWorkspaceRelative: (repoRelativePath: string) => string
}

/** The git options of one pre-turn read: the signal rides along only when there is one. */
function preturnGitOptions(cwd: string, signal: AbortSignal | undefined): { cwd: string; windowsHide: boolean; signal?: AbortSignal } {
  return signal ? { cwd, windowsHide: true, signal } : { cwd, windowsHide: true }
}

async function resolveRepositoryAnchor(
  gitRun: CodevalancheDesktopWorkspaceWriteSafetyGitRun,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<RepositoryAnchor | null> {
  const result = await gitRun(["rev-parse", "--show-toplevel"], preturnGitOptions(workspaceRoot, signal)).catch(() => null)
  if (!result || result.exitCode !== 0) return null
  const repositoryRoot = result.stdout.trim()
  if (!repositoryRoot) return null
  const prefix = describeRepoRelativePrefix(repositoryRoot, workspaceRoot)
  if (prefix === null) return null
  return {
    repositoryRoot,
    prefix,
    toWorkspaceRelative: (repoRelativePath: string) =>
      prefix && repoRelativePath.startsWith(prefix) ? repoRelativePath.slice(prefix.length) : repoRelativePath,
  }
}

/**
 * The workspace's path inside the repository, "" when they are the same
 * directory, null when the workspace is not inside the repository.
 *
 * Compared case-insensitively: git prints the toplevel with forward slashes
 * and its own idea of the drive-letter case, and the two spellings of one
 * Windows directory must not read as two directories.
 */
export function describeRepoRelativePrefix(repositoryRoot: string, workspaceRoot: string): string | null {
  const repository = normalizeDirectoryPath(repositoryRoot)
  const workspace = normalizeDirectoryPath(workspaceRoot)
  if (!repository || !workspace) return null
  if (repository.toLowerCase() === workspace.toLowerCase()) return ""
  if (!workspace.toLowerCase().startsWith(`${repository.toLowerCase()}/`)) return null
  return `${workspace.slice(repository.length + 1)}/`
}

function normalizeDirectoryPath(value: string): string {
  return value.trim().replace(/\\/gu, "/").replace(/\/+$/u, "")
}

/** The commit HEAD points at, or null when the repository has no commits yet. */
async function readHead(
  gitRun: CodevalancheDesktopWorkspaceWriteSafetyGitRun,
  repositoryRoot: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const result = await gitRun(["rev-parse", "HEAD"], preturnGitOptions(repositoryRoot, signal)).catch(() => null)
  if (!result || result.exitCode !== 0) return null
  const head = result.stdout.trim()
  return head ? head : null
}

type WorkspaceState = {
  /**
   * Untracked paths inside the workspace, in repo-relative form. Includes the
   * ignored files git names one by one: those are untracked too, and watching
   * them costs one `stat` each.
   */
  readonly untracked: string[]
  /** Tracked paths whose worktree copy differs from the index or HEAD. */
  readonly dirtyTracked: string[]
  /**
   * Ignored directories inside the workspace. git names the directory and
   * refuses to enumerate what is in it, so these are the regions this guard
   * did NOT watch — the boundary the receipt must state instead of claiming
   * the whole project.
   */
  readonly unobservedIgnored: string[]
  /** True when git ignores the workspace itself: nothing inside is reported. */
  readonly workspaceIsIgnored: boolean
}

/** The unobserved regions of both snapshots, workspace-relative and deduped. */
function describeUnobservedIgnoredPaths(
  anchor: RepositoryAnchor,
  states: readonly WorkspaceState[],
): string[] {
  const paths = new Set<string>()
  for (const state of states) {
    for (const ignored of state.unobservedIgnored) paths.add(anchor.toWorkspaceRelative(ignored))
  }
  return Array.from(paths)
}

/**
 * `preturn` only for the BEFORE reading: the turn's shared status and its
 * signal. The reading at `finish` is always this guard's own, fresh status.
 */
async function readWorkspaceState(
  gitRun: CodevalancheDesktopWorkspaceWriteSafetyGitRun,
  anchor: RepositoryAnchor,
  preturn?: CodevalanchePreturnInventoryContext,
): Promise<WorkspaceState | null> {
  const result = await readCodevalanchePreturnGitStatus(preturn, anchor.repositoryRoot, () => measureManagedLocalGitInventory("safety", () => gitRun(
    [...CODEVALANCHE_PRETURN_GIT_STATUS_ARGS],
    preturnGitOptions(anchor.repositoryRoot, preturn?.signal),
  ))).catch(() => null)
  if (!result || result.exitCode !== 0) return null
  const entries = parseCodevalancheGitPorcelainZ(result.stdout)
  const untracked: string[] = []
  const dirtyTracked: string[] = []
  const unobservedIgnored: string[] = []
  let workspaceIsIgnored = false
  for (const entry of entries) {
    if (entry.status === "!!") {
      // An ignored directory that CONTAINS the workspace. git reports this one
      // entry and nothing below it, so the workspace cannot be watched at all.
      if (entry.path.endsWith("/") && anchor.prefix.startsWith(entry.path)) {
        workspaceIsIgnored = true
        continue
      }
      if (anchor.prefix && !entry.path.startsWith(anchor.prefix)) continue
      // A file git names is watched like any other untracked file; a directory
      // is a region whose contents git will not name, at any price worth paying.
      if (entry.path.endsWith("/")) unobservedIgnored.push(entry.path)
      else untracked.push(entry.path)
      continue
    }
    if (anchor.prefix && !entry.path.startsWith(anchor.prefix)) continue
    if (entry.status === "??") untracked.push(entry.path)
    else dirtyTracked.push(entry.path)
  }
  return { untracked, dirtyTracked, unobservedIgnored, workspaceIsIgnored }
}

type CodevalancheGitPorcelainEntry = {
  readonly status: string
  readonly path: string
}

/**
 * `git status --porcelain=v1 -z` records: two status characters, a space, the
 * path, then NUL. A rename or copy (`R`/`C` in either column) is followed by a
 * SECOND NUL-terminated field holding the original path, which is consumed
 * here rather than being read as another entry.
 */
export function parseCodevalancheGitPorcelainZ(stdout: string): CodevalancheGitPorcelainEntry[] {
  const fields = stdout.split("\0")
  const entries: CodevalancheGitPorcelainEntry[] = []
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    if (!field || field.length < 4) continue
    const status = field.slice(0, 2)
    const path = field.slice(3)
    if (!path) continue
    entries.push({ status, path })
    if (status.includes("R") || status.includes("C")) index += 1
  }
  return entries
}
